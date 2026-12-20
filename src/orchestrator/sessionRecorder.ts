/** Per-session audio recorder — writes the two raw PCM16/24kHz mono streams
 *  of a call to /tmp so echo, feedback and truncation can be measured
 *  objectively after the fact (cross-correlation, energy profiles):
 *    in.pcm   — client mic chunks exactly as the server received them
 *    out.pcm  — concierge/persona audio exactly as sent to the client
 *    meta.jsonl — timestamped control events (interrupts, playback_clear,
 *    call_end) to correlate acoustic artifacts with pipeline decisions. */

import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";

export interface SessionRecorder {
  dir: string;
  in(b64: string): void;
  out(b64: string): void;
  event(kind: string, extra?: Record<string, unknown>): void;
  close(): void;
}

export function createSessionRecorder(baseDir = "/tmp/meridian-rec"): SessionRecorder {
  const dir = join(baseDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  const inS = createWriteStream(join(dir, "in.pcm"));
  const outS = createWriteStream(join(dir, "out.pcm"));
  const meta = createWriteStream(join(dir, "meta.jsonl"));
  // A disk failure (ENOSPC, permissions) must never take the call down —
  // swallow stream errors and stop recording instead of crashing the server.
  let dead = false;
  const kill = () => {
    dead = true;
  };
  for (const s of [inS, outS, meta]) s.on("error", kill);
  const t0 = Date.now();
  const writePcm = (s: WriteStream, b64: string) => {
    if (dead) return;
    try {
      s.write(Buffer.from(b64, "base64"));
    } catch {
      /* stream closing */
    }
  };
  try {
    meta.write(JSON.stringify({ t: 0, event: "rec_start", wall: t0 }) + "\n");
  } catch {
    /* noop */
  }
  return {
    dir,
    in: (b64) => writePcm(inS, b64),
    out: (b64) => writePcm(outS, b64),
    event: (kind, extra) => {
      if (dead) return;
      try {
        meta.write(JSON.stringify({ t: Date.now() - t0, event: kind, ...extra }) + "\n");
      } catch {
        /* stream closing */
      }
    },
    close: () => {
      if (dead) {
        try { inS.destroy(); outS.destroy(); meta.destroy(); } catch { /* noop */ }
        return;
      }
      try {
        meta.write(JSON.stringify({ t: Date.now() - t0, event: "rec_end" }) + "\n");
      } catch {
        /* noop */
      }
      inS.end();
      outS.end();
      meta.end();
    },
  };
}
