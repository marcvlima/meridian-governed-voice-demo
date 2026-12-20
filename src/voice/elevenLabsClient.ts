/**
 * ElevenLabs text-to-speech client — a narrow, testable seam for the optional
 * neural-voice renderer. The realtime conversation remains Azure Voice Live;
 * this client is for explicit synthesis calls where an ElevenLabs voice is
 * configured. It uses the public REST contract:
 * POST /v1/text-to-speech/{voice_id}?output_format=<format>.
 *
 * No request is made unless ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are
 * configured. Tests inject fetchImpl; local validation uses MockElevenLabsClient.
 */

export const ELEVENLABS_DEFAULT_BASE_URL = "https://api.elevenlabs.io/v1";
export const ELEVENLABS_DEFAULT_MODEL = "eleven_multilingual_v2";
export const ELEVENLABS_DEFAULT_OUTPUT_FORMAT = "pcm_24000";

export interface ElevenLabsConfig {
  apiKey: string;
  voiceId: string;
  modelId?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface ElevenLabsVoiceSettings {
  stability?: number;
  similarity_boost?: number;
  style?: number;
  use_speaker_boost?: boolean;
  speed?: number;
}

export interface ElevenLabsSynthesisInput {
  text: string;
  outputFormat?: string;
  languageCode?: string;
  voiceSettings?: ElevenLabsVoiceSettings;
  seed?: number;
}

export interface ElevenLabsSynthesisResult {
  audio: Buffer;
  contentType: string;
  requestId?: string;
}

export interface ElevenLabsVoiceSummary {
  voice_id: string;
  name?: string;
  category?: string;
}

export interface ElevenLabsSpeechSynthesizer {
  synthesizeSpeech(input: ElevenLabsSynthesisInput): Promise<ElevenLabsSynthesisResult>;
}

export class ElevenLabsError extends Error {
  constructor(
    readonly code: "not_configured" | "http_error" | "invalid_response",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ElevenLabsError";
  }
}

function present<T>(value: T | undefined): value is T {
  return value !== undefined;
}

export function elevenLabsConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ElevenLabsConfig | null {
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  const voiceId = env.ELEVENLABS_VOICE_ID?.trim();
  if (!apiKey || !voiceId) return null;
  return {
    apiKey,
    voiceId,
    ...(env.ELEVENLABS_MODEL_ID?.trim()
      ? { modelId: env.ELEVENLABS_MODEL_ID.trim() }
      : {}),
    ...(env.ELEVENLABS_BASE_URL?.trim()
      ? { baseUrl: env.ELEVENLABS_BASE_URL.trim() }
      : {}),
  };
}

export class ElevenLabsClient implements ElevenLabsSpeechSynthesizer {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly config: ElevenLabsConfig) {
    if (!config.apiKey || !config.voiceId) {
      throw new ElevenLabsError(
        "not_configured",
        "ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required",
      );
    }
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.baseUrl = (config.baseUrl ?? ELEVENLABS_DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      "xi-api-key": this.config.apiKey,
      ...extra,
    };
  }

  async synthesizeSpeech(input: ElevenLabsSynthesisInput): Promise<ElevenLabsSynthesisResult> {
    if (!input.text.trim()) {
      throw new ElevenLabsError("invalid_response", "text must not be empty");
    }
    const url = new URL(
      `${this.baseUrl}/text-to-speech/${encodeURIComponent(this.config.voiceId)}`,
    );
    url.searchParams.set(
      "output_format",
      input.outputFormat ?? ELEVENLABS_DEFAULT_OUTPUT_FORMAT,
    );
    const body: Record<string, unknown> = {
      text: input.text,
      model_id: this.config.modelId ?? ELEVENLABS_DEFAULT_MODEL,
    };
    if (present(input.languageCode)) body["language_code"] = input.languageCode;
    if (present(input.voiceSettings)) body["voice_settings"] = input.voiceSettings;
    if (present(input.seed)) body["seed"] = input.seed;

    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.headers({
        "content-type": "application/json",
        accept: "audio/*",
      }),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      // Do not include the response body or request text: both can echo user content.
      throw new ElevenLabsError(
        "http_error",
        `ElevenLabs text-to-speech failed with HTTP ${res.status}`,
        res.status,
      );
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.byteLength === 0) {
      throw new ElevenLabsError("invalid_response", "ElevenLabs returned empty audio");
    }
    return {
      audio,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      ...(res.headers.get("request-id")
        ? { requestId: res.headers.get("request-id")! }
        : {}),
    };
  }

  async listVoices(): Promise<ElevenLabsVoiceSummary[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/voices`, {
      headers: this.headers({ accept: "application/json" }),
    });
    if (!res.ok) {
      throw new ElevenLabsError(
        "http_error",
        `ElevenLabs voices lookup failed with HTTP ${res.status}`,
        res.status,
      );
    }
    const body = (await res.json()) as { voices?: ElevenLabsVoiceSummary[] };
    if (!Array.isArray(body.voices)) {
      throw new ElevenLabsError("invalid_response", "ElevenLabs voices response malformed");
    }
    return body.voices.map((v) => ({
      voice_id: v.voice_id,
      ...(v.name !== undefined ? { name: v.name } : {}),
      ...(v.category !== undefined ? { category: v.category } : {}),
    }));
  }
}

/** Deterministic local implementation used by tests and dry-run validation. */
export class MockElevenLabsClient implements ElevenLabsSpeechSynthesizer {
  readonly calls: ElevenLabsSynthesisInput[] = [];

  async synthesizeSpeech(input: ElevenLabsSynthesisInput): Promise<ElevenLabsSynthesisResult> {
    this.calls.push(input);
    return {
      audio: Buffer.from(`mock-elevenlabs-audio:${input.text.length}`),
      contentType: "audio/pcm",
      requestId: "mock-request",
    };
  }
}
