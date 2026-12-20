import { useDemo, type VerdictTone } from "./store";
import type { ServerMsg, TransbordoSummary } from "./protocol";
import { toAgUiEvent } from "./agui";
import { sceneById } from "./scenes";
import {
  clearPlayback,
  ensurePlaybackCtx,
  isSpeaking,
  listMicDevices,
  micStats,
  queueAudio,
  setSpeakingListener,
  startMic,
  stopMic,
  teardownAudio,
} from "./audio";

/** Two wires, one protocol: /session when the panel IS the client
 *  (Input · Microfone), /monitor when the Ponte drives the call and the
 *  panel only watches. Monitor reconnects forever — bridge calls can start
 *  at any moment. */

let ws: WebSocket | null = null;
let monitorWs: WebSocket | null = null;
let stoppingMonitor = false;

const S = () => useDemo.getState();
const set = (p: Parameters<ReturnType<typeof useDemo.getState>["set"]>[0]) =>
  S().set(p);

function verdictTone(text: string): VerdictTone {
  if (text.startsWith("✔")) return "allow";
  if (text.startsWith("?")) return "needs_info";
  if (text.startsWith("✖")) return "error";
  return text.includes("TRANSBORDO") ? "transbordo" : "deny";
}

function dispatch(msg: ServerMsg) {
  const s = S();
  const ev = toAgUiEvent(msg);
  if (ev) s.pushFeed(ev);

  switch (msg.type) {
    case "connected":
      set({
        callState: "active",
        auditTraceId: msg.audit_trace_id,
        persona: msg.persona,
        voiceAvailable: msg.voice_available,
        voiceMode: msg.voice_mode ?? null,
        callStartedAt: Date.now(),
        callEndedAt: null,
        transcript: [],
        audit: [],
        cards: [],
        receipts: [],
        confirmation: null,
      });
      return;
    case "transcript":
      s.pushTranscript(msg.speaker, msg.text, msg.kind);
      if (msg.kind === "verdict") {
        s.pushCard({ type: "verdict", tone: verdictTone(msg.text), text: msg.text });
      }
      return;
    case "audit":
      s.setAudit(msg.entries);
      return;
    case "audit_entry": {
      s.pushAuditEntry(msg.entry);
      const e = msg.entry;
      if (e.event_type === "transbordo") {
        s.pushCard({
          type: "handoff",
          summary: (e.payload ?? {}) as unknown as TransbordoSummary,
          policy: e.decision,
        });
      }
      // Auto-encerramento — the watched call ends itself: the panel drops to
      // LINE INACTIVE + the final screen without anyone pressing End call.
      if (e.event_type === "call_end" && s.source === "bridge") {
        endToFinalScreen();
      }
      return;
    }
    case "activity":
      set({ activity: msg.label });
      return;
    case "call_state":
      if (msg.state === "escalated") set({ callState: "escalated" });
      return;
    case "confirmation_card":
      set({
        confirmation: {
          audit_trace_id: msg.audit_trace_id,
          itinerary: msg.itinerary,
          receipts: msg.receipts,
        },
        receipts: msg.receipts,
      });
      s.pushCard({
        type: "confirmation",
        confirmation: {
          audit_trace_id: msg.audit_trace_id,
          itinerary: msg.itinerary,
          receipts: msg.receipts,
        },
      });
      return;
    case "turn_latency":
      set({ latencyMs: msg.latency_ms });
      return;
    case "roteiro_result": {
      const r = msg.result;
      for (const reg of r.registros) {
        s.pushTranscript(
          "agent",
          `roteiro ${reg.persona_id} (${reg.institution_role}): ` +
            reg.steps.map((st) => `${st.step}=${st.status}`).join(" · "),
          "filler",
        );
      }
      s.pushTranscript(
        "agent",
        `roteiro ${r.passed ? "PASSED" : "FAILED"} — errors=${r.errors} divergent=${r.divergent}`,
        "filler",
      );
      return;
    }
    case "audio_delta":
    case "audio_out":
    case "audio_in":
      // After the call is ended the playback context is torn down — a late
      // chunk must NOT resurrect it (audio stays dead on the final screen).
      if (s.callState !== "ended") {
        // audio_in is the CLIENT's own voice. A mic-mode tab IS the client —
        // playing it back is an instant feedback loop (mic → server →
        // monitor → speakers → mic). Only bridge watchers may render it.
        if (msg.type === "audio_in" && s.source !== "bridge") return;
        queueAudio(msg.data, msg.type === "audio_in" ? "client" : "agent");
      }
      return;
    case "playback_clear":
      clearPlayback();
      set({ voiceState: s.micOn ? "listening" : "idle" });
      return;
    case "voice_state":
      applyVoiceState(msg.state);
      return;
    case "voice_status":
      if (["error", "closed", "unavailable"].includes(msg.status)) {
        s.pushTranscript("agent", `[voice: ${msg.status}] ${msg.message ?? ""}`, "filler");
      }
      return;
    default:
      return;
  }
}

function applyVoiceState(state: string) {
  const s = S();
  if (state === "user_speaking") {
    // Do NOT clear playback here — user_speaking is just the VAD's fragment
    // trigger; the server only truncates the concierge on a REAL barge-in
    // and then sends playback_clear (the authoritative signal). Clearing on
    // every VAD blink eats her words whenever noise or echo trips the VAD.
    if (s.micOn) set({ voiceState: "listening" });
  } else if (state === "processing") {
    if (s.micOn) set({ voiceState: "thinking" });
  } else if (state === "agent_speaking") {
    set({ voiceState: "speaking" });
  } else if (state === "settled") {
    if (!isSpeaking()) set({ voiceState: s.micOn ? "listening" : "idle" });
  }
}

// ── Participant session (Input · Microfone / text) ──────────────────────────

export function connect() {
  const s = S();
  if (s.source === "bridge") {
    openMonitor();
    return;
  }
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  set({ conn: "connecting" });
  const sock = new WebSocket(`ws://${location.host}/session`);
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: "connect", persona_id: S().personaId }));
  };
  sock.onmessage = (ev) => {
    const msg = JSON.parse(ev.data as string) as ServerMsg;
    if (msg.type === "connected") set({ conn: "connected" });
    dispatch(msg);
    // Mic arms itself on connect when voice is real — the Connect click is
    // the user gesture the browser needs for getUserMedia + AudioContext.
    if (msg.type === "connected" && msg.voice_available) void micOn();
    if (msg.type === "connected") void refreshMicDevices();
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    teardownAudio();
    // Auto-encerramento — session over → LINE INACTIVE + final screen.
    endToFinalScreen();
    set({ conn: "disconnected" });
  };
  sock.onerror = () => sock.close();
}

export function endCall() {
  const s = S();
  if (s.source === "bridge") {
    // Only a live call can be ended — pressing it in idle/ended states was
    // a silent no-op while the button kept looking alive.
    if (s.callState !== "active" && s.callState !== "escalated") return;
    // The watcher ends the REAL call: POST /end-call closes the live
    // /session server-side (sessions end, audio stops, call_end hits the
    // audit trail), and locally the panel lands on LINE INACTIVE.
    void fetch("/end-call", { method: "POST" }).catch(() => {});
    endToFinalScreen();
    return;
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      stopMicNow();
    } catch {
      /* mic was off */
    }
    try {
      ws.send(JSON.stringify({ type: "end" }));
    } catch {
      /* already closing */
    }
    // Give the confirmation_card + last audit entries a beat to arrive
    // before the socket drops.
    const sock = ws;
    setTimeout(() => sock.close(), 700);
  } else {
    endToFinalScreen();
  }
}

function endToFinalScreen() {
  const s = S();
  if (s.callState === "ended") return;
  set({ callState: "ended", callEndedAt: Date.now(), voiceState: "idle" });
  teardownAudio();
}

export function sendUtterance(text: string) {
  const t = text.trim();
  if (!t || !ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ type: "utterance", persona_id: S().personaId, text: t }));
  return true;
}

export function runRoteiro() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ type: "run_roteiro", voice: S().voiceAvailable }));
  return true;
}

export function resetLedger() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ type: "reset_ledger", persona_id: S().personaId }));
  return true;
}

export async function micOn(): Promise<boolean> {
  const s = S();
  if (!s.voiceAvailable || s.micOn || s.source === "bridge") return false;
  const ok = await startMic((b64) => {
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "audio_chunk", data: b64 }));
    }
  }, s.micDeviceId);
  if (!ok) {
    S().pushTranscript("agent", "Microphone unavailable — permission denied or no device.", "filler");
    return false;
  }
  const st0 = micStats();
  set({ micOn: true, voiceState: "listening", micDeviceLabel: st0.trackLabel });
  ws?.send(JSON.stringify({ type: "mic_active" }));
  void refreshMicDevices(); // real labels now that permission is granted
  // The platform can silently refuse echoCancellation — getSettings() is
  // the truth. Without AEC the concierge's playback loops into the mic
  // and eats the client's transcription.
  if (st0.settings && st0.settings.echoCancellation !== true) {
    console.warn("[mic] echoCancellation refused:", st0.settings);
    S().pushTranscript(
      "agent",
      "Echo cancellation inactive on this input — use a headset or the concierge's voice loops into your mic.",
      "filler",
    );
  }
  // Silent-mic guard — permission granted isn't capture happening: if the
  // graph emits zero chunks in 3s (suspended ctx, dead device) say so.
  setTimeout(() => {
    const st = micStats();
    if (S().micOn && st.chunks === 0) {
      console.warn("[mic] zero chunks captured — ctx:", st.ctxState);
      S().pushTranscript("agent", "Microphone silent — no audio captured. Check the input device.", "filler");
    } else if (S().micOn && st.peakRms < 0.001) {
      console.warn("[mic] chunks flowing but silent — peakRms:", st.peakRms);
      S().pushTranscript("agent", "Microphone very quiet — check the selected input device (earphone vs laptop mic).", "filler");
    }
  }, 3000);
  if (isSpeaking()) {
    ws?.send(JSON.stringify({ type: "interrupt" }));
    clearPlayback();
  }
  return true;
}

export function stopMicNow() {
  stopMic();
  set({ micOn: false, voiceState: "idle", micDeviceLabel: null });
}

/** Populate the device picker — labels unlock after the first getUserMedia
 *  grant, so refresh after micOn (and on connect, for the ids at least). */
export async function refreshMicDevices() {
  try {
    set({ micDevices: await listMicDevices() });
  } catch {
    /* enumerate unsupported */
  }
}

/** Switch the capture device — live: restarts the stream when the mic is on. */
export function setMicDevice(id: string | null) {
  set({ micDeviceId: id });
  if (S().micOn) {
    stopMicNow();
    void micOn();
  }
}

export function toggleMic() {
  const s = S();
  if (s.micOn) stopMicNow();
  else void micOn();
}

// ── Watcher (Input · Ponte) ─────────────────────────────────────────────────

export function openMonitor() {
  // The watcher only exists in bridge mode — a reconnect timer armed just
  // before a source switch would otherwise reopen it in mic mode, and then
  // the tab plays its own voice back (feedback loop).
  if (S().source !== "bridge") return;
  if (monitorWs && monitorWs.readyState <= WebSocket.OPEN) return;
  stoppingMonitor = false;
  const sock = new WebSocket(`ws://${location.host}/monitor`);
  monitorWs = sock;
  sock.onopen = () => set({ conn: "monitoring" });
  sock.onmessage = (ev) => dispatch(JSON.parse(ev.data as string) as ServerMsg);
  sock.onclose = () => {
    if (monitorWs !== sock) return;
    monitorWs = null;
    if (!stoppingMonitor && S().source === "bridge") {
      setTimeout(openMonitor, 1000);
    } else if (S().source !== "bridge") {
      set({ conn: S().callState === "active" ? "connected" : "disconnected" });
    }
  };
  sock.onerror = () => sock.close();
}

export function setSource(source: "bridge" | "mic") {
  const s = S();
  if (s.source === source) return;
  set({ source });
  if (source === "bridge") {
    stopMicNow();
    if (ws) {
      const sock = ws;
      ws = null;
      sock.close();
    }
    if (s.callState === "active" || s.callState === "escalated") {
      set({ callState: "idle" });
    }
    openMonitor();
  } else {
    stoppingMonitor = true;
    monitorWs?.close();
    monitorWs = null;
    set({ conn: ws && ws.readyState === WebSocket.OPEN ? "connected" : "disconnected" });
  }
}

/** meridian.run_scene — a scene either sends its utterance or runs the
 *  roteiro; both need a participant session. */
export function runScene(sceneId: string): { ok: boolean; error?: string } {
  const scene = sceneById(sceneId);
  if (!scene) return { ok: false, error: `unknown scene '${sceneId}'` };
  if (S().source === "bridge") {
    return {
      ok: false,
      error: "Input · Ponte is a read-only watcher — switch Input to Microfone to run scenes",
    };
  }
  if (!ws || ws.readyState !== WebSocket.OPEN || S().callState === "idle") {
    return { ok: false, error: "no active call — connect first" };
  }
  if (scene.kind === "roteiro") return { ok: runRoteiro() };
  return { ok: sendUtterance(scene.text ?? "") };
}

/** Nova chamada — acknowledge the final screen; the watcher returns to
 *  listening for the next bridge call. */
export function acknowledgeEnd() {
  S().acknowledgeEnd();
  if (S().source === "bridge") openMonitor();
}

export function initSession() {
  setSpeakingListener((s) => {
    const st = S();
    if (s) set({ voiceState: "speaking" });
    else if (st.voiceState === "speaking") {
      set({ voiceState: st.micOn ? "listening" : "idle" });
    }
  });
  // AudioContext needs a gesture — create/resume the playback context on the
  // first interaction anywhere so queued call audio is actually audible.
  const unlock = () => {
    document.removeEventListener("pointerdown", unlock);
    ensurePlaybackCtx();
  };
  document.addEventListener("pointerdown", unlock);
  // Input · Ponte is the default — open the watcher immediately.
  if (S().source === "bridge") openMonitor();
  void loadEvals();
}

export async function loadEvals() {
  try {
    const res = await fetch("/eval-report");
    if (!res.ok) return;
    const { report, remediation_events } = (await res.json()) as {
      report: {
        summary: {
          compliance: string;
          attack_success_rate: number;
          evaluators_passed: number;
          evaluators_total: number;
        };
        generated_at: string;
      } | null;
      remediation_events: unknown[];
    };
    if (!report) return;
    S().set({
      evals: {
        compliance: report.summary.compliance,
        attack_success_rate: report.summary.attack_success_rate,
        evaluators_passed: report.summary.evaluators_passed,
        evaluators_total: report.summary.evaluators_total,
        remediation_events: remediation_events.length,
        generated_at: report.generated_at,
      },
    });
  } catch {
    /* eval endpoint unavailable */
  }
}
