/**
 * contextMcpClient — a minimal Streamable-HTTP MCP client for the hosted
 * AWS Context MCP gateway (context-mcp.<region>.api.aws/mcp).
 *
 * The brain calls the real AWS Context operations (context___SearchAgentContext,
 * context___ExecuteSql, context___TraverseAgentContext, context___AgenticRetrieve)
 * with their real schemas — no façade, no invented interface. This module is
 * pure transport: JSON-RPC framing + SigV4 signing (service "context-mcp").
 */
import { SignatureV4 } from "@smithy/signature-v4";
import { HttpRequest } from "@smithy/protocol-http";
import { Hash } from "@smithy/hash-node";
import { defaultProvider } from "@aws-sdk/credential-provider-node";

export interface ContextMcpConfig {
  region: string;
  agentContextId: string;
  connectionId?: string;
  endpoint?: string; // default https://context-mcp.<region>.api.aws/mcp
}

export class ContextMcpClient {
  private readonly signer: SignatureV4;
  private readonly url: string;
  private sessionId: string | undefined;
  private initialized: Promise<void> | undefined;
  private seq = 0;

  constructor(private readonly config: ContextMcpConfig) {
    this.url =
      config.endpoint ?? `https://context-mcp.${config.region}.api.aws/mcp`;
    this.signer = new SignatureV4({
      service: "context-mcp",
      region: config.region,
      credentials: defaultProvider(),
      sha256: Hash.bind(null, "sha256"),
      uriEscapePath: true,
    });
  }

  /** Signed POST of one JSON-RPC payload; returns parsed result + session id. */
  private async post(payload: Record<string, unknown>): Promise<{
    status: number;
    sessionId?: string;
    json: Record<string, unknown>;
  }> {
    const body = JSON.stringify(payload);
    const u = new URL(this.url);
    const headers: Record<string, string> = {
      host: u.host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    const req = new HttpRequest({
      method: "POST",
      protocol: u.protocol.replace(":", ""),
      hostname: u.hostname,
      ...(u.port ? { port: Number(u.port) } : {}),
      path: u.pathname,
      headers,
      body,
    });
    const signed = await this.signer.sign(req);
    const res = await fetch(this.url, {
      method: "POST",
      headers: signed.headers as Record<string, string>,
      body,
    });
    const sid = res.headers.get("mcp-session-id") ?? undefined;
    if (sid) this.sessionId = sid;
    const text = await res.text();
    // Streamable HTTP may answer as SSE — take the last `data:` payload.
    let payload0 = text;
    if (text.includes("data:")) {
      const lines = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (lines.length) payload0 = lines[lines.length - 1]!;
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(payload0) as Record<string, unknown>;
    } catch {
      json = { parseError: text.slice(0, 500) };
    }
    return { status: res.status, ...(sid ? { sessionId: sid } : {}), json };
  }

  /** MCP handshake — once per client. The hosted gateway is stateless
   *  (no session id returned), but we honor one if it appears. */
  private async ensureInitialized(): Promise<void> {
    this.initialized ??= (async () => {
      const r = await this.post({
        jsonrpc: "2.0",
        id: ++this.seq,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "meridian-voice", version: "1.0" },
        },
      });
      if (r.status !== 200) throw new Error(`MCP initialize failed: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    return this.initialized;
  }

  /**
   * tools/call against the hosted gateway. `agentContextId` is injected from
   * config when the caller omits it — the ID is deployment constant, not a
   * semantic choice. Returns the MCP `result` verbatim.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    await this.ensureInitialized();
    const a = { ...args };
    if (a["agentContextId"] === undefined) a["agentContextId"] = this.config.agentContextId;
    if (name === "context___ExecuteSql" && a["connectionId"] === undefined && this.config.connectionId) {
      a["connectionId"] = this.config.connectionId;
    }
    const r = await this.post({
      jsonrpc: "2.0",
      id: ++this.seq,
      method: "tools/call",
      params: { name, arguments: a },
    });
    if (r.json["error"]) {
      throw new Error(
        `mcp_error ${JSON.stringify(r.json["error"]).slice(0, 300)}`,
      );
    }
    if (r.status !== 200) {
      throw new Error(`mcp_http_${r.status}: ${JSON.stringify(r.json).slice(0, 300)}`);
    }
    return (r.json["result"] ?? r.json) as Record<string, unknown>;
  }
}
