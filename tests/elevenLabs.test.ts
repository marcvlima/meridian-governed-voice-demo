import { describe, expect, it } from "vitest";
import {
  ELEVENLABS_DEFAULT_MODEL,
  ElevenLabsClient,
  ElevenLabsError,
  MockElevenLabsClient,
  elevenLabsConfigFromEnv,
} from "../src/voice/elevenLabsClient.js";

function audioResponse(body = "pcm"): Response {
  return new Response(Buffer.from(body), {
    status: 200,
    headers: { "content-type": "audio/pcm", "request-id": "req-test" },
  });
}

describe("ElevenLabsClient", () => {
  it("posts the official text-to-speech contract without exposing credentials", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init ? { init } : {}) });
      return audioResponse();
    }) as typeof fetch;
    const client = new ElevenLabsClient({
      apiKey: "test-key",
      voiceId: "voice test",
      modelId: "eleven_flash_v2_5",
      fetchImpl,
    });

    const out = await client.synthesizeSpeech({
      text: "synthetic greeting",
      languageCode: "en",
      seed: 7,
      voiceSettings: { stability: 0.5 },
    });

    expect(out.audio.toString()).toBe("pcm");
    expect(out.contentType).toBe("audio/pcm");
    expect(out.requestId).toBe("req-test");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/voice%20test?output_format=pcm_24000",
    );
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["xi-api-key"]).toBe("test-key");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      text: "synthetic greeting",
      model_id: "eleven_flash_v2_5",
      language_code: "en",
      voice_settings: { stability: 0.5 },
      seed: 7,
    });
  });

  it("redacts request content and credentials from HTTP failures", async () => {
    const fetchImpl = (async () =>
      new Response("secret request echo", { status: 429, statusText: "Too Many" })) as typeof fetch;
    const client = new ElevenLabsClient({ apiKey: "secret-key", voiceId: "v", fetchImpl });
    const err = await client.synthesizeSpeech({ text: "private text" }).catch((e) => e);
    expect(err).toBeInstanceOf(ElevenLabsError);
    expect(err.message).toContain("HTTP 429");
    expect(err.message).not.toContain("secret-key");
    expect(err.message).not.toContain("private text");
    expect(err.message).not.toContain("secret request echo");
  });

  it("lists voices through the public /voices contract", async () => {
    const fetchImpl = (async () =>
      Response.json({ voices: [{ voice_id: "v1", name: "Synthetic", category: "premade" }] })) as typeof fetch;
    const client = new ElevenLabsClient({ apiKey: "k", voiceId: "v", fetchImpl });
    await expect(client.listVoices()).resolves.toEqual([
      { voice_id: "v1", name: "Synthetic", category: "premade" },
    ]);
  });

  it("resolves environment config only when key and voice id are present", () => {
    expect(elevenLabsConfigFromEnv({})).toBeNull();
    expect(
      elevenLabsConfigFromEnv({
        ELEVENLABS_API_KEY: "k",
        ELEVENLABS_VOICE_ID: "v",
        ELEVENLABS_BASE_URL: "https://example.invalid/api",
      }),
    ).toEqual({
      apiKey: "k",
      voiceId: "v",
      baseUrl: "https://example.invalid/api",
    });
    expect(elevenLabsConfigFromEnv({ ELEVENLABS_API_KEY: "k", ELEVENLABS_VOICE_ID: "v" })?.modelId).toBeUndefined();
    expect(ELEVENLABS_DEFAULT_MODEL).toBe("eleven_multilingual_v2");
  });

  it("provides a deterministic mock for offline validation", async () => {
    const mock = new MockElevenLabsClient();
    const out = await mock.synthesizeSpeech({ text: "abc" });
    expect(out.audio.toString()).toBe("mock-elevenlabs-audio:3");
    expect(mock.calls).toEqual([{ text: "abc" }]);
  });
});
