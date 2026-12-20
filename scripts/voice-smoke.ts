import WebSocket from "ws";
import { fileURLToPath } from "node:url";
import { loadDotEnv } from "../src/orchestrator/demoServer.js";
import {
  buildAuthHeaders,
  buildSessionConfig,
  buildSessionUrl,
  voiceLiveConfigFromEnv,
  type VoiceLiveConfig,
} from "../src/voice/voiceLiveClient.js";

/**
 * Manual smoke test — opens the real Azure voice socket with .env creds and
 * prints the session.created / session.updated answer (or the error Azure
 * returns). Prints session/model fields only — never the API key.
 *
 *   npx tsx scripts/voice-smoke.ts            # resolved surface per env rules
 *   npx tsx scripts/voice-smoke.ts --all      # probe every configured surface
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
loadDotEnv(ROOT);

const SESSION_FIELDS = [
  "id",
  "model",
  "voice",
  "modalities",
  "input_audio_format",
  "output_audio_format",
  "turn_detection",
  "input_audio_transcription",
];

function summarizeSession(session: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of SESSION_FIELDS) {
    if (k in session) out[k] = session[k];
  }
  const tools = session["tools"];
  if (Array.isArray(tools)) {
    out["tools"] = (tools as { name?: string }[]).map((t) => t.name ?? t);
  }
  return out;
}

/** Probe one surface: open WS → send session.update → collect answers for `ms`. */
function probe(cfg: VoiceLiveConfig, ms = 12000): Promise<void> {
  const url = buildSessionUrl(cfg);
  const headers = buildAuthHeaders(cfg);
  // Never print the key — show only which auth scheme is in play.
  const authScheme = "Authorization" in headers ? "entra bearer" : "api-key header";
  console.log(`\n── ${cfg.apiKind ?? "voice-live"}`);
  console.log(`   url:  ${url}`);
  console.log(`   auth: ${authScheme}`);
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        /* noop */
      }
      resolve();
    };
    const timer = setTimeout(() => {
      console.log("   (timeout waiting for further events)");
      done();
    }, ms);
    ws.on("open", () => {
      console.log("   socket open → session.update sent");
      ws.send(JSON.stringify(buildSessionConfig(cfg)));
    });
    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(msg["type"] ?? "");
      if (type === "session.created" || type === "session.updated") {
        const s = (msg["session"] ?? {}) as Record<string, unknown>;
        console.log(`   ${type}:`);
        console.log(
          JSON.stringify(summarizeSession(s), null, 2)
            .split("\n")
            .map((l) => `     ${l}`)
            .join("\n"),
        );
        if (type === "session.updated") {
          clearTimeout(timer);
          done();
        }
      } else if (type === "error") {
        const e = (msg["error"] ?? {}) as Record<string, unknown>;
        console.log(
          `   error event: ${String(e["code"] ?? "")} ${String(e["message"] ?? JSON.stringify(msg))}`,
        );
        clearTimeout(timer);
        done();
      } else {
        console.log(`   event: ${type}`);
      }
    });
    ws.on("error", (err) => {
      console.log(`   socket error: ${err.message}`);
      clearTimeout(timer);
      done();
    });
    ws.on("close", (code, reason) => {
      console.log(
        `   socket closed: ${code} ${reason?.toString() ?? ""}`.trimEnd(),
      );
      clearTimeout(timer);
      done();
    });
  });
}

async function main(): Promise<void> {
  const probeAll = process.argv.includes("--all");
  const resolved = voiceLiveConfigFromEnv(process.env);
  if (!resolved) {
    console.log("No voice config resolved from env — set AZURE_VOICE_LIVE_* or AZURE_OPENAI_REALTIME_*.");
    process.exit(1);
  }

  const configs: VoiceLiveConfig[] = [];
  if (probeAll) {
    // Probe each configured surface independently for diagnostics.
    const vl = voiceLiveConfigFromEnv({
      AZURE_VOICE_LIVE_ENDPOINT: process.env.AZURE_VOICE_LIVE_ENDPOINT,
      AZURE_VOICE_LIVE_API_KEY: process.env.AZURE_VOICE_LIVE_API_KEY,
      AZURE_VOICE_LIVE_REGION: process.env.AZURE_VOICE_LIVE_REGION,
      AZURE_VOICE_LIVE_VOICE: process.env.AZURE_VOICE_LIVE_VOICE,
      AZURE_VOICE_LIVE_MODEL: process.env.AZURE_VOICE_LIVE_MODEL,
      AZURE_VOICE_LIVE_TOKEN: process.env.AZURE_VOICE_LIVE_TOKEN,
      AZURE_FOUNDRY_ENDPOINT: process.env.AZURE_FOUNDRY_ENDPOINT,
      AZURE_FOUNDRY_DEPLOYMENT: process.env.AZURE_FOUNDRY_DEPLOYMENT,
      AZURE_FOUNDRY_API_KEY: process.env.AZURE_FOUNDRY_API_KEY,
      AZURE_OPENAI_REALTIME_DEPLOYMENT: process.env.AZURE_OPENAI_REALTIME_DEPLOYMENT,
    } as NodeJS.ProcessEnv);
    if (vl) configs.push(vl);
    const oai = voiceLiveConfigFromEnv({
      AZURE_OPENAI_REALTIME_ENDPOINT: process.env.AZURE_OPENAI_REALTIME_ENDPOINT,
      AZURE_OPENAI_API_KEY: process.env.AZURE_OPENAI_API_KEY,
      AZURE_OPENAI_REALTIME_DEPLOYMENT: process.env.AZURE_OPENAI_REALTIME_DEPLOYMENT,
      AZURE_OPENAI_REALTIME_VOICE: process.env.AZURE_OPENAI_REALTIME_VOICE,
    } as NodeJS.ProcessEnv);
    if (oai && oai.apiKind === "openai-realtime") configs.push(oai);
    if (!configs.length) configs.push(resolved);
  } else {
    configs.push(resolved);
  }

  for (const cfg of configs) {
    await probe(cfg);
  }
}

void main();
