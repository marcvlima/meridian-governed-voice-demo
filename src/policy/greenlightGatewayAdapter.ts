import { extractedRules } from "./extraction/extractPolicies.js";
import { loadAwsCredentials, signRequest, type AwsCredentials } from "./sigv4.js";
import { isTransientHttpError, withRetry } from "../shared/withRetry.js";
import type {
  Operation,
  PolicyContext,
  PolicyDecision,
  PolicyGateway,
} from "./types.js";

/** Narrow config seam for AWS Greenlight on Amazon Bedrock AgentCore Gateway. */
export interface GreenlightConfig {
  /** AgentCore Gateway MCP URL, e.g. https://<id>.gateway.bedrock-agentcore.<region>.amazonaws.com/mcp — env: AWS_GREENLIGHT_ENDPOINT */
  endpoint: string;
  /** AWS region — env: AWS_REGION / AWS_GREENLIGHT_REGION */
  region: string;
  /** Optional bearer token — selects the legacy REST /verify path (local stubs). */
  accessToken?: string;
  /** Verify timeout in ms (default 8000 — MCP init + tools/call). */
  timeoutMs?: number;
  /** Injectable fetch — injected ⇒ legacy REST /verify mode (stubbed tests). */
  fetchImpl?: typeof fetch;
  /** Injectable AWS credentials — defaults to env → ~/.aws/credentials. */
  credentials?: AwsCredentials;
}

/** Wire shape of the Greenlight verify response. */
interface GreenlightVerifyResponse {
  verdict?: string;
  policy_id?: string;
  source_clause?: string;
  denial_reason?: string;
  evaluated?: PolicyDecision["evaluated"];
}

const VALID_VERDICTS = new Set(["Allow", "Deny", "Transbordo"]);
const GATEWAY_SERVICE = "bedrock-agentcore";

/**
 * GreenlightGatewayAdapter — verify calls to AWS Greenlight on Amazon Bedrock
 * AgentCore Gateway. Contract-identical to LocalPolicyEngine. [FR5]
 *
 * Two wire paths:
 * - REAL: MCP JSON-RPC `tools/call` ("verify") against the gateway URL,
 *   SigV4-signed (AWS_IAM authorizer) via the standard credential chain.
 * - LEGACY (fetchImpl injected or accessToken set): plain REST POST
 *   `${endpoint}/verify` with Bearer — stubbed HTTP tests only.
 *
 * FAIL-CLOSED [FR5.4]: unreachable, timeout, non-2xx, malformed body or
 * `Inconclusive` → Transbordo. Never resolves an errored op to Allow.
 */
export class GreenlightGatewayAdapter implements PolicyGateway {
  private sessionId: string | undefined;
  private verifyTool: string | undefined;

  constructor(private readonly config: GreenlightConfig) {}

  private failClosed(reason: string): PolicyDecision {
    return {
      verdict: "Transbordo",
      policy_id: "FAIL-CLOSED",
      denial_reason: reason,
      evaluated: [],
    };
  }

  private verifyPayload(op: Operation, ctx: PolicyContext) {
    return {
      operation: {
        op_id: op.op_id,
        kind: op.kind,
        persona_id: op.persona_id,
        params: op.params,
      },
      context: {
        persona_id: ctx.persona.persona_id,
        requires_alias: ctx.persona.requires_alias,
        metrics: ctx.metrics,
        // Institution dimension of the registo corrente — additive (C3). [BR2.3]
        ...(ctx.institution
          ? {
              institution: {
                institution_id: ctx.institution.institution_id,
                institution_role: ctx.institution.institution_role,
                ...(ctx.institution.normalized !== undefined
                  ? { normalized: ctx.institution.normalized }
                  : {}),
              },
            }
          : {}),
      },
      // Clause metadata mirrors Greenlight's real model: policies are
      // extracted from corporate documents, verified, then enforced. [FR5.5, FR5.6]
      policies_manifest: extractedRules().map((r) => ({
        rule_id: r.rule_id,
        doc_id: r.doc_id,
        source_clause: r.source_clause,
      })),
      audit_trace_id: op.audit_trace_id,
    };
  }

  private mapDecision(body: GreenlightVerifyResponse): PolicyDecision {
    if (!body || typeof body.verdict !== "string" || !VALID_VERDICTS.has(body.verdict)) {
      return this.failClosed(
        `greenlight_inconclusive: ${body?.verdict ?? "no verdict"}`,
      );
    }
    return {
      verdict: body.verdict as PolicyDecision["verdict"],
      evaluated: body.evaluated ?? [],
      ...(body.policy_id ? { policy_id: body.policy_id } : {}),
      ...(body.source_clause ? { source_clause: body.source_clause } : {}),
      ...(body.denial_reason ? { denial_reason: body.denial_reason } : {}),
    };
  }

  async verify(op: Operation, ctx: PolicyContext): Promise<PolicyDecision> {
    const legacy = this.config.fetchImpl !== undefined || this.config.accessToken !== undefined;
    return legacy ? this.verifyRest(op, ctx) : this.verifyMcp(op, ctx);
  }

  /** Legacy REST /verify path — stubbed-HTTP tests and Bearer-token gateways. */
  private async verifyRest(op: Operation, ctx: PolicyContext): Promise<PolicyDecision> {
    const fetchImpl = this.config.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 8000);
    try {
      // Retry lives inside the transport: verify fail-closes to a decision
      // rather than throwing, so a callsite retry could never fire. 4xx is
      // permanent — only 5xx/429/network retry. AbortError is not retried:
      // the whole verify shares one timeout signal. [NFR1.16, NFR2.5]
      const decision = await withRetry(
        async () => {
          const res = await fetchImpl(`${this.config.endpoint}/verify`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(this.config.accessToken
                ? { authorization: `Bearer ${this.config.accessToken}` }
                : {}),
              "x-aws-region": this.config.region,
            },
            body: JSON.stringify(this.verifyPayload(op, ctx)),
            signal: controller.signal,
          });
          if (!res.ok) {
            if (res.status >= 500 || res.status === 429) {
              throw new Error(`greenlight_http_${res.status}`);
            }
            return this.failClosed(`greenlight_http_${res.status}`);
          }
          return this.mapDecision((await res.json()) as GreenlightVerifyResponse);
        },
        {
          shouldRetry: (e) =>
            !(e instanceof Error && e.name === "AbortError") &&
            isTransientHttpError(e),
        },
      );
      return decision;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof Error && err.name === "AbortError";
      return this.failClosed(isTimeout ? "greenlight_timeout" : `greenlight_unreachable: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Parse an MCP response — plain JSON-RPC or SSE `data:` frames. */
  private async parseMcp(res: Response): Promise<unknown> {
    const text = await res.text();
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/event-stream") || text.trimStart().startsWith("event:")) {
      const dataLines = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter(Boolean);
      const last = dataLines[dataLines.length - 1];
      if (last) return JSON.parse(last);
      return null;
    }
    return JSON.parse(text);
  }

  /** SigV4-signed POST to the gateway MCP endpoint. */
  private async mcpPost(
    rpc: object,
    signal: AbortSignal,
    opts?: { idempotent?: boolean },
  ): Promise<{ res: Response; body: any }> {
    const creds = this.config.credentials ?? loadAwsCredentials();
    if (!creds) throw new Error("no_aws_credentials");
    const extraHeaders: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
    };
    const signed = signRequest({
      method: "POST",
      url: this.config.endpoint,
      body: JSON.stringify(rpc),
      region: this.config.region,
      service: GATEWAY_SERVICE,
      credentials: creds,
      extraHeaders,
    });
    // Transient HTTP (5xx/429) and network drops retry inside the POST —
    // but ONLY for idempotent calls (initialize/tools/list/verify). A
    // side-effecting tools/call (callGatewayOp, the real op executor) never
    // retries: a lost response after the target Lambda ran would
    // double-execute the op, and the wire carries no idempotency key.
    // AbortError excluded: the shared op-level timeout would fail every
    // retry instantly. [NFR1.16, NFR2.5]
    const post = async (): Promise<Response> => {
      const r = await fetch(signed.url, { method: "POST", headers: signed.headers, body: signed.body, signal });
      if (!r.ok && (r.status >= 500 || r.status === 429)) {
        throw new Error(`greenlight_http_${r.status}`);
      }
      return r;
    };
    const res = opts?.idempotent === false
      ? await post()
      : await withRetry(post, {
          shouldRetry: (e) =>
            !(e instanceof Error && e.name === "AbortError") &&
            isTransientHttpError(e),
        });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    return { res, body: await this.parseMcp(res) };
  }

  /** MCP handshake once — initialize → tools/list → resolve tool names.
   * A retried initialize can double-initialize the session server-side —
   * harmless here: the gateway returns a fresh session-id we adopt, and a
   * mid-handshake failure fail-closes the verify either way. */
  private toolMap = new Map<string, string>();
  private async ensureSession(signal: AbortSignal): Promise<string | null> {
    if (this.sessionId) return null;
    const { res } = await this.mcpPost(
      { jsonrpc: "2.0", id: 0, method: "initialize", params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "meridian-greenlight-adapter", version: "1.0.0" },
      } },
      signal,
    );
    if (!res.ok) return `greenlight_mcp_init_${res.status}`;
    // The gateway namespaces tools as {target}___{tool} — resolve by suffix.
    const { body: listBody } = await this.mcpPost(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      signal,
    );
    const tools = (listBody as { result?: { tools?: { name: string }[] } })?.result?.tools ?? [];
    for (const t of tools) {
      const suffix = t.name.split("___").pop()!;
      this.toolMap.set(suffix, t.name);
    }
    this.verifyTool = this.toolMap.get("verify");
    if (!this.verifyTool) return "greenlight_no_verify_tool";
    return null;
  }

  /** Real path: MCP initialize (once) → tools/call "verify" on the gateway. */
  private async verifyMcp(op: Operation, ctx: PolicyContext): Promise<PolicyDecision> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 8000);
    try {
      const initErr = await this.ensureSession(controller.signal);
      if (initErr) return this.failClosed(initErr);
      const { res, body } = await this.mcpPost(
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
          name: this.verifyTool,
          arguments: this.verifyPayload(op, ctx),
        } },
        controller.signal,
      );
      if (!res.ok) {
        this.sessionId = undefined;
        return this.failClosed(`greenlight_http_${res.status}`);
      }
      const rpc = body as { result?: { structuredContent?: unknown; content?: { type: string; text?: string }[]; isError?: boolean }; error?: { message?: string } };
      if (rpc?.error) return this.failClosed(`greenlight_mcp_error: ${rpc.error.message ?? "unknown"}`);
      const result = rpc?.result;
      if (!result || result.isError) {
        const msg = result?.content?.find((c) => c.type === "text")?.text ?? "tool_error";
        return this.failClosed(`greenlight_tool_error: ${msg}`);
      }
      let decision: GreenlightVerifyResponse;
      if (result.structuredContent && typeof result.structuredContent === "object") {
        decision = result.structuredContent as GreenlightVerifyResponse;
      } else {
        const text = result.content?.find((c) => c.type === "text")?.text ?? "";
        decision = JSON.parse(text) as GreenlightVerifyResponse;
      }
      return this.mapDecision(decision);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = err instanceof Error && err.name === "AbortError";
      return this.failClosed(isTimeout ? "greenlight_timeout" : `greenlight_unreachable: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Execute a business op THROUGH the gateway — the Cedar policy engine
   * authorizes the tool call before the target Lambda runs. A policy deny
   * surfaces as an RPC/HTTP error and throws: callers degrade via the
   * fail-closed transbordo path. [FR5]
   */
  async callGatewayOp(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 8000);
    try {
      const initErr = await this.ensureSession(controller.signal);
      if (initErr) throw new Error(initErr);
      const namespaced = this.toolMap.get(toolName);
      if (!namespaced) throw new Error(`gateway_tool_missing: ${toolName}`);
      const { res, body } = await this.mcpPost(
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: {
          name: namespaced,
          // Lambda targets receive bare arguments — op_kind disambiguates.
          arguments: { ...args, op_kind: toolName },
        } },
        controller.signal,
        // Side-effecting execution — no retry without an idempotency key.
        { idempotent: false },
      );
      if (!res.ok) {
        this.sessionId = undefined;
        throw new Error(`gateway_http_${res.status}`);
      }
      const rpc = body as {
        result?: { structuredContent?: unknown; content?: { type: string; text?: string }[]; isError?: boolean };
        error?: { message?: string };
      };
      if (rpc?.error) throw new Error(`gateway_denied: ${rpc.error.message ?? "policy_denied"}`);
      const result = rpc?.result;
      if (!result || result.isError) {
        const msg = result?.content?.find((c) => c.type === "text")?.text ?? "tool_error";
        throw new Error(`gateway_denied: ${msg}`);
      }
      if (result.structuredContent && typeof result.structuredContent === "object") {
        return result.structuredContent as Record<string, unknown>;
      }
      const text = result.content?.find((c) => c.type === "text")?.text ?? "";
      return JSON.parse(text) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }
}
