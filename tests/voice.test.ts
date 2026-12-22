import { describe, expect, it } from "vitest";
import {
  buildAuthHeaders,
  buildSessionConfig,
  buildSessionUrl,
  VoiceLiveClient,
  voiceLiveConfigFromEnv,
  ESCALATION_TOOL,
  type ToolCallEvent,
  type VoiceLiveConfig,
  type VoiceState,
  type WebSocketLike,
} from "../src/voice/voiceLiveClient.js";

const cfg: VoiceLiveConfig = {
  endpoint: "wss://example.services.ai.azure.com",
  apiKey: "k",
  region: "eastus2",
  deployment: "example-byom-model",
  byomProfile: "byom-azure-openai-chat-completion",
};

class FakeWS implements WebSocketLike {
  /** Azure accepted our session.update — connect() resolves on this. */
  confirm() { this.message({ type: "session.updated", session: {} }); }
  sent: string[] = [];
  private handlers: Record<string, ((...a: never[]) => void)[]> = {};
  send(d: string) { this.sent.push(d); }
  close() { this.emit("close"); }
  on(ev: string, cb: (...a: never[]) => void) { (this.handlers[ev] ??= []).push(cb); }
  emit(ev: string, ...args: unknown[]) { for (const cb of this.handlers[ev] ?? []) cb(...(args as never[])); }
  open() { this.emit("open"); }
  message(obj: unknown) { this.emit("message", { toString: () => JSON.stringify(obj) }); }
}

describe("Voice Live session config [FR2, FR3]", () => {
  it("configures DragonHD voice + Semantic VAD + Foundry BYOM brain", () => {
    const session = buildSessionConfig(cfg);
    expect(session["type"]).toBe("session.update");
    const s = session["session"] as Record<string, Record<string, unknown>>;
    expect(String(s["voice"]?.["name"])).toMatch(/dragonhd/i);
    expect(s["turn_detection"]?.["type"]).toBe("azure_semantic_vad");
    // BYOM lives on the connect URL: profile=<mode>&model=<deployment>
    const url = buildSessionUrl(cfg);
    expect(url).toContain("profile=byom-azure-openai-chat-completion");
    expect(url).toContain("model=example-byom-model");
  });

  it("requests pcm16 in/out, audio+text modalities, tools and transcription", () => {
    const s = buildSessionConfig(cfg)["session"] as Record<string, unknown>;
    expect(s["input_audio_format"]).toBe("pcm16");
    expect(s["output_audio_format"]).toBe("pcm16");
    expect(s["modalities"]).toEqual(["audio", "text"]);
    expect((s["input_audio_transcription"] as Record<string, unknown>)["model"]).toBe("azure-speech");
    const tools = s["tools"] as { name: string }[];
    // The full governed surface — travelInsurance + flightBooking included.
    expect(tools.map((t) => t.name)).toEqual([
      "travelNotice",
      "fxQuoteExecute",
      "loungeBooking",
      "transferBooking",
      "exclusiveReservation",
      "travelInsurance",
      "context___AgenticRetrieve",
      "context___ExecuteSql",
      "context___SearchAgentContext",
      "context___TraverseAgentContext",
      "flightBooking",
      "cancelBooking",
      ESCALATION_TOOL,
    ]);
  });

  it("injects persona context into instructions (alias rule, metrics digest)", () => {
    const s = buildSessionConfig(cfg, {
      persona_id: "P-001",
      alias: "Aurora",
      requires_alias: true,
      metrics_summary: "Cota_MoneyCantBuy_Disponivel=2 experiences",
    })["session"] as Record<string, unknown>;
    const ins = String(s["instructions"]);
    expect(ins).toContain('address the client as "Aurora"');
    expect(ins).toContain("never use or request the client's civil name");
    expect(ins).toContain("Cota_MoneyCantBuy_Disponivel=2 experiences");
  });

  it("pt-BR client: the stored language beats the env voice override [msg 49ab4252]", () => {
    // The env override is only the default for languages with no native voice
    // mapped — a pt-BR client gets native pt-BR speakers on both sessions.
    const envCfg: VoiceLiveConfig = {
      ...cfg,
      voice: "en-US-Ava:DragonHDLatestNeural",
      personaVoice: "en-US-Emma:DragonHDLatestNeural",
      preferLocales: ["en-US", "pt-BR"],
    };
    const persona = { persona_id: "P-101", alias: "Valete", language: "pt-BR" };
    const concierge = buildSessionConfig(envCfg, persona, "concierge")["session"] as Record<string, Record<string, unknown>>;
    expect(concierge["voice"]?.["name"]).toBe("pt-BR-Thalita:DragonHDLatestNeural");
    const agent = buildSessionConfig(envCfg, persona, "persona")["session"] as Record<string, Record<string, unknown>>;
    expect(agent["voice"]?.["name"]).toBe("pt-BR-Macerio:DragonHDLatestNeural");
    // prefer_locales orders the client's language first, env list after
    expect(agent["voice"]?.["prefer_locales"]).toEqual(["pt-BR", "en-US"]);
    // locale is ENFORCED — the speaker's accent locks for the whole call;
    // without it TTS autodetects per text chunk and drifts (live finding)
    expect(agent["voice"]?.["locale"]).toBe("pt-BR");
    expect(concierge["voice"]?.["locale"]).toBe("pt-BR");
  });

  it("unmapped language falls back to the env voice override", () => {
    const envCfg: VoiceLiveConfig = {
      ...cfg,
      voice: "en-US-Ava:DragonHDLatestNeural",
    };
    const s = buildSessionConfig(envCfg, { persona_id: "P-001", alias: "Aurora", language: "en-GB" }, "concierge")["session"] as Record<string, Record<string, unknown>>;
    expect(s["voice"]?.["name"]).toBe("en-US-Ava:DragonHDLatestNeural");
    expect(s["voice"]?.["prefer_locales"]).toEqual(["en-GB", "en-US", "pt-BR"]);
    expect(s["voice"]?.["locale"]).toBe("en-GB");
  });
});

describe("OpenAI realtime flavor (interim path)", () => {
  const oaiCfg: VoiceLiveConfig = {
    apiKind: "openai-realtime",
    endpoint: "wss://res.openai.azure.com",
    apiKey: "k2",
    deployment: "gpt-realtime",
  };

  it("uses the GA v1 session shape: type=realtime, nested audio, server_vad, whisper-1", () => {
    const s = buildSessionConfig(oaiCfg)["session"] as Record<string, unknown>;
    expect(s["type"]).toBe("realtime"); // required by the GA v1 API
    const audio = s["audio"] as {
      input: Record<string, Record<string, unknown>>;
      output: Record<string, unknown>;
    };
    expect(audio.input["format"]).toEqual({ type: "audio/pcm", rate: 24000 });
    expect(audio.input["turn_detection"]?.["type"]).toBe("server_vad");
    expect(audio.input["transcription"]?.["model"]).toBe("whisper-1");
    expect(audio.output["voice"]).toBe("alloy");
    expect(s["model"]).toBeUndefined(); // deployment lives in the URL
  });

  it("builds the GA v1 realtime URL with model query param", () => {
    const url = buildSessionUrl(oaiCfg);
    expect(url).toBe(
      "wss://res.openai.azure.com/openai/v1/realtime?model=gpt-realtime",
    );
  });

  it("rewrites a legacy preview endpoint URL to the GA v1 API", () => {
    // Azure answers realtime_beta_access_required on /openai/realtime —
    // the preview path + api-version/deployment params are rewritten.
    const url = buildSessionUrl({
      ...oaiCfg,
      endpoint: "wss://res.openai.azure.com/openai/realtime?api-version=2024-10-01-preview&deployment=gpt-realtime",
    });
    expect(url).toBe(
      "wss://res.openai.azure.com/openai/v1/realtime?model=gpt-realtime",
    );
  });

  it("keeps a GA v1 URL's existing model when no deployment is configured", () => {
    const url = buildSessionUrl({
      apiKind: "openai-realtime",
      endpoint: "wss://res.openai.azure.com/openai/v1/realtime?model=gpt-realtime-mini",
      apiKey: "k",
    });
    expect(url).toBe(
      "wss://res.openai.azure.com/openai/v1/realtime?model=gpt-realtime-mini",
    );
  });
});

describe("URL + auth", () => {
  it("voice-live: bare host gets /voice-live/realtime + api-version", () => {
    const { byomProfile: _b, deployment: _d, ...plain } = cfg;
    expect(buildSessionUrl(plain)).toBe(
      "wss://example.services.ai.azure.com/voice-live/realtime?api-version=2025-10-01",
    );
  });

  it("auth: api-key header by default; Entra bearer token wins when set", () => {
    expect(buildAuthHeaders(cfg)).toEqual({ "api-key": "k" });
    expect(buildAuthHeaders({ ...cfg, token: "entra-tok" })).toEqual({
      Authorization: "Bearer entra-tok",
    });
  });

  it("passes auth headers to the ws factory", async () => {
    const fake = new FakeWS();
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const client = new VoiceLiveClient(
      {
        ...cfg,
        token: "entra-tok",
        wsFactory: (url, opts) => {
          capturedUrl = url;
          capturedHeaders = opts.headers;
          return fake;
        },
      },
      {},
    );
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    fake.confirm();
    await pending;
    expect(capturedUrl).toContain("/voice-live/realtime");
    expect(capturedHeaders).toEqual({ Authorization: "Bearer entra-tok" });
  });
});

describe("voiceLiveConfigFromEnv", () => {
  it("returns null when no Azure endpoint is configured (text mode)", () => {
    expect(voiceLiveConfigFromEnv({})).toBeNull();
    expect(
      voiceLiveConfigFromEnv({ AZURE_OPENAI_REALTIME_ENDPOINT: "wss://x" }),
    ).toBeNull(); // endpoint without api key is not enough
  });

  it("prefers Voice Live when its endpoint is set", () => {
    const c = voiceLiveConfigFromEnv({
      AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.example",
      AZURE_VOICE_LIVE_API_KEY: "k",
      AZURE_FOUNDRY_ENDPOINT: "https://f",
      AZURE_OPENAI_REALTIME_ENDPOINT: "wss://oai.example",
      AZURE_OPENAI_API_KEY: "k2",
    });
    expect(c?.apiKind).toBe("voice-live");
    expect(c?.endpoint).toBe("wss://vl.example");
  });

  it("falls back to Azure OpenAI realtime when only that env exists", () => {
    const c = voiceLiveConfigFromEnv({
      AZURE_OPENAI_REALTIME_ENDPOINT: "wss://oai.example",
      AZURE_OPENAI_API_KEY: "k2",
      AZURE_OPENAI_REALTIME_DEPLOYMENT: "gpt-realtime",
    });
    expect(c?.apiKind).toBe("openai-realtime");
    expect(c?.deployment).toBe("gpt-realtime");
  });

  it("endpoint+key alone is not enough — needs model/voice config, else falls back", () => {
    // Voice Live endpoint+key but no model/voice/Foundry → realtime fallback.
    const c = voiceLiveConfigFromEnv({
      AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.example",
      AZURE_VOICE_LIVE_API_KEY: "k",
      AZURE_OPENAI_REALTIME_ENDPOINT: "wss://oai.example",
      AZURE_OPENAI_API_KEY: "k2",
      AZURE_OPENAI_REALTIME_DEPLOYMENT: "gpt-realtime",
    });
    // The realtime deployment doubles as the voice-live model → voice-live wins.
    expect(c?.apiKind).toBe("voice-live");
    expect(c?.deployment).toBe("gpt-realtime");

    // Truly nothing else → openai-realtime wins.
    const c2 = voiceLiveConfigFromEnv({
      AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.example",
      AZURE_VOICE_LIVE_API_KEY: "k",
      AZURE_OPENAI_REALTIME_ENDPOINT: "wss://oai.example",
      AZURE_OPENAI_API_KEY: "k2",
    });
    expect(c2?.apiKind).toBe("openai-realtime");
  });

  it("returns null when voice-live endpoint has no key and no realtime fallback", () => {
    expect(
      voiceLiveConfigFromEnv({ AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.example" }),
    ).toBeNull();
    expect(
      voiceLiveConfigFromEnv({
        AZURE_VOICE_LIVE_ENDPOINT: "wss://vl.example",
        AZURE_VOICE_LIVE_API_KEY: "k",
      }),
    ).toBeNull(); // endpoint+key but no model/voice config at all
  });

  it("voice-live: carries the deployment so the URL emits &model=", () => {
    const c = voiceLiveConfigFromEnv({
      AZURE_VOICE_LIVE_ENDPOINT: "https://res.cognitiveservices.azure.com/",
      AZURE_VOICE_LIVE_API_KEY: "k",
      AZURE_VOICE_LIVE_VOICE: "DragonHDLatestNeural",
      AZURE_OPENAI_REALTIME_DEPLOYMENT: "gpt-realtime-mini",
    });
    expect(c?.apiKind).toBe("voice-live");
    const url = buildSessionUrl(c!);
    expect(url).toBe(
      "wss://res.cognitiveservices.azure.com/voice-live/realtime?api-version=2025-10-01&model=gpt-realtime-mini",
    );
  });
});

describe("VoiceLiveClient — event mapping [FR2, FR3]", () => {
  it("surfaces function-call events to the handler and can return tool results", async () => {
    const fake = new FakeWS();
    const toolCalls: ToolCallEvent[] = [];
    const transcripts: string[] = [];
    const client = new VoiceLiveClient(
      { ...cfg, wsFactory: () => fake },
      {
        onToolCall: (e) => { toolCalls.push(e); },
        onTranscript: (speaker, text) => { transcripts.push(`${speaker}:${text}`); },
      },
    );
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    fake.confirm();
    await pending;

    // Session config sent on open
    expect(fake.sent.some((m) => m.includes("session.update"))).toBe(true);

    // Brain emits a tool call → surfaced (2024-10-01-preview spelling)
    fake.message({
      type: "response.function_call_arguments.done",
      name: "loungeBooking",
      call_id: "call-1",
      arguments: JSON.stringify({ partner: "SkyLounge" }),
    });
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.name).toBe("loungeBooking");

    // GA / Voice Live spelling via response.output_item.done
    fake.message({
      type: "response.output_item.done",
      item: {
        type: "function_call",
        name: "fxQuoteExecute",
        call_id: "call-2",
        arguments: JSON.stringify({ amount_usd: 5000, currency_pair: "USD/EUR" }),
      },
    });
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[1]!.name).toBe("fxQuoteExecute");
    expect(toolCalls[1]!.call_id).toBe("call-2");

    // Non-function output items are ignored
    fake.message({ type: "response.output_item.done", item: { type: "message" } });
    expect(toolCalls).toHaveLength(2);

    // Azure emits BOTH event spellings per call — a duplicate call_id must not
    // re-run a governed op (dedup by call_id). [FR6]
    fake.message({
      type: "response.function_call_arguments.done",
      name: "fxQuoteExecute",
      call_id: "call-2",
      arguments: JSON.stringify({ amount_usd: 5000, currency_pair: "USD/EUR" }),
    });
    expect(toolCalls).toHaveLength(2);

    // Orchestrator answer goes back into the conversation
    client.sendToolResult("call-1", { status: "executed" });
    expect(fake.sent.some((m) => m.includes("function_call_output"))).toBe(true);
    expect(fake.sent.some((m) => m.includes('"response.create"'))).toBe(true);

    // Client transcript surfaces
    fake.message({ type: "conversation.item.input_audio_transcription.completed", transcript: "book the lounge" });
    expect(transcripts).toContain("client:book the lounge");

    // Agent transcript — both spellings
    fake.message({ type: "response.audio_transcript.done", transcript: "done" });
    fake.message({ type: "response.output_audio_transcript.done", transcript: "done2" });
    expect(transcripts).toEqual(
      expect.arrayContaining(["agent:done", "agent:done2"]),
    );
  });

  it("maps audio deltas (both spellings) and voice states", async () => {
    const fake = new FakeWS();
    const deltas: string[] = [];
    const states: VoiceState[] = [];
    const client = new VoiceLiveClient(
      { ...cfg, wsFactory: () => fake },
      {
        onAudioDelta: (d) => deltas.push(d),
        onVoiceState: (s) => states.push(s),
      },
    );
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    fake.confirm();
    await pending;

    fake.message({ type: "input_audio_buffer.speech_started" });
    fake.message({ type: "input_audio_buffer.speech_stopped" });
    fake.message({ type: "response.audio.delta", delta: "QUJD", response_id: "r1" });
    fake.message({ type: "response.output_audio.delta", delta: "REVG", response_id: "r1" });
    fake.message({ type: "response.done" });
    expect(deltas).toEqual(["QUJD", "REVG"]);
    expect(states).toEqual([
      "user_speaking",
      "processing",
      "agent_speaking", // once per response_id
      "settled",
    ]);
  });

  it("streams mic chunks, commits, and cancels on barge-in", async () => {
    const fake = new FakeWS();
    const client = new VoiceLiveClient({ ...cfg, wsFactory: () => fake }, {});
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    fake.confirm();
    await pending;
    client.sendAudioChunk("QUJD");
    client.commitAudio();
    client.cancelResponse();
    const types = fake.sent.map((m) => (JSON.parse(m) as { type: string }).type);
    expect(types).toEqual([
      "session.update",
      "input_audio_buffer.append",
      "input_audio_buffer.commit",
      "response.cancel",
    ]);
    const append = fake.sent.map((m) => JSON.parse(m) as Record<string, unknown>).find(
      (m) => m["type"] === "input_audio_buffer.append",
    );
    expect(append?.["audio"]).toBe("QUJD");
  });

  it("surfaces error events and rejects connect when the socket dies pre-open", async () => {
    const fake = new FakeWS();
    const errors: string[] = [];
    const client = new VoiceLiveClient(
      { ...cfg, wsFactory: () => fake },
      { onError: (e) => errors.push(e.message) },
    );
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    fake.confirm();
    await pending;
    fake.message({ type: "error", error: { message: "boom" } });
    expect(errors).toContain("boom");

    const fake2 = new FakeWS();
    const client2 = new VoiceLiveClient({ ...cfg, wsFactory: () => fake2 }, {});
    await expect(
      (async () => {
        const p = client2.connect({ persona_id: "P-001", alias: "Aurora" });
        fake2.emit("error", new Error("handshake failed"));
        await p;
      })(),
    ).rejects.toThrow("handshake failed");
  });

  it("resolves connect on session.updated, rejects on a session-level error", async () => {
    const fake = new FakeWS();
    const client = new VoiceLiveClient({ ...cfg, wsFactory: () => fake }, {});
    const pending = client.connect({ persona_id: "P-001", alias: "Aurora" });
    fake.open();
    let resolved = false;
    void pending.then(() => {
      resolved = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolved).toBe(false); // socket open alone is not a live session
    fake.confirm();
    await pending;
    expect(resolved).toBe(true);

    const fake2 = new FakeWS();
    const client2 = new VoiceLiveClient({ ...cfg, wsFactory: () => fake2 }, {});
    const p2 = client2.connect({ persona_id: "P-001", alias: "Aurora" });
    fake2.open();
    fake2.message({ type: "error", error: { message: "bad session config" } });
    await expect(p2).rejects.toThrow("bad session config");
  });
});
