import { createServer, type Server } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, extname, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { LocalSemanticLayer } from "../semantic/localSemanticLayer.js";
import { selectSemanticLayer } from "../semantic/selectSemanticLayer.js";
import type { SemanticLayer } from "../semantic/semanticLayer.js";
import { selectPolicyGateway } from "../policy/selectGateway.js";
import { GreenlightGatewayAdapter } from "../policy/greenlightGatewayAdapter.js";
import type { OpReceipt } from "../ops/operations.js";
import { OPS_REGISTRY } from "../ops/operations.js";
import type { OperationKind, RegistoContext } from "../policy/types.js";
import { GOVERNED_METRICS } from "../data/types.js";
import {
  listAuditTrails,
  readAuditTrail,
  type AuditEntry,
  type AuditLogger,
} from "./auditLogger.js";
import { Orchestrator, type ToolCall, type ToolResult } from "./orchestrator.js";
import { createSessionRecorder } from "./sessionRecorder.js";
import { extractTripSlots, mapUtteranceToToolCalls } from "./intentMapper.js";
import {
  runRoteiro,
  type RunRoteiroDeps,
  type VoiceRegistoBinding,
} from "./roteiro.js";
import { FILLER_PHRASES } from "./fillerPhrases.js";
import { withRetry } from "../shared/withRetry.js";
import { PersonaVoiceAgent } from "../voice/personaVoiceAgent.js";
import { InstitutionRegistry } from "../institutions/institutionRegistry.js";
import { InstitutionDataNormalizer } from "../institutions/institutionDataNormalizer.js";
import { ContextMcpClient } from "../semantic/contextMcpClient.js";
import {
  VoiceLiveClient,
  voiceLiveConfigFromEnv,
  CONTEXT_MCP_PREFIX,
  ESCALATION_TOOL,
  type PersonaContext,
  type ToolCallEvent,
  type VoiceLiveConfig,
  type VoiceLiveEventHandler,
} from "../voice/voiceLiveClient.js";
/**
 * Demo server — serves demo-ui-v2/dist (the React PoC console; falls back to
 * the dependency-free demo-ui/ when no v2 build exists, and keeps it under
 * /v1/* either way) and runs the REAL orchestrator pipeline
 * (semantic → verify → op → audit) for the demo panel. Two input paths:
 *   - text: deterministic intent mapper (the simulated brain), and
 *   - voice: real Azure speech-to-speech via VoiceLiveClient when the env is
 *     configured — mic PCM16/24kHz streams in, tool calls run through the
 *     same governed pipeline, agent PCM audio streams back out.
 * Run: npm run demo  (default :8787). DEMO_HOST optionally restricts the bind
 * address; unset listens on all interfaces.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const VOICE_CONNECT_TIMEOUT_MS = 8000;

/** Narrow surface the demo session needs from a voice client — test seam. */
export interface VoiceSession {
  connect(personaContext: PersonaContext, role?: "concierge" | "persona"): Promise<void>;
  sendAudioChunk(base64Pcm16: string): void;
  commitAudio(): void;
  cancelResponse(): void;
  sendToolResult(callId: string, output: unknown): void;
  sayFiller(phrase: string): void;
  greet(clientName: string, language?: string): void;
  /** Roteiro voice mode — inject the persona's line as a user turn. */
  injectUserTurn?(text: string): void;
  /** Persona-agent sessions — speak one scripted line verbatim (audio out). */
  speakVerbatim?(text: string): void;
  /** Force a response to the committed input (piped-audio turns). */
  requestAgentResponse?(): void;
  close(): void;
}

export type VoiceSessionFactory = (
  cfg: VoiceLiveConfig,
  handlers: VoiceLiveEventHandler,
) => VoiceSession;

export interface DemoServerOptions {
  port?: number;
  uiDir?: string;
  auditDir?: string;
  evalDir?: string;
  env?: NodeJS.ProcessEnv;
  voiceClientFactory?: VoiceSessionFactory;
  /** Test seam — stub the hosted AWS Context MCP gateway. */
  contextMcpFactory?: () => Pick<ContextMcpClient, "callTool">;
}

export interface DemoServerHandle {
  http: Server;
  wss: WebSocketServer;
  /** Resolves to the bound port once listening. */
  ready: Promise<number>;
  close(): Promise<void>;
}

/** Dependency-free .env loader — sets only vars not already exported. */
export function loadDotEnv(root: string): void {
  const file = join(root, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) =>
      setTimeout(() => rej(new Error("voice connect timeout")), ms),
    ),
  ]);
}

export function createDemoServer(opts: DemoServerOptions = {}): DemoServerHandle {
  const port = opts.port ?? Number(process.env.DEMO_PORT ?? 8787);
  // PoC interface v2 — the React build (demo-ui-v2/dist) is the panel when
  // it exists; the dependency-free v1 panel stays reachable under /v1/* and
  // remains the fallback while no v2 build has run.
  const v2Dir = join(ROOT, "demo-ui-v2", "dist");
  const legacyDir = join(ROOT, "demo-ui");
  const uiDir = opts.uiDir ?? (existsSync(join(v2Dir, "index.html")) ? v2Dir : legacyDir);
  const auditDir = opts.auditDir ?? join(ROOT, ".audit");
  const evalDir = opts.evalDir ?? join(ROOT, "evals");
  const env = opts.env ?? process.env;
  const voiceFactory: VoiceSessionFactory =
    opts.voiceClientFactory ?? ((cfg, h) => new VoiceLiveClient(cfg, h));

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    if (url.pathname === "/audit-trails") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(listAuditTrails(auditDir)));
      return;
    }
    const m = url.pathname.match(/^\/audit\/([\w-]+)$/);
    if (m) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(readAuditTrail(auditDir, m[1]!)));
      return;
    }
    if (url.pathname === "/end-call" && req.method === "POST") {
      // End-call control plane — used by the panel's End call in bridge mode:
      // ends every live /session the way a client-sent {type:"end"} would,
      // then drops the sockets once the tail messages flush.
      const ends = [...sessionEnds.entries()];
      for (const [sock, end] of ends) {
        try {
          end();
        } catch {
          /* already closing */
        }
        setTimeout(() => {
          try {
            sock.close();
          } catch {
            /* noop */
          }
        }, 700);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ended: ends.length }));
      return;
    }
    if (url.pathname === "/eval-report") {
      // Lean eval summary for the closed-loop indicator in the demo panel.
      const reportFile = join(evalDir, "eval-report.json");
      const remediationFile = join(evalDir, "remediation-events.json");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          report: existsSync(reportFile)
            ? JSON.parse(readFileSync(reportFile, "utf8"))
            : null,
          remediation_events: existsSync(remediationFile)
            ? JSON.parse(readFileSync(remediationFile, "utf8"))
            : [],
        }),
      );
      return;
    }
    const legacy = url.pathname === "/v1" || url.pathname.startsWith("/v1/");
    const base = legacy ? legacyDir : uiDir;
    const raw = legacy ? url.pathname.slice(3) || "/index.html" : url.pathname;
    const file = normalize(raw === "/" ? "/index.html" : raw);
    const full = join(base, file);
    if (!full.startsWith(base) || !existsSync(full)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, {
      "content-type": MIME[extname(full)] ?? "text/plain",
      // The panel evolves with the server — a cached app.js silently ignores
      // newer event types (audit_entry SSE) and the trail looks batched.
      "cache-control": "no-store",
    });
    res.end(readFileSync(full));
  });

  // One HTTP server, two WS paths — ws aborts non-matching upgrades when
  // mounted with `path`, so upgrades are routed by pathname explicitly.
  const wss = new WebSocketServer({ noServer: true });
  const monitorWss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, sock, head) => {
    const path = new URL(req.url ?? "/", `http://localhost:${port}`).pathname;
    const target = path === "/session" ? wss : path === "/monitor" ? monitorWss : null;
    if (!target) {
      sock.destroy();
      return;
    }
    target.handleUpgrade(req, sock, head, (s) => target.emit("connection", s, req));
  });

  // ── Monitor hub — every /session also publishes its live stream to
  //    /monitor watchers: client audio (audio_in), concierge audio
  //    (audio_delta), transcript, audit_entry, voice_state and the rest of
  //    the session protocol. Watchers get the full call, read-only.
  const monitors = new Set<WebSocket>();
  const sessionEnds = new Map<WebSocket, () => void>();
  const toMonitors = (msg: Record<string, unknown>) => {
    if (!monitors.size) return;
    const s = JSON.stringify(msg);
    for (const m of monitors) {
      try {
        m.send(s);
      } catch {
        /* watcher closing */
      }
    }
  };
  monitorWss.on("connection", (socket: WebSocket) => {
    monitors.add(socket);
    const drop = () => monitors.delete(socket);
    socket.on("close", drop);
    socket.on("error", drop);
  });

  wss.on("connection", (socket: WebSocket) => {
    // Per-call audio recording — in.pcm (client mic as received) / out.pcm
    // (concierge as sent) / meta.jsonl, so echo and truncation are measured
    // objectively instead of guessed.
    const rec = createSessionRecorder();
    console.log("[rec]", rec.dir);
    let orchestrator: Orchestrator | null = null;
    let logger: AuditLogger | null = null;
    let auditTraceId = "";
    let personaId = "P-001";
    let voice: VoiceSession | null = null;
    let voiceAvailable = false;
    // Roteiro two-agent voice — session-bound persona context + voice config
    // so a second realtime session (the persona's own voice) can be attached
    // when the roteiro runs. [FR6.2]
    let sessionPersonaCtx: PersonaContext | null = null;
    let sessionVoiceCfg: VoiceLiveConfig | null = null;
    let offerChecked = false;
    // The concierge only speaks after the client's mic is on — the spoken
    // greeting is deferred until `mic_active` (or the first audio chunk).
    let micActive = false;
    let pendingGreet: (() => void) | null = null;
    // Roteiro voice mode — hooks the speak driver registers per turn. [FR6.2]
    let voiceOpResultHook: ((tool: string, result: ToolResult) => void) | null = null;
    let voiceOpStartHook: ((tool: string) => void) | null = null;
    let voiceSettledWaiter: (() => void) | null = null;
    // Fires when the line leaves "settled" — a response that starts inside
    // the quiet margin must re-arm the wait, not let it expire.
    let voiceUnsettledHook: (() => void) | null = null;
    // Latest VAD/response state — the persona agent waits for "settled"
    // before speaking so she never talks over the concierge.
    let voiceSettledNow = true;
    // Per-turn registo binding set by the roteiro's voice driver — while set,
    // the governed path writes to THIS registo's audit trace and carries its
    // institution dimension, not the session-bound logger. [BR6.1]
    let voiceRegisto: VoiceRegistoBinding | null = null;
    const activeLogger = (): AuditLogger | null => voiceRegisto?.logger ?? logger;
    const activeTraceId = (): string =>
      voiceRegisto ? voiceRegisto.logger.traceId : auditTraceId;
    const handleVoiceState = (state: string) => {
      const wasSettled = voiceSettledNow;
      voiceSettledNow = state === "settled";
      send({ type: "voice_state", state });
      if (state === "settled") {
        const w = voiceSettledWaiter;
        voiceSettledWaiter = null;
        w?.();
      } else if (wasSettled) {
        voiceUnsettledHook?.();
      }
    };
    let fillerIdx = 0;
    let toolChain: Promise<void> = Promise.resolve();
    let pendingToolCalls = 0;
    // call_ids the watchdog already answered for — a late real result must be
    // dropped (the brain was told "timed out"; a second result would be a
    // zombie flip-flopping a narrated failure into a silent execution).
    const timedOutCalls = new Set<string>();
    const sendVoiceResult = (callId: string | undefined, out: unknown): void => {
      if (callId !== undefined && timedOutCalls.has(callId)) return;
      try { voice?.sendToolResult(callId ?? "", out); } catch { /* closed */ }
    };
    let semanticLayer: SemanticLayer | null = null;
    let policyGateway: ReturnType<typeof selectPolicyGateway> | null = null;
    let contextMcp: Pick<ContextMcpClient, "callTool"> | null = null;
    let memorySaved = false;
    const clientLines: string[] = [];
    const receipts: { label: string; payload: Record<string, unknown> }[] = [];
    // A needs_info result parks the op here — the client's next utterance
    // supplies the missing slots and re-emits it completed (text mode only;
    // the voice brain handles the same flow natively via the tool result).
    let pendingInfo: { tool: string; args: Record<string, unknown> } | null = null;
    const send = (msg: Record<string, unknown>) => {
      // Voice events may arrive while the socket is closing — never throw.
      try {
        socket.send(JSON.stringify(msg));
      } catch {
        /* socket closing */
      }
      // Monitor hub — every session event reaches /monitor watchers live.
      toMonitors(msg);
      // Persist the spoken transcript into the audit trail alongside the
      // governed events — the conversation is recoverable post-call.
      // During a roteiro voice run the entries land on the current
      // registo's own trace, never pooled into the session trace. [BR6.1]
      if (msg["type"] === "transcript" && activeLogger()) {
        activeLogger()!.log({
          turn_id: "voice",
          event_type: "transcript",
          persona_id: personaId,
          payload: {
            speaker: msg["speaker"],
            text: msg["text"],
            ...(msg["kind"] ? { kind: msg["kind"] } : {}),
          },
        });
        // Long-term memory — the concierge learns from what the client says.
        if (msg["speaker"] === "client" && typeof msg["text"] === "string") {
          clientLines.push(msg["text"]);
          // Health disclosure → governed context: a declared active condition
          // gates partner-facing reservations (POL-PRIV-002 §3.2, RULE-MED-002).
          if (orchestrator && ILLNESS_DISCLOSURE_RE.test(msg["text"])) {
            orchestrator.addClientDisclosure(personaId, {
              type: "active_condition",
              severity: "moderate",
              description: `client-declared in-call: "${msg["text"].slice(0, 120)}"`,
            });
          }
        }
      }
    };
    /**
     * Persist what the client told us into the context layer's long-term
     * memory — next call's personaCtx carries it via memory_summary.
     */
    const persistClientMemory = async (): Promise<void> => {
      if (memorySaved || clientLines.length === 0) return;
      memorySaved = true;
      const note = `call ${auditTraceId} — client said: "${clientLines.join(' | ')}"`.slice(0, 500);
      try {
        // Governed write — client memory lands in the context through the
        // gateway tool (ops___recordClientMemory under the policy engine),
        // never a direct client→store call. [BR6.2]
        if (policyGateway?.callGatewayOp) {
          await policyGateway.callGatewayOp("recordClientMemory", {
            persona_id: personaId,
            note,
          });
          return;
        }
        if (!semanticLayer?.recordClientMemory) return;
        await semanticLayer.recordClientMemory(personaId, note);
      } catch (err) {
        console.error("[memory]", err instanceof Error ? err.message : err);
      }
    };
    /**
     * Feedback loop — when the call/session ends, the finished trace goes to
     * the Agent Context via PutTrace so trace analysis can extract learnings
     * (the API contract: "when an agent finishes a task or session worth
     * learning from" — never per operation). [FR8.1]
     */
    let traceSubmitted = false;
    const submitSessionTrace = async (): Promise<void> => {
      if (traceSubmitted || !auditTraceId) return;
      const submit = (semanticLayer as { submitSessionTrace?: (i: {
        sessionId: string;
        entries: AuditEntry[];
        metadata?: Record<string, string>;
      }) => Promise<string | undefined> } | null)?.submitSessionTrace;
      if (!submit) return;
      traceSubmitted = true;
      try {
        const sid = await submit.call(semanticLayer, {
          sessionId: auditTraceId,
          entries: readAuditTrail(auditDir, auditTraceId),
          metadata: { persona_id: personaId, agentName: "meridian-line" },
        });
        console.log(`[trace] session ${auditTraceId} submitted to Agent Context (sessionId=${sid ?? "?"})`);
      } catch (err) {
        console.error("[trace]", err instanceof Error ? err.message : err);
      }
    };
    const sendAudit = () =>
      send({ type: "audit", entries: readAuditTrail(auditDir, activeTraceId()) });
    // Per-entry SSE push — every governed event reaches the panel the moment
    // it is written, not on step boundaries.
    const auditSSE = (entry: AuditEntry) =>
      send({ type: "audit_entry", entry });
    /** Client-declared active health condition — pt-BR + EN. Feeds the
     * governed context (RULE-MED-002 / POL-PRIV-002 §3.2). */
    const ILLNESS_DISCLOSURE_RE =
      /grip|resfri|doente|doen[cç]a|febre|mal.?estar|enjo|sick|ill\b|flu\b|fever|cold\b/i;

    /**
     * One brain tool call through the governed pipeline — the LLM NEVER
     * decides policy: semantic → verify → op → audit happens here. [FR3]
     */
    const enqueueVoiceToolCall = (e: ToolCallEvent): void => {
      if (e.name in OPS_REGISTRY) voiceOpStartHook?.(e.name);
      // EVERY inbound tool call is auditable at receipt — before any dispatch.
      // Without this, calls routed outside OPS_REGISTRY (semanticQuery,
      // escalateToHuman, unknown names) or queued behind a running op left no
      // trace — a phantom call the brain acted on was invisible in the trail.
      activeLogger()?.log({
        turn_id: `tool-${e.call_id ?? e.name}`,
        event_type: "tool_call",
        persona_id: personaId,
        payload: {
          tool: e.name,
          call_id: e.call_id,
          queued: pendingToolCalls > 0,
          ...(e.arguments ? { arguments: e.arguments.slice(0, 300) } : {}),
        },
      });
      pendingToolCalls++;
      toolChain = toolChain
        .then(async () => {
          // Watchdog — the brain MUST get a tool result: any stall inside the
          // governed hop (a hung upstream, a dropped WS frame) resolves as a
          // transbordo instead of freezing the call. The timer is CANCELLED
          // when the real hop resolves — otherwise it fires anyway and sends
          // a phantom transbordo result on top of a successful outcome. [NFR3]
          let timer: ReturnType<typeof setTimeout> | undefined;
          const watchdog = new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              if (e.call_id !== undefined) timedOutCalls.add(e.call_id);
              send({ type: "activity", label: `${e.name} — governed hop timed out, degrading` });
              try {
                voice?.sendToolResult(e.call_id, {
                  status: "transbordo",
                  message: "The governed check timed out. Tell the client you could not complete it right now and offer escalateToHuman.",
                });
              } catch { /* session already closed */ }
              resolve();
            }, 20000);
          });
          try {
            await Promise.race([handleVoiceToolCall(e), watchdog]);
          } finally {
            clearTimeout(timer);
            pendingToolCalls--;
          }
        })
        .catch((err) =>
          send({
            type: "voice_status",
            status: "error",
            message: String(err instanceof Error ? err.message : err),
          }),
        );
    };
    /**
     * Resolve the bound registo's institution dimension once per binding —
     * institution_id/role/normalized — lazily through the registry +
     * normalizer when the roteiro did not pass them through. [BR2.3]
     */
    const resolveRegisto = (b: VoiceRegistoBinding): VoiceRegistoBinding => {
      if (b.institution_id && b.normalized) return b;
      try {
        const inst = new InstitutionRegistry()
          .list()
          .find(
            (i) =>
              i.client_ref === (b.persona_id ?? personaId) &&
              (!b.institution_role || i.role === b.institution_role),
          );
        if (inst) {
          b.institution_id = b.institution_id ?? inst.institution_id;
          b.institution_role = b.institution_role ?? inst.role;
          b.normalized =
            b.normalized ?? new InstitutionDataNormalizer().load(inst).record;
        }
      } catch (err) {
        console.error("[registo]", err instanceof Error ? err.message : err);
      }
      return b;
    };
    /**
     * The registo the governed path runs under this turn — undefined outside
     * a roteiro voice binding, where the orchestrator's default bank registo
     * applies. [BR2.3]
     */
    const registoCtxFor = (): RegistoContext | undefined => {
      if (!voiceRegisto) return undefined;
      const r = resolveRegisto(voiceRegisto);
      if (!r.institution_id || !r.institution_role) return undefined;
      return {
        institution_id: r.institution_id,
        institution_role: r.institution_role,
        ...(r.normalized !== undefined ? { normalized: r.normalized } : {}),
      };
    };
    const handleVoiceToolCall = async (e: ToolCallEvent): Promise<void> => {
      const govLogger = activeLogger();
      if (!orchestrator || !govLogger || !voice) return;
      if (e.name.startsWith(CONTEXT_MCP_PREFIX)) {
        // Real AWS Context operation — forward verbatim to the hosted MCP
        // gateway (context-mcp.us-east-1.api.aws/mcp). No façade: args go in
        // unchanged and the MCP result goes back to the brain unchanged.
        send({ type: "activity", label: `${e.name} → AWS Context MCP…` });
        try {
          if (!contextMcp) {
            contextMcp = opts.contextMcpFactory?.() ?? new ContextMcpClient({
              region: process.env.AWS_REGION || "us-east-1",
              agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
              ...(process.env.AWS_CONTEXT_CONNECTION_ID
                ? { connectionId: process.env.AWS_CONTEXT_CONNECTION_ID }
                : {}),
            });
          }
          const args = (() => {
            try { return JSON.parse(e.arguments) as Record<string, unknown>; }
            catch { return {}; }
          })();
          const result = await contextMcp.callTool(e.name, args);
          govLogger.log({
            turn_id: `mcp-${e.call_id ?? e.name}`,
            event_type: "context_access",
            persona_id: personaId,
            payload: {
              resource: e.name,
              target: String(args["query"] ?? args["agentContextId"] ?? "").slice(0, 80),
              result: "mcp_ok",
            },
          });
          sendVoiceResult(e.call_id, result);
        } catch (err) {
          sendVoiceResult(e.call_id, {
            status: "error",
            error: `context_mcp: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        sendAudit();
        return;
      }
      if (e.name === ESCALATION_TOOL) {
        // Client-initiated (or agent-initiated) human handoff — not a governed
        // op, so no verify; the handoff itself is the escalation. [FR7]
        let reason = "agent requested a human attendant";
        // Who asked for the handoff — the brain escalates on its own when it
        // can't complete; a client-driven request passes client_requested.
        let clientRequested = false;
        try {
          const a = JSON.parse(e.arguments) as Record<string, unknown>;
          if (typeof a["reason"] === "string") reason = a["reason"];
          if (a["client_requested"] === true) clientRequested = true;
        } catch { /* keep defaults */ }
        govLogger.log({
          turn_id: "handoff",
          event_type: "transbordo",
          persona_id: personaId,
          payload: {
            client_requested: clientRequested,
            reason,
            handoff_to: "Private Banker",
            recommended_next_action: "Private Banker joins the line immediately",
          },
        });
        send({ type: "call_state", state: "escalated" });
        sendAudit();
        sendVoiceResult(e.call_id, {
          status: "handoff",
          message: "Handoff initiated — the Private Banker is being connected. Say a brief parting line to the client.",
        });
        return;
      }
      if (!(e.name in OPS_REGISTRY)) {
        // Unknown/hallucinated tool — fail closed, never execute. The result
        // tells the brain EXACTLY what to do: without it, the model retries
        // the same invented name in a loop and the call freezes. [FR5.3]
        govLogger.log({
          turn_id: "boundary",
          event_type: "op_outcome",
          persona_id: personaId,
          op: { op_id: `gate-${Date.now()}`, kind: e.name, status: "blocked" },
          payload: { reason: `unsupported_tool: ${e.name}` },
        });
        sendAudit();
        sendVoiceResult(e.call_id, {
          status: "error",
          error: "unknown_tool",
          // The result steers the brain explicitly — a bare error makes the
          // model retry the same invented name in a loop and the call
          // freezes. [FR5.3]
          guidance: `This concierge has no '${e.name}' capability. Do NOT retry it or invent another name. Tell the client you cannot complete that specific request, offer what you CAN do (travel notice, FX, lounge, transfer, flight booking, exclusive experience, travel insurance), and offer escalateToHuman if they want more.`,
        });
        return;
      }
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(e.arguments) as Record<string, unknown>;
      } catch {
        args = {};
      }
      // The brain sometimes emits explicit nulls for optional params — they
      // fail the gateway toolSchema ("null found, string expected"). A null
      // carries no information: drop it, keep the param absent.
      for (const k of Object.keys(args)) {
        if (args[k] === null || args[k] === undefined) delete args[k];
      }
      const call: ToolCall = {
        tool: e.name as OperationKind,
        persona_id: personaId,
        args,
        detected_intent:
          typeof args["detected_intent"] === "string"
            ? (args["detected_intent"] as string)
            : `voice tool call ${e.name}`,
      };
      // Governed context params — alias, medical + the lastro each rule
      // needs, resolved under the registo; sourced from the context layer,
      // never from model output. [FR5.1, NFR5]
      call.args = {
        ...call.args,
        ...(await orchestrator.buildGovernedParams(call.tool, personaId, registoCtxFor(), govLogger)),
      };
      // Registo dimension — while the roteiro voice driver is bound, the
      // governed path runs under the current registo (its own logger +
      // institution context). [BR6.1, BR2.3]
      const registoCtx = registoCtxFor();
      // Filler-phrase shim — spoken while the governed hop runs. [FR2.2]
      send({ type: "activity", label: `${e.name} → AWS Context + Greenlight verify…` });
      const filler = FILLER_PHRASES[fillerIdx++ % FILLER_PHRASES.length]!;
      voice.sayFiller(filler);
      send({ type: "transcript", speaker: "agent", kind: "filler", text: filler });
      const t0 = performance.now();
      const result = await orchestrator.handleToolCall(call, govLogger, registoCtx);
      send({
        type: "turn_latency",
        latency_ms: Math.round(performance.now() - t0),
      });
      // Proactivity check — governed metrics only, at most once per call. [FR3.2]
      let offer: string | null = null;
      if (!offerChecked) {
        offerChecked = true;
        const evaluated = await orchestrator.evaluateProactiveOffer(
          personaId,
          `voice-offer-${Date.now()}`,
          govLogger,
        );
        offer = evaluated.offer;
        if (offer) {
          send({ type: "transcript", speaker: "agent", kind: "offer", text: offer });
        }
      }
      sendVoiceResult(e.call_id, toolResultPayload(result, offer));
      send(verdictTranscriptFor(e.name, result));
      send(resultToTranscript(result));
      voiceOpResultHook?.(call.tool, result);
      // Governed Transbordo = escalation to the banker — surface the call state. [FR7]
      if (result.status === "transbordo") send({ type: "call_state", state: "escalated" });
      if (result.status === "executed") {
        receipts.push({
          label: result.receipt.summary,
          payload: result.receipt.payload,
        });
      }
      sendAudit();
    };

    /** End this call's session — shared by the client-sent {type:"end"}
     *  message and the POST /end-call control plane: the watcher's End call
     *  button ends the REAL call, not just the local panel state. */
    const endSessionCall = () => {
      if (!logger) return;
      rec.event("call_end");
      logger.log({ turn_id: "end", event_type: "call_end", payload: { receipts: receipts.length } });
      void persistClientMemory();
      void submitSessionTrace();
      voice?.close();
      voiceAvailable = false;
      send({
        type: "confirmation_card",
        audit_trace_id: auditTraceId,
        itinerary: "Geneva → Milan → Dubai (updated)",
        receipts,
      });
      sendAudit();
    };
    sessionEnds.set(socket, endSessionCall);

    socket.on("message", async (raw: { toString(): string }) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (msg["type"] === "connect") {
        personaId = String(msg["persona_id"] ?? "P-001");
        const semantic = selectSemanticLayer();
        semanticLayer = semantic;
        const gateway = selectPolicyGateway();
        policyGateway = gateway;
        orchestrator = new Orchestrator({
          semantic,
          gateway,
          auditDir,
          // Real Greenlight path: allowed ops execute THROUGH the AgentCore
          // Gateway (ops___* tools) — the Cedar policy engine authorizes the
          // call before the ops Lambda runs. [FR5]
          ...(gateway instanceof GreenlightGatewayAdapter
            ? {
                opExecutor: async (op, _decision) => {
                  const r = await gateway.callGatewayOp(op.kind, op.params);
                  return r as unknown as OpReceipt;
                },
              }
            : {}),
        });
        const trace = orchestrator.newAuditTrace();
        auditTraceId = trace.auditTraceId;
        logger = trace.logger;
        logger.onEntry = auditSSE;
        // Context-layer outage degrades to the local layer for the greeting,
        // but governed calls keep the real adapter (fail-closed on verify). [FR1.1]
        let persona;
        try {
          persona = await semantic.getPersona(personaId);
        } catch (err) {
          console.error("[context]", err instanceof Error ? err.message : err);
          send({
            type: "voice_status",
            status: "error",
            message: "AWS Context unavailable — local context layer for this session",
          });
          persona = await new LocalSemanticLayer().getPersona(personaId);
        }

        // ── Voice attach — real Azure speech-to-speech when env configures
        // it; otherwise the panel stays in text mode (voice_available=false).
        const vcfg = voiceLiveConfigFromEnv(env);
        let voiceMode: string | null = null;
        if (vcfg) {
          const personaCtx: PersonaContext = {
            persona_id: persona.persona_id,
            alias: persona.alias,
            display_name: persona.display_name,
            requires_alias: persona.requires_alias,
            metrics_summary: GOVERNED_METRICS.map(
              (n) => `${n}=${persona.metrics[n].value} ${persona.metrics[n].unit}`,
            ).join("; "),
            language: persona.preferences.language,
            ...(persona.nationality ? { nationality: persona.nationality } : {}),
            itinerary_summary: persona.itinerary
              .map((e) => `${e.date} ${e.city} — ${e.purpose}`)
              .join(" | "),
            segment: persona.segment,
            affinities: persona.affinities,
            memory_summary: (persona.memory ?? [])
              .slice(-5)
              .map((m) => m.note)
              .join(" | "),
            medical_summary: [
              ...persona.medical_alerts.map((a) => a.description),
              ...persona.preferences.dietary.map((d) => `diet: ${d}`),
            ].join("; "),
          };
          sessionPersonaCtx = personaCtx;
          sessionVoiceCfg = vcfg;
          const vh: VoiceLiveEventHandler = {
            onAudioDelta: (data) => {
              rec.out(data);
              send({ type: "audio_delta", data });
            },
            onTranscript: (speaker, text) =>
              send({ type: "transcript", speaker, text }),
            onVoiceState: handleVoiceState,
            onToolCall: enqueueVoiceToolCall,
            onError: (err) => {
              console.error("[voice]", err.message);
              send({ type: "voice_status", status: "error", message: err.message });
            },
            onClose: () => {
              voiceAvailable = false;
              send({ type: "voice_status", status: "closed" });
            },
          };
          try {
            // Connect retries — each attempt opens a FRESH session object and
            // the timed-out socket is discarded before the next try. [NFR2.5]
            voice = await withRetry(async () => {
              const c = voiceFactory(vcfg!, vh);
              try {
                await withTimeout(
                  c.connect(personaCtx),
                  VOICE_CONNECT_TIMEOUT_MS,
                );
                return c;
              } catch (err) {
                c.close();
                throw err;
              }
            });
            voiceAvailable = true;
            voiceMode = vcfg!.apiKind ?? "voice-live";
          } catch {
            send({
              type: "voice_status",
              status: "unavailable",
              message: "voice session could not be opened — text mode",
            });
          }
        }
        send({
          type: "connected",
          audit_trace_id: auditTraceId,
          voice_available: voiceAvailable,
          voice_mode: voiceMode,
          // privacy pill — alias-respecting client identity for the Active Call bar
          persona: {
            persona_id: persona.persona_id,
            display_name: persona.display_name,
            alias: persona.alias,
            requires_alias: persona.requires_alias,
          },
        });
        // The concierge answers the call — spoken greeting when voice is
        // live, transcript-only in text mode. [FR2.1]
        const clientName = persona.requires_alias
          ? persona.alias
          : persona.display_name;
        if (voiceAvailable && voice) {
          // Hold the spoken greeting until the client's mic is live — the
          // Meridian agent never talks into a muted call.
          const v = voice;
          const doGreet = () =>
            v.greet(clientName ?? "there", persona.preferences.language);
          if (micActive) doGreet();
          else pendingGreet = doGreet;
        } else {
          send({
            type: "transcript",
            speaker: "agent",
            text: persona.preferences.language?.startsWith("pt")
              ? `Bom dia, ${clientName}. Meridian Line — como posso ajudar?`
              : `Good day, ${clientName}. Meridian Line — how may I help?`,
          });
        }
        return;
      }
      // ── Client mic is live — release the deferred spoken greeting. ──
      if (msg["type"] === "mic_active") {
        micActive = true;
        const g = pendingGreet;
        pendingGreet = null;
        g?.();
        return;
      }
      // ── Voice channel — mic PCM16 chunks to Azure, barge-in, commit. ──
      if (msg["type"] === "audio_chunk") {
        // A streamed chunk is itself proof the mic is on (clients that never
        // send mic_active still gate correctly).
        if (!micActive) {
          micActive = true;
          const g = pendingGreet;
          pendingGreet = null;
          g?.();
        }
        if (voiceAvailable && voice) {
          voice.sendAudioChunk(String(msg["data"] ?? ""));
        }
        rec.in(String(msg["data"] ?? ""));
        // Monitor hub — the client's own voice reaches watchers as audio_in.
        toMonitors({ type: "audio_in", data: msg["data"] });
        return;
      }
      if (msg["type"] === "audio_commit") {
        voice?.commitAudio();
        return;
      }
      if (msg["type"] === "interrupt") {
        rec.event("playback_clear", { src: "interrupt" });
        voice?.cancelResponse();
        send({ type: "playback_clear" });
        return;
      }
      if (msg["type"] === "utterance" && orchestrator && activeLogger()) {
        const govLogger = activeLogger()!;
        const uPersonaId = String(msg["persona_id"] ?? personaId);
        const text = String(msg["text"] ?? "");
        send({ type: "transcript", speaker: "client", text });
        // Health disclosure in text mode — same governed-context rule as the
        // transcript path (POL-PRIV-002 §3.2, RULE-MED-002).
        if (ILLNESS_DISCLOSURE_RE.test(text)) {
          orchestrator.addClientDisclosure(uPersonaId, {
            type: "active_condition",
            severity: "moderate",
            description: `client-declared in-call: "${text.slice(0, 120)}"`,
          });
        }
        let calls = mapUtteranceToToolCalls(text, uPersonaId);
        // Pending needs_info — treat this utterance as the client answering
        // with the missing facts: extract trip slots and re-emit the op
        // completed. Extracting nothing means the client moved on.
        if (pendingInfo) {
          const slots = extractTripSlots(text);
          if (Object.keys(slots).length) {
            calls = [
              {
                tool: pendingInfo.tool as ToolCall["tool"],
                persona_id: uPersonaId,
                args: { ...pendingInfo.args, ...slots },
                detected_intent: `${pendingInfo.tool} — client supplied missing trip details`,
              },
            ];
          }
          pendingInfo = null;
        }
        if (calls.length === 0) {
          // Explicit request for a human attendant — handoff, not a dead end. [FR7]
          if (/human|banker|agent|representative|person|manager|atendente|humano|gerente|pessoa/i.test(text)) {
            govLogger.log({
              turn_id: "handoff",
              event_type: "transbordo",
              persona_id: uPersonaId,
              payload: {
                client_requested: true,
                reason: "client requested a human attendant",
                handoff_to: "Private Banker",
                recommended_next_action: "Private Banker joins the line immediately",
              },
            });
            send({ type: "call_state", state: "escalated" });
            send({
              type: "transcript",
              speaker: "agent",
              text: "Of course — I'm bringing your Private Banker into this call now.",
            });
            sendAudit();
            return;
          }
          send({ type: "transcript", speaker: "agent", text: "I can help with travel, lounges, transfers, FX, and exclusive experiences." });
          return;
        }
        // Populate governed alias + medical params for partner-facing ops.
        for (const c of calls) {
          c.args = { ...c.args, ...(await orchestrator.buildGovernedParams(c.tool, uPersonaId, registoCtxFor(), govLogger)) };
        }
        send({ type: "activity", label: `${calls.map((c) => c.tool).join(" + ")} → AWS Context + Greenlight verify…` });
        const t0 = performance.now();
        const results = await orchestrator.handleTurn(calls, govLogger, registoCtxFor());
        const latencyMs = Math.round(performance.now() - t0);
        send({ type: "turn_latency", latency_ms: latencyMs });
        for (let i = 0; i < results.length; i++) {
          const r = results[i]!;
          if (r.filler) send({ type: "transcript", speaker: "agent", kind: "filler", text: r.filler });
          send(verdictTranscriptFor(calls[i]!.tool, r));
          send(resultToTranscript(r));
          if (r.status === "transbordo") send({ type: "call_state", state: "escalated" });
          if (r.status === "needs_info") {
            pendingInfo = { tool: calls[i]!.tool, args: { ...calls[i]!.args } };
          }
          if (r.status === "executed") {
            receipts.push({ label: r.receipt.summary, payload: r.receipt.payload });
          }
          sendAudit();
        }
        // Proactivity check — governed metrics only. [FR3.2]
        const offer = await orchestrator.evaluateProactiveOffer(uPersonaId, `turn-offer-${Date.now()}`, govLogger);
        if (offer.offer) send({ type: "transcript", speaker: "agent", kind: "offer", text: offer.offer });
        sendAudit();
        return;
      }
      // ── Roteiro — the persona runs the full institution-service script
      // solo (persona's own voice) for both registos: ontology → semantic →
      // policies → the five ops, streamed through the same governed path. [FR1, FR6.2]
      if (msg["type"] === "reset_ledger") {
        // Governed context reset — the reset itself rides the gateway as
        // ops___resetLedger (authorized by Cedar like any other write). [BR6.2]
        const pid = String(msg["persona_id"] ?? personaId);
        if (!policyGateway?.callGatewayOp) {
          send({ type: "transcript", speaker: "agent", kind: "filler",
            text: "Ledger reset needs the Greenlight gateway path." });
          return;
        }
        try {
          const r = await policyGateway.callGatewayOp("resetLedger", { persona_id: pid });
          send({ type: "transcript", speaker: "agent", kind: "filler",
            text: `Ledger reset for ${pid} — ${(r as {payload?: {deleted?: number}}).payload?.deleted ?? 0} entries removed (context source regenerated).` });
        } catch (err) {
          send({ type: "transcript", speaker: "agent", kind: "filler",
            text: `Ledger reset failed: ${err instanceof Error ? err.message : err}` });
        }
        sendAudit();
        return;
      }

      if (msg["type"] === "run_roteiro" && orchestrator && semanticLayer) {
        let registros: RunRoteiroDeps["registros"] = Array.isArray(
          msg["registros"],
        )
          ? ((msg["registros"] as unknown[]).map(
              String,
            ) as unknown as RunRoteiroDeps["registros"])
          : undefined;
        // Voice roteiro — TWO voice agents on the line. The persona is a
        // second realtime session with her own voice; each scripted line is
        // spoken aloud and piped into Meridian's input buffer like a real
        // caller's mic — the concierge hears speech, not injected text.
        // The driver iterates the institution registos converging on the
        // session persona's client_ref — no longer a forced single-persona
        // run. [FR6.2, BR1.1, WF3]
        let voiceDriver: RunRoteiroDeps["voice"];
        let personaAgent: PersonaVoiceAgent | null = null;
        if (msg["voice"] === true && voiceAvailable && voice?.injectUserTurn) {
          try {
            const insts = new InstitutionRegistry()
              .list()
              .filter((i) => i.client_ref === personaId);
            // Only auto-resolve when the caller didn't pass a registros
            // list — an explicit override always wins.
            if (!registros && insts.length) {
              registros = insts.map((i) => i.institution_id);
            }
          } catch (err) {
            console.error(
              "[roteiro] institution registry:",
              err instanceof Error ? err.message : err,
            );
          }
          const v = voice;
          if (sessionVoiceCfg && sessionPersonaCtx) {
            const personaCtx = sessionPersonaCtx;
            const agent = new PersonaVoiceAgent(
              { ...sessionVoiceCfg },
              voiceFactory,
              {
                onAudioDelta: (data) => {
                  // The persona's voice becomes Meridian's mic input — and is
                  // audible in the panel so the call carries two voices.
                  v.sendAudioChunk(data);
                  rec.out(data);
                  send({ type: "audio_delta", data });
                },
                onVoiceState: (state) => {
                  // Her line is done being spoken — force the turn closed on
                  // Meridian's side: semantic VAD does not close piped-TTS
                  // turns, and a manual commit does not auto-respond either.
                  // commit → response.create, ordered on the wire.
                  if (state === "settled") {
                    v.commitAudio();
                    v.requestAgentResponse?.();
                  }
                },
                onError: (err) =>
                  console.error("[voice:persona]", err.message),
              },
            );
            try {
              await withRetry(() =>
                withTimeout(
                  agent.connect(personaCtx),
                  VOICE_CONNECT_TIMEOUT_MS,
                ),
              );
              personaAgent = agent;
            } catch {
              agent.close(); // falls back to injected text turns below
            }
          }
          const speakLine = (utterance: string) => {
            if (personaAgent?.canSpeak) {
              personaAgent.speak(utterance);
            } else {
              v.injectUserTurn?.(utterance);
            }
          };
          /**
           * Settle-wait for a narrated line — resolves once the concierge
           * side has actually spoken it (an unsettle→settle cycle), or after
           * a short grace when no audio ever starts (queued/failed line).
           */
          const waitLineSpoken = (timeoutMs = 30000): Promise<void> =>
            new Promise((resolve, reject) => {
              let sawUnsettle = !voiceSettledNow;
              const cleanup = () => {
                clearTimeout(timer);
                clearTimeout(grace);
                if (voiceSettledWaiter === onSettled) voiceSettledWaiter = null;
                if (voiceUnsettledHook === onUnsettled) voiceUnsettledHook = null;
              };
              const timer = setTimeout(() => {
                cleanup();
                reject(new Error("narration settle timeout"));
              }, timeoutMs);
              const grace = setTimeout(() => {
                if (!sawUnsettle) {
                  cleanup();
                  resolve();
                }
              }, 4000);
              const onSettled = () => {
                if (sawUnsettle) {
                  cleanup();
                  resolve();
                } else {
                  voiceSettledWaiter = onSettled;
                }
              };
              const onUnsettled = () => {
                sawUnsettle = true;
              };
              voiceUnsettledHook = onUnsettled;
              voiceSettledWaiter = onSettled;
            });
          voiceDriver = {
            // The governed path binds to the CURRENT registo's trace +
            // institution dimension per turn — never the session trace. [BR6.1]
            bindRegisto: (binding) => {
              voiceRegisto = { ...binding };
              voiceRegisto.logger.onEntry = auditSSE;
            },
            // WF3 — concierge narration goes out on the concierge session
            // (response.create/speakVerbatim); persona-attributed lines go
            // out on her own session. No retry here: a failure can land
            // after audio was already emitted, and retrying would speak the
            // line twice — errors propagate instead. [BR5.1]
            narrate: async (line) => {
              const transcript = {
                type: "transcript",
                speaker: line.speaker === "persona" ? "client" : "agent",
                kind: "narration",
                text: line.text,
              };
              if (line.speaker === "persona" && personaAgent?.canSpeak) {
                personaAgent.speak(line.text);
                send(transcript);
                await waitLineSpoken();
              } else if (v.speakVerbatim) {
                // concierge line on the concierge session — the existing
                // speakVerbatim/response.create mechanism. [BR5.1]
                v.speakVerbatim(line.text);
                send(transcript);
                await waitLineSpoken();
              } else {
                v.sayFiller(line.text);
                send(transcript);
                await new Promise((r) => setTimeout(r, 1200));
              }
            },
            speak: (utterance, expected) =>
              new Promise((resolve) => {
                const results: { tool: string; result: ToolResult }[] = [];
                let inFlight = 0;
                let quietTimer: ReturnType<typeof setTimeout> | null = null;
                const clearQuiet = () => {
                  if (quietTimer) {
                    clearTimeout(quietTimer);
                    quietTimer = null;
                  }
                };
                const finish = (
                  out: { tool: string; result: ToolResult } | { error: string },
                ) => {
                  clearTimeout(timer);
                  clearQuiet();
                  voiceOpResultHook = null;
                  voiceOpStartHook = null;
                  voiceSettledWaiter = null;
                  voiceUnsettledHook = null;
                  resolve(out);
                };
                const timer = setTimeout(
                  () =>
                    finish(
                      results.length > 0 || inFlight > 0
                        ? {
                            error: `brain emitted ${results.map((r) => r.tool).join(", ") || "other ops"} — expected ${expected}`,
                          }
                        : { error: "no governed op emitted for the utterance" },
                    ),
                  120_000,
                );
                const hitNow = () => results.find((r) => r.tool === expected);
                // Quiet margin after a settled line. A response that starts
                // inside it cancels the timer; the next settle starts a new
                // one. Do not count further settles from the hit: the result
                // can land after the tool-call response already settled, and
                // the outcome is already spoken in that settle.
                const armQuiet = () => {
                  clearQuiet();
                  quietTimer = setTimeout(() => {
                    quietTimer = null;
                    const hit = hitNow();
                    if (hit && voiceSettledNow) finish(hit);
                    else voiceSettledWaiter = onSettled;
                  }, 1500);
                };
                const onSettled = () => {
                  if (!hitNow()) {
                    voiceSettledWaiter = onSettled;
                    return;
                  }
                  armQuiet();
                };
                voiceOpStartHook = () => {
                  inFlight++;
                };
                voiceOpResultHook = (tool, result) => {
                  inFlight--;
                  results.push({ tool, result });
                  if (tool === expected && voiceSettledNow) armQuiet();
                };
                voiceUnsettledHook = () => {
                  if (!quietTimer) return;
                  clearQuiet();
                  voiceSettledWaiter = onSettled;
                };
                voiceSettledWaiter = onSettled;
                // Turn-taking: if the concierge is still speaking (ack from
                // the previous op), hold the persona's line until she lands.
                if (voiceSettledNow) {
                  speakLine(utterance);
                } else {
                  const prior = voiceSettledWaiter;
                  voiceSettledWaiter = () => {
                    prior();
                    speakLine(utterance);
                  };
                }
              }),
          };
        }
        try {
          const result = await runRoteiro({
            orchestrator,
            semantic: semanticLayer,
            ...(registros ? { registros } : {}),
            ...(voiceDriver ? { voice: voiceDriver } : {}),
            emit: (e) => {
              if (e["type"] === "audit") {
                send({
                  type: "audit",
                  entries: readAuditTrail(auditDir, String(e["trace_id"] ?? auditTraceId)),
                });
                return;
              }
              send(e);
            },
          });
          send({ type: "roteiro_result", result });
        } catch (err) {
          // u1 errors rise — an invalid registry or an unknown registo name
          // means the run never started; surface the aborted run honestly.
          send({
            type: "roteiro_result",
            result: {
              registros: [],
              errors: 1,
              divergent: false,
              passed: false,
              aborted_at: "registry",
              duration_ms: 0,
            },
          });
          send({
            type: "voice_status",
            status: "error",
            message: `roteiro: ${err instanceof Error ? err.message : String(err)}`,
          });
        } finally {
          // Unbind the last registo — post-roteiro turns go back to the
          // session trace. [BR6.1]
          voiceRegisto = null;
          personaAgent?.close();
        }
        return;
      }
      if (msg["type"] === "end") endSessionCall();
    });

    socket.on("close", () => {
      rec.close();
      sessionEnds.delete(socket);
      void persistClientMemory();
      void submitSessionTrace();
      voiceRegisto = null;
      voice?.close();
      voice = null;
      voiceAvailable = false;
    });
    socket.on("error", () => {
      rec.close();
      sessionEnds.delete(socket);
      voiceRegisto = null;
      voice?.close();
      voice = null;
      voiceAvailable = false;
    });
  });

  const ready = new Promise<number>((res) => {
    const onListening = (): void => {
      const addr = http.address();
      res(typeof addr === "object" && addr ? addr.port : port);
    };
    if (env.DEMO_HOST) http.listen(port, env.DEMO_HOST, onListening);
    else http.listen(port, onListening);
  });

  return {
    http,
    wss,
    ready,
    close: () =>
      new Promise<void>((res) => {
        wss.close();
        monitorWss.close();
        http.close(() => res());
      }),
  };
}

function toolResultPayload(
  r: ToolResult & { filler?: string },
  offer: string | null,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    r.status === "executed"
      ? {
          status: "executed",
          summary: r.receipt.summary,
          receipt_id: r.receipt.receipt_id,
          payload: r.receipt.payload,
          audit_trace_id: r.audit_trace_id,
          policy: r.policy,
          ...(r.offers?.length ? { offers: r.offers } : {}),
        }
      : r.status === "denied"
        ? {
            status: "denied",
            reason: r.reason,
            // Speakable line — the brain reports the refusal, never goes mute.
            client_acknowledgement:
              r.client_acknowledgement ??
              "I'm unable to complete that request under your current arrangements.",
            audit_trace_id: r.audit_trace_id,
            policy: r.policy,
          }
        : r.status === "needs_info"
          ? {
              status: "needs_info",
              missing_fields: r.missing_fields,
              request_completed: false,
              // Speakable question — the brain asks the client, never invents.
              client_acknowledgement: r.client_acknowledgement,
              audit_trace_id: r.audit_trace_id,
            }
        : {
            status: "transbordo",
            request_completed: false,
            client_acknowledgement: r.client_acknowledgement,
            summary: r.summary,
            audit_trace_id: r.audit_trace_id,
            policy: r.policy,
          };
  if (offer) base["proactive_offer"] = offer;
  return base;
}

/** Explicit policy verdict per op — what was allowed/denied and by WHICH
 * rules, under which registo context. Same contract as the roteiro's
 * verdictTranscript. [FR5.6] */
function verdictTranscriptFor(
  tool: string,
  r: ToolResult,
): Record<string, unknown> {
  const pi = r.policy?.institution;
  const ctx = pi ? ` · registo ${pi.institution_id} (${pi.institution_role})` : "";
  const text =
    r.status === "executed"
      ? `✔ ${tool} PERMITIDO — autorizado por ${
          r.policy?.authorized_by?.length
            ? r.policy.authorized_by.join(", ")
            : "Greenlight Allow — nenhuma regra bloqueante aplicável"
        }${ctx}`
      : r.status === "denied"
        ? `⛔ ${tool} NEGADO — ${
            r.policy?.policy_id
              ? `${r.policy.policy_id}${r.policy.source_clause ? ` (${r.policy.source_clause})` : ""}: `
              : ""
          }${r.reason}${ctx}`
        : r.status === "transbordo"
          ? `⛔ ${tool} TRANSBORDO — ${r.summary.blocked_policy_id ?? "policy"}: ${r.summary.denial_reason}${ctx}`
          : r.status === "needs_info"
            ? `? ${tool} INCOMPLETO — faltam: ${r.missing_fields.join(", ")} — atendente deve perguntar${ctx}`
            : `✖ ${tool} — integration error${ctx}`;
  return { type: "transcript", speaker: "agent", kind: "verdict", text };
}

function resultToTranscript(r: ToolResult & { filler?: string }): Record<string, unknown> {
  if (r.status === "executed") {
    return { type: "transcript", speaker: "agent", text: `Done — ${r.receipt.summary}` };
  }
  if (r.status === "denied") {
    return { type: "transcript", speaker: "agent", text: "I'm unable to complete that request under your current arrangements." };
  }
  if (r.status === "needs_info") {
    return { type: "transcript", speaker: "agent", text: r.client_acknowledgement };
  }
  return { type: "transcript", speaker: "agent", text: r.client_acknowledgement };
}

const invokedAsScript =
  !!process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (process.env.DEMO_SERVER_AUTOSTART !== "0" && invokedAsScript) {
  loadDotEnv(ROOT);
  const srv = createDemoServer();
  void srv.ready.then((bound) => {
    console.log(`Meridian Line demo → http://localhost:${bound}`);
    console.log(`Policy gateway impl: ${process.env.POLICY_GATEWAY_IMPL ?? "local"}`);
    const vcfg = voiceLiveConfigFromEnv();
    console.log(
      `Voice: ${
        vcfg
          ? `${vcfg.apiKind ?? "voice-live"} — real Azure speech-to-speech armed (mic enabled after Connect)`
          : "text-only — set AZURE_VOICE_LIVE_* or AZURE_OPENAI_REALTIME_* for real voice"
      }`,
    );
  });
}

export { mapUtteranceToToolCalls } from "./intentMapper.js";
