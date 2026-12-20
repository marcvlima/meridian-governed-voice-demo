/** PCM16/24 kHz speaker playback + mic capture (AudioWorklet, with
 *  ScriptProcessor / BufferSource fallbacks). One AudioContext drives one
 *  "pcm-playback" worklet that drains a continuous FIFO of decoded chunks —
 *  back-to-back chunks render with zero gap, and a ~100 ms prebuffer after
 *  an underrun absorbs network jitter. Same wire format as demo-ui/app.js:
 *  base64 PCM16 mono 24 kHz chunks in, same chunks out. */

let playCtx: AudioContext | null = null;
let playNode: AudioWorkletNode | null = null;
let playNodeReady: Promise<boolean> | null = null;
let playQueueEnd = 0; // legacy fallback scheduling
const playSources = new Set<AudioBufferSourceNode>();
let speaking = false;
let onSpeakingChange: ((s: boolean) => void) | null = null;

/** Half-duplex floor — one serialized playback stream shared by the
 *  concierge ("agent") and the bridge client ("client"). The side on the
 *  floor keeps it until its queued audio drains plus an 800 ms guard;
 *  chunks from the opposite side are held and flushed afterwards, so the
 *  two voices can never overlap. */
export type PlaybackSide = "agent" | "client";

const HALF_DUPLEX_GUARD_MS = 800;
const MAX_PENDING_MS = 10_000; // safety cap per held side — drop oldest beyond

let floor: PlaybackSide | null = null;
let floorDrainAt = 0; // ms — estimated instant the queued audio finishes
let floorFreeAt = 0; // ms — drain + guard; the floor actually frees here
let floorReleaseTimer: ReturnType<typeof setTimeout> | null = null;
const pending: Record<PlaybackSide, { f32: Float32Array; durMs: number }[]> = {
  agent: [],
  client: [],
};
const pendingSince: Record<PlaybackSide, number> = { agent: 0, client: 0 };
const pendingMs: Record<PlaybackSide, number> = { agent: 0, client: 0 };

export function setSpeakingListener(fn: ((s: boolean) => void) | null) {
  onSpeakingChange = fn;
}

function setSpeaking(s: boolean) {
  speaking = s;
  onSpeakingChange?.(s);
}

export function ensurePlaybackCtx(): AudioContext {
  if (!playCtx) {
    try {
      playCtx = new AudioContext({ sampleRate: 24000 });
    } catch {
      playCtx = new AudioContext();
    }
  }
  if (playCtx.state === "suspended") void playCtx.resume();
  return playCtx;
}

function b64ToF32(b64: string): Float32Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const i16 = new Int16Array(bytes.buffer);
  const f32 = new Float32Array(i16.length);
  for (let i = 0; i < i16.length; i++) f32[i] = i16[i]! / 0x8000;
  return f32;
}

function ensurePlayNode(ctx: AudioContext): Promise<boolean> {
  if (playNode) return Promise.resolve(true);
  if (playNodeReady) return playNodeReady;
  if (!ctx.audioWorklet) return Promise.resolve(false);
  playNodeReady = ctx.audioWorklet
    .addModule("pcm-playback.js")
    .then(() => {
      playNode = new AudioWorkletNode(ctx, "pcm-playback");
      playNode.port.onmessage = (e: MessageEvent) => {
        const d = e.data as { type?: string; value?: boolean };
        if (d?.type === "speaking") setSpeaking(!!d.value);
      };
      playNode.connect(ctx.destination);
      return true;
    })
    .catch(() => false);
  return playNodeReady;
}

/** Legacy path — per-chunk BufferSource scheduling, kept for browsers
 *  without AudioWorklet. */
function queueAudioLegacy(ctx: AudioContext, f32: Float32Array) {
  const buf = ctx.createBuffer(1, f32.length, 24000);
  buf.getChannelData(0).set(f32);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  const t = Math.max(ctx.currentTime + 0.02, playQueueEnd);
  src.start(t);
  playQueueEnd = t + buf.duration;
  playSources.add(src);
  setSpeaking(true);
  src.onended = () => {
    playSources.delete(src);
    if (!playSources.size) setSpeaking(false);
  };
}

function scheduleFloorRelease() {
  if (floorReleaseTimer) clearTimeout(floorReleaseTimer);
  floorReleaseTimer = setTimeout(
    () => {
      floorReleaseTimer = null;
      releaseFloor();
    },
    Math.max(0, floorFreeAt - performance.now()) + 10,
  );
}

function releaseFloor() {
  if (!floor) return;
  if (performance.now() < floorFreeAt) {
    scheduleFloorRelease();
    return;
  }
  floor = null;
  flushPending();
}

function pushPlayback(ctx: AudioContext, f32: Float32Array, durMs: number, now: number) {
  floorDrainAt = Math.max(floorDrainAt, now) + durMs;
  floorFreeAt = floorDrainAt + HALF_DUPLEX_GUARD_MS;
  scheduleFloorRelease();
  void ensurePlayNode(ctx).then((ok) => {
    if (ok && playNode) {
      try {
        playNode.port.postMessage(f32, [f32.buffer]);
      } catch {
        /* ctx closed mid-queue */
      }
    } else {
      queueAudioLegacy(ctx, f32);
    }
  });
}

function holdPending(side: PlaybackSide, f32: Float32Array, durMs: number, now: number) {
  const q = pending[side];
  if (!q.length) pendingSince[side] = now;
  q.push({ f32, durMs });
  pendingMs[side] += durMs;
  while (pendingMs[side] > MAX_PENDING_MS && q.length) {
    pendingMs[side] -= q.shift()!.durMs;
  }
}

function flushPending(now = performance.now()) {
  if (floor) return;
  const next = (["agent", "client"] as PlaybackSide[])
    .filter((s) => pending[s].length)
    .sort((a, b) => pendingSince[a] - pendingSince[b])[0];
  if (!next) return;
  floor = next;
  const q = pending[next];
  pending[next] = [];
  pendingSince[next] = 0;
  pendingMs[next] = 0;
  const ctx = ensurePlaybackCtx();
  for (const c of q) pushPlayback(ctx, c.f32, c.durMs, now);
}

export function queueAudio(b64: string, side: PlaybackSide = "agent") {
  const ctx = ensurePlaybackCtx();
  let f32 = b64ToF32(b64);
  if (!f32.length) return;
  if (ctx.sampleRate !== 24000) f32 = resampleF32(f32, 24000, ctx.sampleRate);
  const durMs = (f32.length / ctx.sampleRate) * 1000;
  const now = performance.now();
  if (!floor) flushPending(now);
  if (floor && floor !== side && now < floorFreeAt) {
    holdPending(side, f32, durMs, now);
    return;
  }
  floor = side;
  pushPlayback(ctx, f32, durMs, now);
}

export function clearPlayback(opts?: { keepSides?: PlaybackSide[] }) {
  // A clear means silence now — drop held audio too, not just what is playing.
  // keepSides: sides whose held audio survives the clear (the watcher's
  // barge-in keeps the remote client's buffered voice while the concierge's
  // playback stops).
  const keep = new Set<PlaybackSide>(opts?.keepSides ?? []);
  for (const s of ["agent", "client"] as const) {
    if (keep.has(s)) continue;
    pending[s] = [];
    pendingSince[s] = 0;
    pendingMs[s] = 0;
  }
  floor = null;
  floorDrainAt = floorFreeAt = 0;
  if (floorReleaseTimer) {
    clearTimeout(floorReleaseTimer);
    floorReleaseTimer = null;
  }
  try {
    playNode?.port.postMessage("clear");
  } catch {
    /* ctx closed */
  }
  for (const s of playSources) {
    try {
      s.stop();
    } catch {
      /* already ended */
    }
  }
  playSources.clear();
  playQueueEnd = 0;
  setSpeaking(false);
}

export function isSpeaking(): boolean {
  return speaking;
}

// ── Mic capture ─────────────────────────────────────────────────────────────

let capCtx: AudioContext | null = null;
let capStream: MediaStream | null = null;
let capSource: MediaStreamAudioSourceNode | null = null;
let capNode: AudioWorkletNode | ScriptProcessorNode | null = null;
let capSink: GainNode | null = null;
let capChunks = 0;
let capPeakRms = 0;

/** Capture diagnostics — chunk count + peak RMS since micOn, plus the
 *  active track's REAL label and negotiated constraints (echoCancellation
 *  can be silently ignored by the platform — getSettings() is the truth). */
export function micStats() {
  const track = capStream?.getAudioTracks()[0];
  return {
    chunks: capChunks,
    peakRms: capPeakRms,
    ctxState: capCtx?.state ?? "none",
    trackLabel: track?.label ?? null,
    settings: track ? track.getSettings() : null,
  };
}
// Reachable from devtools/eval for live diagnosis.
(window as unknown as Record<string, unknown>).__micStats = micStats;

function f32ToI16(f32: Float32Array): Int16Array {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]!));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function i16ToB64(i16: Int16Array): string {
  const bytes = new Uint8Array(i16.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function resampleF32(f32: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return f32;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.max(1, Math.round(f32.length / ratio)));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = f32[i0] ?? 0;
    const b = f32[Math.min(i0 + 1, f32.length - 1)] ?? 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Enumerated capture devices. Labels stay generic ("Microfone N") until a
 *  getUserMedia grant — Chrome hides names before permission. */
export async function listMicDevices(): Promise<{ deviceId: string; label: string }[]> {
  const devs = await navigator.mediaDevices.enumerateDevices();
  return devs
    .filter((d) => d.kind === "audioinput")
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microfone ${i + 1}` }));
}

/** Start mic → PCM16/24kHz base64 chunks to onChunk. Returns false when the
 *  device/permission fails. deviceId null/undefined = system default. */
export async function startMic(
  onChunk: (b64: string) => void,
  deviceId?: string | null,
): Promise<boolean> {
  try {
    capStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        // Explicit AEC + DSP — the concierge's playback leaking into the mic
        // trips the server VAD (fake barge-in → her words get cut + audio
        // restarts → speed/volume oscillation). Constraints don't default
        // reliably on every platform, so pin them.
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
    });
  } catch {
    return false;
  }
  try {
    capCtx = new AudioContext({ sampleRate: 24000 });
  } catch {
    capCtx = new AudioContext();
  }
  // Created from a WS message, outside a user gesture — the context may be
  // "suspended" (autoplay policy), in which case the capture graph NEVER
  // processes and zero chunks flow. resume() is a no-op when already running.
  try {
    await capCtx.resume();
  } catch {
    /* keep going — ScriptProcessor fallback still emits when running */
  }
  const srcRate = capCtx.sampleRate;
  capSource = capCtx.createMediaStreamSource(capStream);
  capChunks = 0;
  capPeakRms = 0;
  const emit = (f32: Float32Array) => {
    capChunks++;
    let sum = 0;
    for (let i = 0; i < f32.length; i += 8) sum += f32[i]! * f32[i]!;
    capPeakRms = Math.max(capPeakRms, Math.sqrt(sum / (f32.length / 8)));
    const rs = resampleF32(f32, srcRate, 24000);
    onChunk(i16ToB64(f32ToI16(rs)));
  };
  if (capCtx.audioWorklet) {
    try {
      await capCtx.audioWorklet.addModule("pcm-worklet.js");
      const node = new AudioWorkletNode(capCtx, "pcm-capture");
      node.port.onmessage = (e: MessageEvent) =>
        emit(e.data instanceof Float32Array ? e.data : new Float32Array(e.data));
      capSource.connect(node);
      capSink = capCtx.createGain();
      capSink.gain.value = 0;
      node.connect(capSink).connect(capCtx.destination);
      capNode = node;
    } catch {
      capNode = null;
    }
  }
  if (!capNode) {
    const node = capCtx.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = (ev) => {
      emit(new Float32Array(ev.inputBuffer.getChannelData(0)));
      ev.outputBuffer.getChannelData(0).fill(0);
    };
    capSource.connect(node);
    node.connect(capCtx.destination);
    capNode = node;
  }
  return true;
}

export function stopMic() {
  try {
    capNode?.disconnect();
  } catch {
    /* noop */
  }
  try {
    capSource?.disconnect();
  } catch {
    /* noop */
  }
  try {
    capSink?.disconnect();
  } catch {
    /* noop */
  }
  capStream?.getTracks().forEach((t) => t.stop());
  void capCtx?.close().catch(() => {});
  capNode = capSource = capSink = capStream = capCtx = null;
}

export function teardownAudio() {
  stopMic();
  clearPlayback();
  if (playCtx) {
    void playCtx.close().catch(() => {});
    playCtx = null;
    playNode = null;
    playNodeReady = null;
  }
}
