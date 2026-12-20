import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { mapUtteranceToToolCalls } from "../src/orchestrator/intentMapper.js";
import {
  createDemoServer,
  type DemoServerHandle,
  type VoiceSession,
} from "../src/orchestrator/demoServer.js";
import type {
  PersonaContext,
  VoiceLiveConfig,
  VoiceLiveEventHandler,
} from "../src/voice/voiceLiveClient.js";
import { tmpAuditDir } from "./helpers.js";

describe("mapUtteranceToToolCalls — amount suffix parsing [R-02]", () => {
  it('"exchange 5 mil to eur" parses as 5,000', () => {
    const calls = mapUtteranceToToolCalls("exchange 5 mil to eur", "P-001");
    const fx = calls.find((c) => c.tool === "fxQuoteExecute");
    expect(fx?.args.amount_usd).toBe(5_000);
  });

  it('"exchange 5 million to eur" parses as 5,000,000 — not truncated to 5 mil', () => {
    const calls = mapUtteranceToToolCalls("exchange 5 million to eur", "P-001");
    const fx = calls.find((c) => c.tool === "fxQuoteExecute");
    expect(fx?.args.amount_usd).toBe(5_000_000);
  });

  it("plain amounts and k/thousand suffixes still parse", () => {
    expect(
      mapUtteranceToToolCalls("exchange 400000 USD to EUR", "P-001").find(
        (c) => c.tool === "fxQuoteExecute",
      )?.args.amount_usd,
    ).toBe(400_000);
    expect(
      mapUtteranceToToolCalls("exchange 250k to EUR", "P-001").find(
        (c) => c.tool === "fxQuoteExecute",
      )?.args.amount_usd,
    ).toBe(250_000);
    expect(
      mapUtteranceToToolCalls("exchange 2 thousand to EUR", "P-001").find(
        (c) => c.tool === "fxQuoteExecute",
      )?.args.amount_usd,
    ).toBe(2_000);
  });
});

// ── Demo server + voice bridge ────────────────────────────────────────────

class FakeVoiceSession implements VoiceSession {
  calls: string[] = [];
  toolResults: { call_id: string; output: unknown }[] = [];
  persona?: PersonaContext;
  constructor(
    public cfg: VoiceLiveConfig,
    public handlers: VoiceLiveEventHandler,
  ) {}
  async connect(ctx: PersonaContext) {
    this.persona = ctx;
    this.calls.push("connect");
  }
  sendAudioChunk(d: string) {
    this.calls.push(`audio:${d}`);
  }
  commitAudio() {
    this.calls.push("commit");
  }
  cancelResponse() {
    this.calls.push("cancel");
  }
  sendToolResult(id: string, out: unknown) {
    this.calls.push(`toolresult:${id}`);
    this.toolResults.push({ call_id: id, output: out });
  }
  sayFiller() {
    this.calls.push("filler");
  }
  greet(name: string) {
    this.calls.push(`greet:${name}`);
  }
  close() {
    this.calls.push("close");
  }
}

type Msg = Record<string, unknown>;

async function waitForMsg(
  msgs: Msg[],
  pred: (m: Msg) => boolean,
  timeoutMs = 8000,
): Promise<Msg> {
  const t0 = Date.now();
  for (;;) {
    const m = msgs.find(pred);
    if (m) return m;
    if (Date.now() - t0 > timeoutMs) throw new Error("timed out waiting for WS message");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function waitForCond(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    if (cond()) return;
    if (Date.now() - t0 > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function openSession(server: DemoServerHandle, port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
  const msgs: Msg[] = [];
  ws.on("message", (d) => msgs.push(JSON.parse(d.toString()) as Msg));
  await new Promise<void>((res, rej) => {
    ws.on("open", res);
    ws.on("error", rej);
  });
  ws.send(JSON.stringify({ type: "connect", persona_id: "P-001" }));
  const connected = await waitForMsg(msgs, (m) => m["type"] === "connected");
  return { ws, msgs, connected };
}

describe("demoServer — voice bridge", () => {
  it("voice_available=false when no Azure env is configured (text mode)", async () => {
    const sessions: FakeVoiceSession[] = [];
    const server = createDemoServer({
      port: 0,
      auditDir: tmpAuditDir(),
      env: {},
      voiceClientFactory: (cfg, h) => {
        const s = new FakeVoiceSession(cfg, h);
        sessions.push(s);
        return s;
      },
    });
    try {
      const port = await server.ready;
      const { ws, connected } = await openSession(server, port);
      expect(connected["voice_available"]).toBe(false);
      expect(connected["voice_mode"]).toBeNull();
      expect(sessions).toHaveLength(0); // no voice attach attempted
      ws.close();
    } finally {
      await server.close();
    }
  });

  it("voice_available=true when env present and the session opens; audio_chunk order preserved", async () => {
    const sessions: FakeVoiceSession[] = [];
    const server = createDemoServer({
      port: 0,
      auditDir: tmpAuditDir(),
      env: {
        AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.invalid",
        AZURE_VOICE_LIVE_API_KEY: "k",
        AZURE_VOICE_LIVE_REGION: "eastus2",
        AZURE_VOICE_LIVE_VOICE: "en-us-dragonhd:latest",
      },
      voiceClientFactory: (cfg, h) => {
        const s = new FakeVoiceSession(cfg, h);
        sessions.push(s);
        return s;
      },
    });
    try {
      const port = await server.ready;
      const { ws, msgs, connected } = await openSession(server, port);
      expect(connected["voice_available"]).toBe(true);
      expect(connected["voice_mode"]).toBe("voice-live");
      expect(sessions).toHaveLength(1);
      // Persona bound at session open — alias rule context
      expect(sessions[0]!.persona?.persona_id).toBe("P-001");
      expect(sessions[0]!.persona?.alias).toBe("Aurora");

      ws.send(JSON.stringify({ type: "audio_chunk", data: "QUJD" }));
      ws.send(JSON.stringify({ type: "audio_chunk", data: "REVG" }));
      ws.send(JSON.stringify({ type: "audio_chunk", data: "R0hJ" }));
      ws.send(JSON.stringify({ type: "audio_commit" }));
      await waitForCond(() => sessions[0]!.calls.includes("commit"));
      const audioCalls = sessions[0]!.calls.filter((c) => c.startsWith("audio:"));
      expect(audioCalls).toEqual(["audio:QUJD", "audio:REVG", "audio:R0hJ"]);

      // Agent audio + voice states forward to the browser
      sessions[0]!.handlers.onAudioDelta?.("QUJD");
      sessions[0]!.handlers.onVoiceState?.("agent_speaking");
      await waitForMsg(msgs, (m) => m["type"] === "audio_delta" && m["data"] === "QUJD");
      await waitForMsg(msgs, (m) => m["type"] === "voice_state" && m["state"] === "agent_speaking");

      // Barge-in → response.cancel upstream + playback_clear to the browser
      ws.send(JSON.stringify({ type: "interrupt" }));
      await waitForCond(() => sessions[0]!.calls.includes("cancel"));
      await waitForMsg(msgs, (m) => m["type"] === "playback_clear");

      ws.close();
    } finally {
      await server.close();
    }
  });

  it("the concierge only speaks after the client's mic is live", async () => {
    const sessions: FakeVoiceSession[] = [];
    const server = createDemoServer({
      port: 0,
      auditDir: tmpAuditDir(),
      env: {
        AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.invalid",
        AZURE_VOICE_LIVE_API_KEY: "k",
        AZURE_VOICE_LIVE_VOICE: "en-us-dragonhd:latest",
      },
      voiceClientFactory: (cfg, h) => {
        const s = new FakeVoiceSession(cfg, h);
        sessions.push(s);
        return s;
      },
    });
    try {
      const port = await server.ready;
      const { ws } = await openSession(server, port);
      // Connected and session armed — but no spoken greeting yet: the mic
      // has not been activated.
      expect(sessions).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 150));
      expect(sessions[0]!.calls.some((c) => c.startsWith("greet"))).toBe(false);

      // Mic goes live → the deferred greeting is released.
      ws.send(JSON.stringify({ type: "mic_active" }));
      await waitForCond(() =>
        sessions[0]!.calls.some((c) => c.startsWith("greet")),
      );

      // The gate fires once — a second mic_active doesn't repeat the greeting.
      ws.send(JSON.stringify({ type: "mic_active" }));
      await new Promise((r) => setTimeout(r, 100));
      expect(sessions[0]!.calls.filter((c) => c.startsWith("greet"))).toHaveLength(1);
      ws.close();
    } finally {
      await server.close();
    }
  });

  it("voice tool call runs the governed pipeline and returns the result to the brain", async () => {
    const sessions: FakeVoiceSession[] = [];
    const server = createDemoServer({
      port: 0,
      auditDir: tmpAuditDir(),
      env: {
        AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.invalid",
        AZURE_VOICE_LIVE_API_KEY: "k",
        AZURE_VOICE_LIVE_VOICE: "en-us-dragonhd:latest",
      },
      voiceClientFactory: (cfg, h) => {
        const s = new FakeVoiceSession(cfg, h);
        sessions.push(s);
        return s;
      },
      contextMcpFactory: () => ({
        callTool: async (name: string, args: Record<string, unknown>) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                stub: name,
                query: args["query"] ?? null,
                items: [{ nodeId: "FlightBooking", score: 1.0 }],
              }),
            },
          ],
        }),
      }),
    });
    try {
      const port = await server.ready;
      const { ws, msgs } = await openSession(server, port);
      const session = sessions[0]!;

      // Azure emits a function call → governed pipeline → tool result
      void session.handlers.onToolCall?.({
        name: "loungeBooking",
        call_id: "call-v1",
        arguments: JSON.stringify({ partner: "SkyLounge Geneva" }),
      });
      await waitForCond(() => session.calls.includes("toolresult:call-v1"));
      const out = session.toolResults.find((r) => r.call_id === "call-v1")!
        .output as Record<string, unknown>;
      expect(out["status"]).toBe("executed");
      expect(String(out["summary"])).toContain("Aurora"); // alias injected server-side
      // Filler shim fired before the result returned
      expect(session.calls.indexOf("filler")).toBeLessThan(
        session.calls.indexOf("toolresult:call-v1"),
      );
      // Audit + transcript surfaced to the panel
      await waitForMsg(
        msgs,
        (m) =>
          m["type"] === "audit" &&
          (m["entries"] as { event_type: string }[]).some(
            (e) => e.event_type === "op_outcome",
          ),
      );

      // context___SearchAgentContext → forwarded verbatim to the AWS Context
      // MCP gateway (stubbed here), result returned untouched to the brain
      void session.handlers.onToolCall?.({
        name: "context___SearchAgentContext",
        call_id: "call-q1",
        arguments: JSON.stringify({ query: "flight options" }),
      });
      await waitForCond(() => session.calls.includes("toolresult:call-q1"));
      const qout = session.toolResults.find((r) => r.call_id === "call-q1")!
        .output as Record<string, unknown>;
      const content = qout["content"] as { type: string; text: string }[];
      expect(content[0]?.type).toBe("text");
      const parsed = JSON.parse(content[0]!.text) as Record<string, unknown>;
      expect(parsed["stub"]).toBe("context___SearchAgentContext");
      expect(parsed["query"]).toBe("flight options");

      // Hallucinated tool → fail-closed error payload, never executed
      void session.handlers.onToolCall?.({
        name: "wireTransferAllFunds",
        call_id: "call-bad",
        arguments: "{}",
      });
      await waitForCond(() => session.calls.includes("toolresult:call-bad"));
      const bad = session.toolResults.find((r) => r.call_id === "call-bad")!
        .output as Record<string, unknown>;
      expect(bad["status"]).toBe("error");
      expect(bad["error"]).toBe("unknown_tool");

      ws.close();
    } finally {
      await server.close();
    }
  });
});
