import { useDemo } from "../store";
import { endCall, setMicDevice, toggleMic } from "../session";
import { Emblem } from "./Emblem";

const STATUS_LABEL: Record<string, string> = {
  idle: "Line Inactive",
  active: "Line Active",
  escalated: "Aguardando banker",
  ended: "Line Inactive",
};

export function CallBar() {
  const callState = useDemo((s) => s.callState);
  const persona = useDemo((s) => s.persona);
  const voiceState = useDemo((s) => s.voiceState);
  const voiceAvailable = useDemo((s) => s.voiceAvailable);
  const latencyMs = useDemo((s) => s.latencyMs);
  const micOn = useDemo((s) => s.micOn);
  const micDeviceId = useDemo((s) => s.micDeviceId);
  const micDevices = useDemo((s) => s.micDevices);
  const micDeviceLabel = useDemo((s) => s.micDeviceLabel);
  const source = useDemo((s) => s.source);
  const conn = useDemo((s) => s.conn);

  const live = callState === "active" || callState === "escalated";
  const lineCls = callState === "escalated" ? "escalated" : live ? "live" : "";
  const waveCls =
    live && (voiceState === "speaking" || voiceState === "listening")
      ? "live"
      : live && voiceState === "thinking"
        ? "live thinking"
        : "";

  return (
    <section data-testid="active-call-bar" className="px-6 pt-4">
      <div className="flex items-center justify-between pb-3">
        <div className="flex items-center gap-4">
          <div
            className={`transition-colors ${
              callState === "escalated"
                ? "text-transbordo"
                : live
                  ? "text-brass"
                  : "text-hairline"
            }`}
          >
            <Emblem size={36} />
          </div>
          <div>
            <div
              className={`font-display text-xl leading-none font-medium tracking-[0.12em] ${
                callState === "escalated"
                  ? "text-transbordo"
                  : live
                    ? "text-alabaster"
                    : "text-alabaster/40"
              }`}
              data-testid="call-status-label"
            >
              {STATUS_LABEL[callState]}
            </div>
            <div className="mt-1 font-mono text-[11px] text-alabaster/50" data-testid="call-sub">
              {callState === "escalated"
                ? "handoff → Private Banker"
                : live
                  ? persona
                    ? `${persona.persona_id} · ${persona.requires_alias ? "alias" : persona.display_name}`
                    : "private banking concierge"
                  : conn === "monitoring"
                    ? "watching the bridge — waiting for a call"
                    : "awaiting connection"}
            </div>
          </div>

          <span className="mx-2 h-8 w-px bg-hairline" />

          <div className={`waveform flex items-end ${waveCls}`} aria-label="Voice activity">
            {Array.from({ length: 11 }, (_, i) => (
              <span key={i} className="wave-bar" style={{ height: 4 + (i % 4) * 2 }} />
            ))}
          </div>

          <span className="font-mono text-[11px] text-alabaster/45">
            {voiceAvailable ? "Voice Live · Semantic VAD" : "Text mode"}
          </span>
          <span
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider ${
              voiceAvailable ? "border-allow/40 text-allow" : "border-hairline text-alabaster/40"
            }`}
            data-testid="voice-mode-badge"
          >
            {voiceAvailable ? "REAL VOICE" : "TEXT MODE"}
          </span>
          {source === "bridge" && (
            <span className="rounded border border-brass/40 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-brass">
              monitor · read-only
            </span>
          )}
        </div>

        <div className="flex items-center gap-3">
          <div className="font-mono text-[11px] text-alabaster/50">
            Latency:{" "}
            <span data-testid="turn-latency" className="text-alabaster/80">
              {latencyMs != null ? `${(latencyMs / 1000).toFixed(2)}s` : "—"}
            </span>
          </div>
          <div
            className="flex items-center gap-1.5 rounded-md border border-hairline bg-deep px-2 py-1 font-mono text-[11px] text-alabaster/70"
            data-testid="alias-pill"
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="11" width="18" height="11" rx="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
            ALIAS: {persona?.requires_alias ? (persona.alias ?? "—") : (persona?.display_name ?? "—")}
          </div>

          {source !== "bridge" && voiceAvailable && (
            <>
              <button
                onClick={toggleMic}
                data-testid="mic-button"
                className={`h-8 rounded-md border px-3 font-mono text-xs uppercase tracking-wider ${
                  micOn
                    ? "border-allow/50 text-allow"
                    : "border-hairline text-alabaster/60 hover:text-alabaster"
                }`}
              >
                {micOn ? "Mic on" : "Mic"}
              </button>
              <select
                data-testid="mic-device"
                value={micDeviceId ?? ""}
                onChange={(e) => setMicDevice(e.target.value || null)}
                title="Microfone de entrada — padrão segue o macOS"
                className="h-8 max-w-44 rounded-md border border-hairline bg-deep px-2 font-mono text-[11px] text-alabaster/70 outline-none focus:border-brass"
              >
                <option value="">
                  Mic · {micDeviceId == null && micDeviceLabel ? micDeviceLabel : "sistema padrão"}
                </option>
                {micDevices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label}
                  </option>
                ))}
              </select>
            </>
          )}

          {/* End call — só existe durante uma chamada viva: depois de
              encerrar ele sai da tela (o desaparecimento É o feedback). */}
          {live && (
            <button
              onClick={endCall}
              data-testid="end-call-button"
              className={`h-8 rounded-md border px-4 font-mono text-xs uppercase tracking-wider transition-colors ${
                callState === "escalated"
                  ? "border-transbordo text-transbordo hover:bg-transbordo/10"
                  : "border-deny/60 text-deny hover:bg-deny/10"
              }`}
            >
              End call
            </button>
          )}
        </div>
      </div>
      <div className={`private-line ${lineCls}`} />
    </section>
  );
}
