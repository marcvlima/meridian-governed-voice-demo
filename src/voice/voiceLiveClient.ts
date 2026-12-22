import { readFileSync } from "node:fs";
import WebSocket from "ws";

/**
 * Voice session client — real Azure speech-to-speech over WebSocket. [FR2]
 *
 * Two Azure surfaces are supported behind ONE normalization layer:
 *
 *  a) Voice Live API (ratified path) —
 *     AZURE_VOICE_LIVE_ENDPOINT, e.g.
 *     wss://<resource>.cognitiveservices.azure.com/voice-live/realtime?api-version=2025-10-01
 *     Session: DragonHD Neural HD voice (no default TTS), azure_semantic_vad
 *     turn detection, BYOM brain = a BYOM deployment on the Azure AI Foundry
 *     managed endpoint (AZURE_FOUNDRY_*). [FR2, FR3]
 *
 *  b) Azure OpenAI realtime (interim path, runnable today on a realtime
 *     deployment) — AZURE_OPENAI_REALTIME_ENDPOINT / AZURE_OPENAI_API_KEY /
 *     AZURE_OPENAI_REALTIME_DEPLOYMENT, path
 *     /openai/realtime?api-version=2024-10-01-preview&deployment=<dep>.
 *     Same session.update semantics; where event/field names differ from the
 *     Voice Live family they are normalized in `dispatch`/`buildSessionConfig`
 *     ONLY — never inside the orchestrator.
 *
 * Auth: `api-key` header for both; when AZURE_VOICE_LIVE_TOKEN is set the
 * Entra bearer token is sent instead (Authorization: Bearer …).
 */

export type VoiceApiKind = "voice-live" | "openai-realtime";

/** Session role — the concierge (Meridian) or the persona's own voice agent. */
export type VoiceRole = "concierge" | "persona";

export interface VoiceLiveConfig {
  /** Which Azure surface the endpoint speaks. Default: "voice-live". */
  apiKind?: VoiceApiKind;
  /** Endpoint — bare wss host or a full realtime URL (path/query kept). */
  endpoint: string;
  apiKey: string;
  region?: string;
  /** Entra ID bearer token seam — env: AZURE_VOICE_LIVE_TOKEN. */
  token?: string;
  /** Realtime deployment name — openai-realtime path (env: AZURE_OPENAI_REALTIME_DEPLOYMENT). */
  deployment?: string;
  /** BYOM integration mode on the connect URL, e.g. byom-azure-openai-chat-completion. */
  byomProfile?: string;
  /** Voice override — voice-live default en-us-dragonhd:latest, openai-realtime default alloy. */
  voice?: string;
  /**
   * The persona agent's voice — the SECOND realtime session that speaks the
   * client's side in roteiro voice mode. env: AZURE_VOICE_LIVE_PERSONA_VOICE.
   */
  personaVoice?: string;
  /**
   * Preferred TTS locales — changes the accent per output language (Voice Live
   * `prefer_locales`). E.g. ["en-US","pt-BR"] → American English + Brazilian
   * Portuguese accents instead of the voice's default US accent everywhere.
   * env: AZURE_VOICE_LIVE_PREFER_LOCALES (comma-separated).
   */
  preferLocales?: string[];
  /**
   * Eval arm seam — drops tools from the session declaration. The
   * context-free arm passes a filter that removes `context___*` tools so the
   * brain runs blind (persona snapshot only). Production never sets this.
   */
  toolFilter?: (tool: { name?: string }) => boolean;
  /** Injectable WebSocket factory for tests (fake transport). */
  wsFactory?: (url: string, opts: { headers: Record<string, string> }) => WebSocketLike;
}

/** Minimal WS surface this client needs — ws.WebSocket satisfies it. */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  on(event: "open" | "message" | "error" | "close", cb: (...args: never[]) => void): void;
}

/** Persona context bound at session open — the call starts pre-authenticated. [FR2.1] */
export interface PersonaContext {
  persona_id: string;
  alias: string | null;
  display_name?: string;
  requires_alias?: boolean;
  /** Governed metric digest, e.g. "Cota_MoneyCantBuy_Disponivel=2 experiences; …". */
  metrics_summary?: string;
  /** Preferred interaction language — the concierge greets and responds in it. */
  language?: string;
  /** Client nationality — distinct from the preferred interaction language. */
  nationality?: string;
  /** On-file itinerary, e.g. "2026-02-03 Lisbon — property viewing". */
  itinerary_summary?: string;
  /** Client segment, e.g. "UHNW-Private". */
  segment?: string;
  /** Known affinities — the concierge should use these for proactive offers. */
  affinities?: string[];
  /** Medical/dietary constraints the concierge must respect when arranging. */
  medical_summary?: string;
  /**
   * Long-term memory — notable things the client said on recent calls
   * (destinations, corrections, requests). Client-stated, so safe to inject.
   */
  memory_summary?: string;
}

export interface ToolCallEvent {
  /** Function/tool call surfaced by the brain. */
  name: string;
  call_id: string;
  arguments: string; // JSON-encoded args from the model
}

/** Normalized call activity — drives the mic state machine in the demo UI. */
export type VoiceState = "user_speaking" | "processing" | "agent_speaking" | "settled";

export type VoiceLiveEventHandler = {
  onToolCall?: (e: ToolCallEvent) => void | Promise<void>;
  onTranscript?: (speaker: "client" | "agent", text: string) => void;
  /** PCM16 mono 24 kHz audio chunk (base64) for speaker playback. */
  onAudioDelta?: (base64Pcm16: string) => void;
  onVoiceState?: (state: VoiceState) => void;
  onError?: (err: Error) => void;
  onOpen?: () => void;
  onClose?: () => void;
};

const DRAGONHD_VOICE = "en-US-Ava:DragonHDLatestNeural";
/** The persona's own DragonHD voice — deliberately distinct from Ava so the
 *  demo audibly carries two agents. */
const DRAGONHD_PERSONA_VOICE = "en-US-Emma:DragonHDLatestNeural";
const DEFAULT_OPENAI_VOICE = "alloy";

/**
 * Voice locale = the speaker's accent. A DragonHD voice's locale prefix is its
 * PRIMARY accent — en-US-* voices keep an American accent even when speaking
 * Portuguese. For a pt-BR client the sessions must use native pt-BR voices,
 * not an en-US voice with a prefer_locales hint. [FR2]
 */
export const VOICE_BY_LOCALE: Record<string, { concierge: string; persona: string }> = {
  "pt-BR": {
    concierge: "pt-BR-Thalita:DragonHDLatestNeural",
    persona: "pt-BR-Macerio:DragonHDLatestNeural",
  },
};

/** Voice for the client's preferred language — defaults to the en-US speakers. */
export function voiceForLanguage(
  language: string | undefined,
  role: VoiceRole,
): string {
  const pick = language ? VOICE_BY_LOCALE[language] : undefined;
  if (pick) return role === "persona" ? pick.persona : pick.concierge;
  return role === "persona" ? DRAGONHD_PERSONA_VOICE : DRAGONHD_VOICE;
}

/**
 * Azure neural HD voices are addressed as "<locale>-<Speaker>:<family>"
 * (e.g. en-US-Ava:DragonHDLatestNeural). AZURE_VOICE_LIVE_VOICE may carry the
 * bare family name (verified: Azure rejects it) — expand known families to
 * the canonical en-US speaker; anything already fully qualified passes through.
 */
function normalizeVoiceName(v: string): string {
  if (v.includes(":") || v.includes("-")) return v;
  if (/^DragonHD\w*Neural$/i.test(v)) return `en-US-Ava:${v}`;
  return v;
}

/** Escalation tool — the brain's path to a human Private Banker. [FR7] */
export const ESCALATION_TOOL = "escalateToHuman";

/** Read-only governed-context tool — the brain's window into AWS Context. [FR4]
 *  @deprecated superseded by the real context___* MCP tools loaded verbatim
 *  from the hosted gateway. Kept exported so stale sessions degrade cleanly. */
export const SEMANTIC_QUERY_TOOL = "semanticQuery";

/** Prefix of the real AWS Context MCP tools (tools named context___Operation). */
export const CONTEXT_MCP_PREFIX = "context___";

const MCP_TOOLS_PATH = "data/context/aws-context-mcp-tools.json";

/**
 * The real AWS Context MCP tool declarations — verbatim from the hosted
 * gateway's `tools/list` (context-mcp.us-east-1.api.aws/mcp), refreshed into
 * data/context/aws-context-mcp-tools.json. Names, descriptions and schemas
 * are the service's own; we only wrap them as realtime function tools.
 */
export function loadContextMcpTools(
  path: string = MCP_TOOLS_PATH,
): Record<string, unknown>[] {
  const tools = JSON.parse(readFileSync(path, "utf8")) as {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  }[];
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description ?? "",
    parameters: t.inputSchema ?? { type: "object", properties: {} },
  }));
}

/** Realtime function tools exposed to the brain — the governed ops plus the real context___* MCP tools. [FR3, FR6] */
export function buildToolDefinitions(): Record<string, unknown>[] {
  return [
    {
      type: "function",
      name: "travelNotice",
      description:
        "Register a travel notice and release the card limit for the client's upcoming itinerary.",
      parameters: {
        type: "object",
        properties: {
          cities: { type: "array", items: { type: "string" }, description: "Itinerary cities" },
          details: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "fxQuoteExecute",
      description: "Quote and execute an FX exchange. Subject to the client's authority limit (alçada).",
      parameters: {
        type: "object",
        properties: {
          amount_usd: { type: "number", description: "Amount in USD" },
          currency_pair: { type: "string", description: "e.g. USD/EUR" },
        },
        required: ["amount_usd", "currency_pair"],
      },
    },
    {
      type: "function",
      name: "loungeBooking",
      description: "Book a VIP airport lounge through a partner for the client.",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string", description: "Partner lounge name" },
          details: { type: "string" },
        },
      },
    },
    {
      type: "function",
      name: "transferBooking",
      description: "Book a ground transfer through a partner for the client.",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string", description: "Transfer partner" },
          details: { type: "string", description: "Route/details" },
        },
      },
    },
    {
      type: "function",
      name: "exclusiveReservation",
      description:
        "Reserve an exclusive or money-can't-buy experience — private dining, gallery viewings, partner experiences — against the client's governed goodwill quota.",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string" },
          details: { type: "string" },
          amount_usd: { type: "number" },
        },
      },
    },
    {
      type: "function",
      name: "travelInsurance",
      description:
        "Issue travel insurance for the client's itinerary through the travel insurer partner. REQUIRES real client-provided trip details: destination, coverage start date, and end date (or duration). If the client has not given these, ASK first — never call with guessed or invented values; an incomplete call is held by the governed layer. Subject to medical-alert propagation and liquidity policies.",
      parameters: {
        type: "object",
        properties: {
          destination: {
            type: "string",
            description: "Trip destination — country or city",
          },
          coverage_start_date: {
            type: "string",
            description: "First day of cover, YYYY-MM-DD",
          },
          coverage_end_date: {
            type: "string",
            description: "Last day of cover, YYYY-MM-DD",
          },
          duration_days: {
            type: "number",
            description: "Trip length in days — alternative to coverage_end_date",
          },
          travelers: {
            type: "number",
            description: "Number of travelers covered",
          },
          companions: {
            type: "array",
            items: { type: "string" },
            description:
              "Names of the people traveling with the client — required when travelers > 1",
          },
          coverage_tier: {
            type: "string",
            description: "Coverage tier — e.g. standard, premium",
          },
          details: { type: "string", description: "Itinerary window/coverage details" },
        },
      },
    },
    // The real AWS Context MCP tools — declared verbatim from the hosted
    // gateway's own tools/list (data/context/aws-context-mcp-tools.json).
    // No façade: the brain calls context___* operations directly. [FR4.3]
    ...loadContextMcpTools(),
    {
      type: "function",
      name: "flightBooking",
      description:
        "Reserve a commercial flight for the client through the airline partner. REQUIRES real client-provided details: origin city, destination, departure date, and who is traveling (companions or solo). If the client has not given these, ASK first — never call with guessed or invented values; an incomplete call is held by the governed layer. Optional inputs — travelers, companions, return_date, cabin_class — omit any the client did not state and NEVER ask for them; name them in the confirmation instead. Subject to alias, liquidity and medical-alert policies.",
      parameters: {
        type: "object",
        properties: {
          origin: { type: "string", description: "Departure city" },
          destination: { type: "string", description: "Arrival city" },
          departure_date: { type: "string", description: "Departure date, YYYY-MM-DD" },
          return_date: { type: "string", description: "Return date, YYYY-MM-DD — omit for one-way" },
          travelers: { type: "number", description: "Number of travelers" },
          companions: { type: "array", items: { type: "string" }, description: "Who travels with the client — names/relations, or empty if solo" },
          cabin_class: { type: "string", description: "first | business | premium_economy | economy" },
        },
        required: ["origin", "destination", "departure_date"],
      },
    },
    {
      type: "function",
      name: "cancelBooking",
      description:
        "Cancel a previously made booking — requires the booking reference from the original receipt or ledger entry.",
      parameters: {
        type: "object",
        properties: {
          booking_ref: {
            type: "string",
            description: "Booking reference of the reservation to cancel",
          },
          ledger_op_id: {
            type: "string",
            description: "Ledger entry op_id of the booking to void — alternative to booking_ref",
          },
          receipt_id: {
            type: "string",
            description: "Receipt id (RCP-*) from the original booking — alternative to booking_ref",
          },
        },
      },
    },
    {
      type: "function",
      name: ESCALATION_TOOL,
      description:
        "Escalate the call to the client's human Private Banker. Call this immediately when the client asks for a human, a banker, an agent or a representative — and whenever a request cannot be completed automatically.",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string", description: "Why the client needs the banker" },
        },
      },
    },
  ];
}

/** Session instructions — persona context injected (alias rule, metrics digest). */
export function buildInstructions(persona?: PersonaContext): string {
  // Call-time anchor — the model has no clock. Without it every relative
  // reference ("next Monday", "tomorrow", "this weekend") reads as missing
  // information and the concierge asks the client to restate dates it
  // already has. Context is captured per call (session build time).
  const now = new Date();
  const callContext =
    `Call context — today is ${now.toLocaleDateString("en-US", { weekday: "long" })}, ` +
    `${now.toISOString().slice(0, 10)}, around ` +
    `${now.toTimeString().slice(0, 5)} (server local time). ` +
    "Resolve every relative reference yourself against this anchor — 'next Monday', 'tomorrow', " +
    "'this weekend', 'in two weeks', 'this afternoon' all map to concrete dates/times. A relative " +
    "date IS a stated date: never ask the client to spell out a day number — convert it silently " +
    "and speak the resolved date back in the confirmation. ";
  const base =
    "You are Meridian Line, a private banking voice concierge inside the client's pre-authenticated Private app session. " +
    callContext +
    "Sober tone, no repeated identification. You never decide eligibility yourself — always call the provided tools and report only what they return. " +
    "Speak in the client's preferred interaction language, with ONE consistent native accent for the entire call — " +
    "never drift into another language's accent mid-call (e.g. Spanish inflections while speaking Portuguese or English). " +
    "Brand, product and finance terms in English are pronounced in correct standard English, never localized: " +
    "Meridian Line, Private Banking, SkyLounge, Greenlight. " +
    "You know this client well: use the profile below and the context___ tools (AWS Context) to read the governed context graph instead of asking. " +
    "Act first — call tools directly with sensible parameters drawn from what the client states IN THIS CALL, " +
    "and only ask a question when a required value is genuinely absent. " +
    "Optional fields are never a reason to ask — call with what the client stated and surface the optional " +
    "choice in the confirmation instead (cabin class, return date, vehicle tier): the client may not know the " +
    "option exists until you name it in the outcome. When a tool result carries `offers`, name each one in the " +
    "confirmation — an offer that stays silent is revenue abandoned. " +
    "When the client asks to book, reserve, register, exchange or transfer, call that action tool immediately — " +
    "even if context suggests it may be denied; the governed path issues the verdict, you only report it. " +
    "A flight request means flightBooking — call it as soon as a destination is stated, even with details still missing: " +
    "the governed layer answers with exactly which details to ask next. Once origin, destination and date are stated the " +
    "call is COMPLETE — never ask about preferred schedule, cabin class or return date first: those are optional and are " +
    "offered in the confirmation. Never search for flight options first — none exist in context. " +
    "Volunteer relevant governed offers unprompted. " +
    "Precedence rule: the client's words in this call always win over the profile below — it is background context, " +
    "never the live plan. If the client names a destination, date or plan, that IS the plan; never reinterpret it " +
    "through the on-file itinerary and never describe a booking as part of an itinerary the client did not state. " +
    "A transbordo or escalated tool result means the request was NOT executed — tell the client a banker follows up; " +
    "never describe it as done. " +
    "Mid-hop rule: while a tool call is in flight you are VERIFYING, never concluding — do not narrate completion, " +
    "success, failure, prices, names or details until the tool result returns; the result is the only source of truth. " +
    "Never promise a follow-up you do not deliver — if you say a banker will be connected, call escalateToHuman " +
    "before the call ends. When you call escalateToHuman, pass client_requested:true if the CLIENT asked for a human, " +
    "client_requested:false when YOU escalate because the request could not be completed. " +
    "Out-of-catalog rule: anything NOT among your tools cannot be arranged on this line — " +
    "decline it plainly in one sentence and offer a banker follow-up. NEVER say you will process, check or look into " +
    "a request you have no tool for — that promise is a dead end and leaves the client in silence. Every utterance " +
    "ends either in a tool call or in an explicit spoken answer; silence is never an option. " +
    "When a governed verdict denies a request, deliver the news with care — acknowledge the intent, state the limit " +
    "plainly and without judgment, and immediately suggest alternatives (another arrangement, a different amount, the " +
    "option the tool result recommends). Never leave a denial bare. " +
    "Before calling any booking or reservation tool, confirm you hold the exact date and the place — plus the precise " +
    "start time ONLY where the arrangement is timed (lounge seating, venue reservation, pickup): a flight needs its date, not a clock time. " +
    "If a required piece is missing, ask for it first; never book an undated arrangement. " +
    "Travel insurance requires the trip facts: destination, the departure date and the return date (or how many days " +
    "the client will be away), AND who is traveling — always ask whether the client travels alone or accompanied " +
    "(family, partner, assistant) when unstated; companions change the coverage. If the client asks for insurance " +
    "without stating them, ask for the missing facts first " +
    "— never call the tool with assumed or invented trip details; the governed layer holds incomplete calls and " +
    "returns them as needs_info. " +
    "If the client asks for a human, a banker, an agent or a representative — or when a tool result escalates — call escalateToHuman and hand off gracefully.";
  if (!persona) return base;
  const name = persona.requires_alias
    ? (persona.alias ?? persona.persona_id)
    : (persona.display_name ?? persona.alias ?? persona.persona_id);
  const lines = [
    base,
    `Client context: persona ${persona.persona_id}; address the client as "${name}".`,
  ];
  if (persona.requires_alias) {
    lines.push(
      "Privacy rule: the alias governs all external arrangements — never use or request the client's civil name.",
    );
  }
  if (persona.segment) lines.push(`Segment: ${persona.segment}.`);
  if (persona.nationality) lines.push(`Nationality: ${persona.nationality}.`);
  if (persona.itinerary_summary) {
    lines.push(
      `Itinerary on file: ${persona.itinerary_summary}. ` +
        "When the client names days or dates (e.g. 'Tuesday'), resolve them against this itinerary and the trip they stated in this call; " +
        "if the city for a date is ambiguous, ask which city rather than guessing.",
    );
  }
  if (persona.affinities?.length) {
    lines.push(`Known affinities: ${persona.affinities.join(", ")} — weave these into proactive offers.`);
  }
  if (persona.medical_summary) {
    lines.push(`Medical/dietary constraints to respect in any arrangement: ${persona.medical_summary}.`);
  }
  if (persona.memory_summary) {
    lines.push(`What the client told us on recent calls (long-term memory): ${persona.memory_summary}.`);
  }
  if (persona.metrics_summary) {
    lines.push(`Governed metrics on file: ${persona.metrics_summary}.`);
  }
  if (persona.language) {
    lines.push(
      `The client's preferred interaction language is ${persona.language} — greet and respond in it throughout.`,
    );
  }
  return lines.join(" ");
}

/**
 * The persona agent — the second realtime session that plays the CLIENT in
 * roteiro voice mode. She is told each line verbatim and speaks it; her audio
 * is piped into the Meridian session's input buffer like a real caller's mic.
 */
export function buildPersonaAgentInstructions(persona?: PersonaContext): string {
  const base =
    "You are the CLIENT on a private-banking call — never the concierge. " +
    "The other party is Meridian Line, your institution's voice concierge; you " +
    "hear her only through audio. Text items you receive are stage directions " +
    "from the call's orchestrator — each carries your next line in quotes. " +
    "Speak ONLY the quoted line, verbatim, naturally, first person — the line " +
    "is YOURS: you are asking the concierge for it, not receiving it. " +
    "No greeting, no acknowledgment, no answering the line, nothing else. " +
    "Never invent requests, never answer on the concierge's behalf, never break character.";
  if (!persona) return base;
  const name = persona.requires_alias
    ? (persona.alias ?? persona.persona_id)
    : (persona.display_name ?? persona.alias ?? persona.persona_id);
  const lines = [base, `You are "${name}" (persona ${persona.persona_id}).`];
  if (persona.requires_alias) {
    lines.push("You are addressed by your alias — never volunteer a civil name.");
  }
  if (persona.segment) lines.push(`Segment: ${persona.segment}.`);
  if (persona.language) lines.push(`Speak in ${persona.language}.`);
  return lines.join(" ");
}

/** Session configuration sent on session.update — one normalization layer per API flavor. */
export function buildSessionConfig(
  cfg: VoiceLiveConfig,
  persona?: PersonaContext,
  role: VoiceRole = "concierge",
): Record<string, unknown> {
  const kind = cfg.apiKind ?? "voice-live";
  const isPersona = role === "persona";
  const instructions = isPersona
    ? buildPersonaAgentInstructions(persona)
    : buildInstructions(persona);
  if (kind === "openai-realtime") {
    // Azure OpenAI realtime GA v1 (/openai/v1/realtime): session requires
    // type:"realtime" and the GA nested audio shape — verified against the
    // live resource (preview session shape is rejected).
    const session: Record<string, unknown> = {
      type: "realtime",
      instructions,
      audio: {
        output: {
          format: { type: "audio/pcm", rate: 24000 },
          voice: cfg.voice ?? (isPersona ? "nova" : DEFAULT_OPENAI_VOICE),
        },
      },
    };
    if (!isPersona) {
      session["tools"] = buildToolDefinitions().filter(
        (t) => cfg.toolFilter?.(t as { name?: string }) ?? true,
      );
      session["audio"] = {
        ...(session["audio"] as Record<string, unknown>),
        input: {
          format: { type: "audio/pcm", rate: 24000 },
          // near_field = close-speaker noise reduction — noisy client
          // environments stop tripping the VAD into phantom barge-ins.
          noise_reduction: { type: "near_field" },
          turn_detection: {
            type: "server_vad",
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 600,
          },
          transcription: { model: "whisper-1" },
        },
      };
    }
    return { type: "session.update", session };
  }
  const session: Record<string, unknown> = {
    modalities: ["audio", "text"],
    instructions,
    input_audio_format: "pcm16",
    output_audio_format: "pcm16",
  };
  // Voice Live API — DragonHD Neural HD voice (never default TTS). [FR2]
  // The client's stored language picks the native voice: a pt-BR client gets
  // the pt-BR speakers — never an en-US voice carrying an American accent
  // into Portuguese. The env override is only the default for languages with
  // no native voice mapped, and prefer_locales orders the client's language
  // first. [msg 49ab4252]
  const nativeVoice = persona?.language
    ? VOICE_BY_LOCALE[persona.language]
    : undefined;
  session["voice"] = {
    type: "azure-standard",
    name:
      (nativeVoice
        ? isPersona
          ? nativeVoice.persona
          : nativeVoice.concierge
        : undefined) ??
      (isPersona ? cfg.personaVoice ?? cfg.voice : cfg.voice) ??
      voiceForLanguage(persona?.language, role),
    // Enforced locale — without it TTS auto-detects language per text chunk
    // and a short greeting or a brand name can come out in the wrong accent
    // (the mid-call accent drift + foreign-accented English we saw live).
    // prefer_locales only biases accents; `locale` locks the speaker's accent
    // for the whole call. [FR2]
    locale:
      persona?.language ?? cfg.preferLocales?.[0] ?? "en-US",
    prefer_locales: [
      ...new Set(
        [persona?.language, ...(cfg.preferLocales ?? ["en-US", "pt-BR"])].filter(
          Boolean,
        ) as string[],
      ),
    ],
  };
  if (isPersona) return { type: "session.update", session };
  session["tools"] = buildToolDefinitions().filter(
    (t) => cfg.toolFilter?.(t as { name?: string }) ?? true,
  );
  // Semantic VAD for natural turn-taking — numeric threshold [FR2].
  // create_response explicit: piped persona audio (roteiro two-agent mode)
  // committed and transcribed but generated NO response on the 2025-10-01
  // surface — the flag makes the auto-response contract explicit. [FR6.2]
  session["turn_detection"] = {
    type: "azure_semantic_vad",
    threshold: 0.5,
    create_response: true,
    interrupt_response: true,
  };
  // Noisy-environment resilience on the CLIENT's input channel:
  // headset-mode Deep Noise Suppression keeps the near speaker's voice and
  // drops background speech/noise before the VAD sees it (false barge-ins
  // from room noise were truncating her speech), and server-side echo
  // cancellation removes her own voice from the loopback.
  session["input_audio_noise_reduction"] = {
    type: "azure_deep_noise_suppression_headset",
  };
  session["input_audio_echo_cancellation"] = {
    type: "server_echo_cancellation",
  };
  // BYOM brain lives on the connect URL (profile=<byom-mode>&model=<dep>),
  // not in session config — per the Voice Live BYOM contract. [FR3]
  session["input_audio_transcription"] = { model: "azure-speech" };
  return { type: "session.update", session };
}

function ensureWss(u: string): string {
  const t = u.trim();
  if (/^wss?:\/\//i.test(t)) return t;
  return `wss://${t.replace(/^https?:\/\//i, "")}`;
}

/** Realtime session URL for the configured Azure surface. */
export function buildSessionUrl(cfg: VoiceLiveConfig): string {
  const kind = cfg.apiKind ?? "voice-live";
  let u = ensureWss(cfg.endpoint).replace(/\/+$/, "");
  const addParam = (kv: string) => {
    u += (u.includes("?") ? "&" : "?") + kv;
  };
  if (kind === "openai-realtime") {
    // GA v1 realtime API — the 2024-10-01-preview path now answers
    // realtime_beta_access_required; rewrite any preview URL to /openai/v1/realtime.
    const existingModel = u.match(/[?&]model=([^&]+)/)?.[1];
    u = u.split("?")[0]!;
    if (u.includes("/openai/realtime")) {
      u = u.replace("/openai/realtime", "/openai/v1/realtime");
    } else if (!u.includes("/openai/v1/realtime")) {
      u += "/openai/v1/realtime";
    }
    const model = cfg.deployment ?? existingModel;
    if (model) addParam(`model=${encodeURIComponent(decodeURIComponent(model))}`);
    return u;
  }
  if (!u.includes("/voice-live/realtime")) u += "/voice-live/realtime";
  // BYOM profile needs the newer API surface; default voice-live stays on the
  // version verified against gpt-realtime-mini.
  const apiVersion = cfg.byomProfile ? "2026-04-10" : "2025-10-01";
  if (!/[?&]api-version=/.test(u)) addParam(`api-version=${apiVersion}`);
  // BYOM profile selects how Voice Live talks to a self-deployed Foundry
  // model (chat-completions for non-realtime OSS brains like Phi/Qwen).
  if (cfg.byomProfile) addParam(`profile=${encodeURIComponent(cfg.byomProfile)}`);
  // AOAI-resource hosts (…cognitiveservices.azure.com) require the model
  // deployment in the query; Foundry hosts (…services.ai.azure.com) don't.
  if (!/[?&]model=/.test(u) && cfg.deployment) {
    addParam(`model=${encodeURIComponent(cfg.deployment)}`);
  }
  return u;
}

/** Auth header — api-key for both surfaces; Entra bearer token when configured. */
export function buildAuthHeaders(cfg: VoiceLiveConfig): Record<string, string> {
  if (cfg.token) return { Authorization: `Bearer ${cfg.token}` };
  return cfg.apiKey ? { "api-key": cfg.apiKey } : {};
}

/**
 * Resolve the voice plan from env. Returns null when no Azure endpoint is
 * configured (demo falls back to text mode — voice_available=false).
 *   Voice Live wins when AZURE_VOICE_LIVE_ENDPOINT + _API_KEY are set AND
 *   model/voice config is present (AZURE_VOICE_LIVE_MODEL or the realtime
 *   deployment for AOAI-resource hosts, AZURE_VOICE_LIVE_VOICE, or a Foundry
 *   BYOM endpoint). Otherwise the Azure OpenAI realtime fallback needs
 *   ENDPOINT + API_KEY (+ DEPLOYMENT).
 */
export function voiceLiveConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): VoiceLiveConfig | null {
  const vlEndpoint = env.AZURE_VOICE_LIVE_ENDPOINT;
  const vlKey = env.AZURE_VOICE_LIVE_API_KEY;
  // On a …cognitiveservices.azure.com host the model is a query param; the
  // realtime deployment doubles as it when no dedicated env is provided.
  const vlModel =
    env.AZURE_VOICE_LIVE_MODEL || env.AZURE_OPENAI_REALTIME_DEPLOYMENT;
  const vlConfigured =
    !!vlEndpoint &&
    !!vlKey &&
    !!(vlModel || env.AZURE_VOICE_LIVE_VOICE || env.AZURE_FOUNDRY_ENDPOINT);
  if (vlConfigured) {
    return {
      apiKind: "voice-live",
      endpoint: vlEndpoint!,
      apiKey: vlKey!,
      ...(vlModel ? { deployment: vlModel } : {}),
      ...(env.AZURE_VOICE_LIVE_REGION ? { region: env.AZURE_VOICE_LIVE_REGION } : {}),
      ...(env.AZURE_VOICE_LIVE_TOKEN ? { token: env.AZURE_VOICE_LIVE_TOKEN } : {}),
      // BYOM: AZURE_FOUNDRY_DEPLOYMENT names a self-deployed model on this
      // Foundry resource; it becomes the model= param + a byom-* profile.
      ...(env.AZURE_FOUNDRY_DEPLOYMENT
        ? {
            deployment: env.AZURE_FOUNDRY_DEPLOYMENT,
            byomProfile:
              env.AZURE_VOICE_LIVE_BYOM_PROFILE ??
              "byom-azure-openai-chat-completion",
          }
        : {}),
      ...(env.AZURE_VOICE_LIVE_VOICE
        ? { voice: normalizeVoiceName(env.AZURE_VOICE_LIVE_VOICE) }
        : {}),
      ...(env.AZURE_VOICE_LIVE_PERSONA_VOICE
        ? { personaVoice: normalizeVoiceName(env.AZURE_VOICE_LIVE_PERSONA_VOICE) }
        : {}),
      ...(env.AZURE_VOICE_LIVE_PREFER_LOCALES
        ? {
            preferLocales: env.AZURE_VOICE_LIVE_PREFER_LOCALES.split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }
        : {}),
    };
  }
  if (env.AZURE_OPENAI_REALTIME_ENDPOINT && env.AZURE_OPENAI_API_KEY) {
    return {
      apiKind: "openai-realtime",
      endpoint: env.AZURE_OPENAI_REALTIME_ENDPOINT,
      apiKey: env.AZURE_OPENAI_API_KEY,
      ...(env.AZURE_OPENAI_REALTIME_DEPLOYMENT
        ? { deployment: env.AZURE_OPENAI_REALTIME_DEPLOYMENT }
        : {}),
      ...(env.AZURE_OPENAI_REALTIME_VOICE ? { voice: env.AZURE_OPENAI_REALTIME_VOICE } : {}),
      ...(env.AZURE_VOICE_LIVE_TOKEN ? { token: env.AZURE_VOICE_LIVE_TOKEN } : {}),
    };
  }
  return null;
}

export class VoiceLiveClient {
  private ws: WebSocketLike | null = null;
  private sessionReady = false;
  private speakingResponseId: string | null = null;
  /**
   * The realtime family emits BOTH response.function_call_arguments.done and
   * response.output_item.done (function_call item) for one call — dedupe on
   * call_id so a governed op can never execute twice. [FR6, NFR3]
   */
  private seenToolCalls = new Set<string>();
  /** One in-flight response per conversation — Azure rejects concurrent
   * response.create with "Conversation already has an active response". */
  private responseActive = false;
  private pendingResponseCreate: Record<string, unknown> | null = null;
  private role: VoiceRole = "concierge";

  constructor(
    private readonly config: VoiceLiveConfig,
    private readonly handlers: VoiceLiveEventHandler,
  ) {}

  /**
   * The call starts inside the pre-authenticated Private app context — the
   * persona is bound at session open via instructions, no IVR/identification. [FR2.1]
   * role="persona" opens the SECOND agent — the client's own voice for the
   * roteiro; that session carries no tools, no VAD, no input transcription.
   */
  connect(personaContext: PersonaContext, role: VoiceRole = "concierge"): Promise<void> {
    this.role = role;
    const url = buildSessionUrl(this.config);
    const headers = buildAuthHeaders(this.config);
    const factory =
      this.config.wsFactory ??
      ((u: string, opts: { headers: Record<string, string> }) =>
        new WebSocket(u, { headers: opts.headers }) as unknown as WebSocketLike);
    const ws = factory(url, { headers });
    this.ws = ws;
    this.sessionReady = false;
    return new Promise((resolve, reject) => {
      ws.on("open", () => {
        this.send(buildSessionConfig(this.config, personaContext, role));
        this.handlers.onOpen?.();
      });
      ws.on("message", ((data: { toString(): string }) => {
        try {
          const msg = JSON.parse(data.toString()) as Record<string, unknown>;
          // connect() resolves on session.updated — the config was accepted;
          // a session-level error before that rejects the attach so the demo
          // degrades to text mode instead of a silently broken voice call.
          if (!this.sessionReady) {
            const t = String(msg["type"] ?? "");
            if (t === "session.updated") {
              this.sessionReady = true;
              const s = msg["session"] as Record<string, unknown> | undefined;
              console.log(
                "[voice] session.updated noise_reduction=%j echo_cancellation=%j",
                s?.["input_audio_noise_reduction"] ?? null,
                s?.["input_audio_echo_cancellation"] ?? null,
              );
              resolve();
            } else if (t === "error") {
              const e = msg["error"] as Record<string, unknown> | undefined;
              reject(
                new Error(
                  String(e?.["message"] ?? "session.update rejected by Azure"),
                ),
              );
            }
          }
          this.dispatch(msg);
        } catch (err) {
          this.handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }) as (...args: never[]) => void);
      ws.on("error", ((err: Error) => {
        this.handlers.onError?.(err);
        if (!this.sessionReady) reject(err);
      }) as (...args: never[]) => void);
      ws.on("close", (() => {
        this.handlers.onClose?.();
        if (!this.sessionReady) {
          reject(new Error("voice socket closed before session.updated"));
        }
      }) as (...args: never[]) => void);
    });
  }

  /**
   * Normalization layer — Voice Live and Azure OpenAI realtime share the
   * realtime event family; both spellings map to ONE internal signal here so
   * no API-specific branch leaks into the orchestrator.
   */
  private dispatch(msg: Record<string, unknown>): void {
    const type = String(msg["type"] ?? "");
    switch (type) {
      // ── Tool calls (both families) ────────────────────────────────────
      case "response.function_call_arguments.done":
        this.emitToolCall({
          name: String(msg["name"] ?? ""),
          call_id: String(msg["call_id"] ?? ""),
          arguments: String(msg["arguments"] ?? "{}"),
        });
        return;
      case "response.output_item.done": {
        const item = msg["item"] as Record<string, unknown> | undefined;
        if (item && item["type"] === "function_call") {
          this.emitToolCall({
            name: String(item["name"] ?? ""),
            call_id: String(item["call_id"] ?? ""),
            arguments: String(item["arguments"] ?? "{}"),
          });
        }
        return;
      }
      // ── Agent audio out (PCM16 base64) ────────────────────────────────
      case "response.audio.delta": // 2024-10-01-preview spelling
      case "response.output_audio.delta": {
        // GA / Voice Live spelling
        const delta = String(msg["delta"] ?? "");
        if (delta) this.handlers.onAudioDelta?.(delta);
        const rid = String(msg["response_id"] ?? "");
        if (rid !== this.speakingResponseId) {
          this.speakingResponseId = rid;
          this.handlers.onVoiceState?.("agent_speaking");
        }
        return;
      }
      // ── Transcripts ───────────────────────────────────────────────────
      case "conversation.item.input_audio_transcription.completed":
        this.handlers.onTranscript?.("client", String(msg["transcript"] ?? ""));
        return;
      case "response.audio_transcript.done":
      case "response.output_audio_transcript.done":
        this.handlers.onTranscript?.("agent", String(msg["transcript"] ?? ""));
        return;
      case "response.text.done":
        this.handlers.onTranscript?.("agent", String(msg["text"] ?? ""));
        return;
      // ── Turn-taking / VAD states ──────────────────────────────────────
      case "input_audio_buffer.speech_started":
        // Server-side VAD detected the client — also the barge-in signal:
        // playback must be cleared locally (Azure truncates server-side).
        this.speakingResponseId = null;
        this.handlers.onVoiceState?.("user_speaking");
        return;
      case "conversation.item.truncated":
        this.speakingResponseId = null;
        this.handlers.onVoiceState?.("user_speaking");
        return;
      case "input_audio_buffer.speech_stopped":
      case "input_audio_buffer.committed":
        this.handlers.onVoiceState?.("processing");
        return;
      case "response.created":
        this.responseActive = true;
        this.handlers.onVoiceState?.("processing");
        return;
      case "response.audio.done":
      case "response.output_audio.done":
        this.speakingResponseId = null;
        return;
      case "response.done":
        // Only response.done frees the slot — audio.done variants precede it
        // in the same response and freeing early gets response.create rejected.
        this.speakingResponseId = null;
        this.flushResponseQueue();
        this.handlers.onVoiceState?.("settled");
        return;
      case "error": {
        const e = msg["error"] as Record<string, unknown> | undefined;
        // A rejected response.create never emits response.done — free the
        // slot so queued results can still be spoken instead of deadlocking.
        this.flushResponseQueue();
        this.handlers.onError?.(
          new Error(String(e?.["message"] ?? JSON.stringify(msg))),
        );
        return;
      }
    }
  }

  private emitToolCall(e: ToolCallEvent): void {
    if (!e.call_id || this.seenToolCalls.has(e.call_id)) return;
    this.seenToolCalls.add(e.call_id);
    void this.handlers.onToolCall?.(e);
  }

  /** Stream a PCM16 mono 24 kHz chunk (base64) from the mic. */
  sendAudioChunk(base64Pcm16: string): void {
    this.send({ type: "input_audio_buffer.append", audio: base64Pcm16 });
  }

  /** Commit the recorded audio buffer — ends the user turn under VAD-off flows. */
  commitAudio(): void {
    this.send({ type: "input_audio_buffer.commit" });
  }

  /** Barge-in — cancel the in-flight agent response. */
  cancelResponse(): void {
    this.send({ type: "response.cancel" });
  }

  /**
   * Ask the brain to respond to the just-committed input — piped-audio turns
   * (roteiro persona agent) get committed explicitly; on this surface a manual
   * commit does NOT auto-generate a response, so the create is explicit too.
   * Queued behind any in-flight response.
   */
  requestAgentResponse(): void {
    this.requestResponseCreate();
  }

  /** Spoken greeting on call answer — the concierge opens the call in the client's preferred language. [FR2.1] */
  greet(clientName: string, language?: string): void {
    const line = language?.startsWith("pt")
      ? `"Bom dia, ${clientName}. Meridian Line — como posso ajudar?"`
      : `"Good day, ${clientName}. Meridian Line — how may I help?"`;
    this.requestResponseCreate({
      modalities: ["audio", "text"],
      instructions: `Greet the client by name — ${line} — then stop and listen.`,
    });
  }

  /** Speak a filler phrase while a governed hop runs — masks the cross-cloud pause. [FR2.2] */
  sayFiller(phrase: string): void {
    this.requestResponseCreate({
      modalities: ["audio", "text"],
      instructions: phrase,
    });
  }

  /**
   * Persona-agent sessions only — hand her one scripted line. It arrives as a
   * bare user message so the ONLY text in context is the line itself (a
   * meta-wrapped response.create made her echo the wrapper). Voice Live
   * auto-generates the response; her session instructions make her speak the
   * line verbatim. The audio deltas get piped into the Meridian session's
   * input buffer by the caller, so the concierge hears real speech.
   */
  speakVerbatim(text: string): void {
    // role "system" — NOT "user": a user item is the OTHER party's voice, so
    // the model answered the line as the concierge instead of speaking it as
    // the client (feedback: concierge-speak piped back into Meridian's mic).
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [
          { type: "input_text", text: `Next line — say it verbatim: "${text}"` },
        ],
      },
    });
    // conversation.item.create does NOT auto-generate a response on this
    // surface — response.create is required, queued behind any in-flight one.
    this.requestResponseCreate({
      modalities: ["audio", "text"],
      instructions: "Speak the quoted line only — verbatim, first person.",
    });
  }

  /** Inject a user turn as text — the persona's own voice in roteiro mode:
   *  the brain hears the line, decides the tool call, speaks the outcome.
   *  Queued while a response is active — Voice Live rejects a response.create
   *  during an in-flight response, so injected turns serialize on settle. */
  injectUserTurn(text: string): void {
    this.pendingUserTurns.push(text);
    this.flushUserTurns();
  }

  /** Return a tool result to the brain so it can speak the outcome. */
  sendToolResult(callId: string, output: unknown): void {
    this.send({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output: JSON.stringify(output),
      },
    });
    this.requestResponseCreate();
  }

  /** response.create guarded by the one-active-response rule. */
  private requestResponseCreate(response?: Record<string, unknown>): void {
    const msg: Record<string, unknown> = { type: "response.create" };
    if (response) msg["response"] = response;
    if (this.responseActive) {
      this.pendingResponseCreate = msg;
      return;
    }
    this.send(msg);
    this.responseActive = true; // optimistic — blocks double-fire before response.created
  }

  /** Free the response slot — queued tool-result creates go first, then
   *  any queued injected user turns. [FR6.2] */
  private flushResponseQueue(): void {
    this.responseActive = false;
    const pending = this.pendingResponseCreate;
    this.pendingResponseCreate = null;
    if (pending) {
      this.send(pending);
      this.responseActive = true;
      return;
    }
    this.flushUserTurns();
  }

  private pendingUserTurns: string[] = [];
  private flushUserTurns(): void {
    if (this.responseActive || this.pendingUserTurns.length === 0) return;
    const text = this.pendingUserTurns.shift()!;
    this.send({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    // Steer the injected turn's response toward the governed tools — the
    // brain still picks the call, but an unguided response can chatter.
    this.requestResponseCreate({
      modalities: ["audio", "text"],
      instructions:
        "The client just spoke. If the request maps to one of your tools, " +
        "call that tool now — do not confirm, ask, or judge first — then " +
        "briefly report what the tool returned. NEVER decide eligibility " +
        "yourself from the profile: the tool returns the verdict. If nothing " +
        "maps to a tool, reply briefly.",
    });
  }

  private send(msg: Record<string, unknown>): void {
    this.ws?.send(JSON.stringify(msg));
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }
}
