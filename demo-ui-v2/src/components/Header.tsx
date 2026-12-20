import { useDemo, type InputSource, type UiMode } from "../store";
import { connect, setSource } from "../session";
import { PERSONAS } from "../protocol";
import { Emblem } from "./Emblem";

const selectCls =
  "h-8 rounded-md border border-hairline bg-deep px-2 font-mono text-xs text-alabaster/80 outline-none focus:border-brass disabled:opacity-40";

export function Header() {
  const mode = useDemo((s) => s.mode);
  const source = useDemo((s) => s.source);
  const conn = useDemo((s) => s.conn);
  const callState = useDemo((s) => s.callState);
  const personaId = useDemo((s) => s.personaId);
  const webmcp = useDemo((s) => s.webmcp);
  const set = useDemo((s) => s.set);

  const inCall = callState === "active" || callState === "escalated";
  const watching = source === "bridge";

  return (
    <header className="flex items-center justify-between border-b border-hairline px-6 py-3">
      <div className="flex items-center gap-3">
        <Emblem />
        <div>
          <div className="font-display text-2xl leading-none font-medium text-alabaster">
            Meridian Line
          </div>
          <div className="mt-1 font-mono text-[11px] tracking-wide text-brass/85">
            Private Concierge · PoC Console v2
          </div>
        </div>
        <span className="ml-4 rounded-md border border-hairline bg-deep px-2 py-1 font-mono text-[11px] text-alabaster/60">
          QUIET LUXURY · UHNW
        </span>
      </div>

      <div className="flex items-center gap-3">
        {/* Apresentação / Operador */}
        <div
          role="tablist"
          aria-label="Modo da consola"
          className="flex rounded-md border border-hairline bg-deep p-0.5"
        >
          {(
            [
              ["apresentacao", "Apresentação"],
              ["operador", "Operador"],
            ] as [UiMode, string][]
          ).map(([m, label]) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              data-testid={`mode-${m}`}
              onClick={() => set({ mode: m })}
              className={`h-7 rounded px-3 font-mono text-[11px] uppercase tracking-wider transition-colors ${
                mode === m
                  ? "bg-brass/15 text-brass"
                  : "text-alabaster/50 hover:text-alabaster/80"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <select
          className={selectCls}
          value={source}
          data-testid="input-source"
          title="Fonte de entrada — Microfone: consola fala direto · Ponte: cliente sintético (modo monitor, painel só assiste)"
          onChange={(e) => setSource(e.target.value as InputSource)}
        >
          <option value="bridge">Input · Ponte</option>
          <option value="mic">Input · Microfone</option>
        </select>

        <select
          className={selectCls}
          value={personaId}
          disabled={inCall || watching}
          data-testid="persona-select"
          onChange={(e) => set({ personaId: e.target.value })}
        >
          {PERSONAS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>

        {!watching && (
          <button
            onClick={connect}
            disabled={inCall || conn === "connecting"}
            data-testid="connect-button"
            className="h-8 rounded-md border border-brass px-4 font-mono text-xs uppercase tracking-wider text-brass transition-colors hover:bg-brass/10 disabled:opacity-40"
          >
            {conn === "connecting" ? "Connecting…" : "Connect"}
          </button>
        )}

        <span
          className="font-mono text-[11px] text-alabaster/50"
          data-testid="conn-status"
        >
          {conn}
        </span>
        <span
          className={`rounded-md border px-2 py-1 font-mono text-[10px] uppercase tracking-wider ${
            webmcp === "armed"
              ? "border-allow/40 text-allow"
              : "border-hairline text-alabaster/40"
          }`}
          title="WebMCP — navigator.modelContext tools meridian.*"
          data-testid="webmcp-badge"
        >
          WebMCP {webmcp === "armed" ? "armed" : webmcp === "pending" ? "…" : "n/a"}
        </span>
      </div>
    </header>
  );
}
