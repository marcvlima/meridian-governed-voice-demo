import { useState } from "react";
import { useDemo } from "../store";
import { resetLedger, runRoteiro, runScene, sendUtterance } from "../session";
import { SCENES } from "../scenes";

export function ScenarioBar() {
  const [text, setText] = useState("");
  const callState = useDemo((s) => s.callState);
  const source = useDemo((s) => s.source);
  const conn = useDemo((s) => s.conn);
  const pushTranscript = useDemo((s) => s.pushTranscript);

  const watching = source === "bridge";
  const participant = !watching && conn === "connected";
  const inCall = callState === "active" || callState === "escalated";
  const canAct = participant && inCall;

  const send = () => {
    if (sendUtterance(text)) setText("");
  };

  const run = (id: string) => {
    const r = runScene(id);
    if (!r.ok && r.error) pushTranscript("agent", `[scene] ${r.error}`, "filler");
  };

  return (
    <section className="px-6 pb-5" data-testid="scenario-bar">
      <div className="flex items-center gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          disabled={!canAct}
          data-testid="utterance-input"
          placeholder={
            watching
              ? "Input · Ponte — a consola só assiste à chamada do bridge"
              : 'Try: "Geneva trip, a lounge and a transfer" or "exchange 5 million to EUR"'
          }
          className="h-9 flex-1 rounded-md border border-hairline bg-deep px-3 text-sm text-alabaster placeholder:text-alabaster/30 focus:border-brass focus:outline-none disabled:opacity-40"
        />
        <button
          onClick={send}
          disabled={!canAct}
          data-testid="send-button"
          className="h-9 rounded-md border border-brass px-4 font-mono text-xs uppercase tracking-wider text-brass hover:bg-brass/10 disabled:opacity-40"
        >
          Say
        </button>
        <button
          onClick={() => {
            if (!runRoteiro()) pushTranscript("agent", "[roteiro] needs an active participant session", "filler");
          }}
          disabled={!canAct}
          title="Persona runs the full institution script solo"
          className="h-9 rounded-md border border-hairline px-3 font-mono text-[11px] uppercase tracking-wider text-alabaster/60 hover:border-brass/50 hover:text-brass disabled:opacity-40"
        >
          Run roteiro
        </button>
        <button
          onClick={() => resetLedger()}
          disabled={!canAct}
          title="Governed context reset — ops___resetLedger under Cedar policy"
          className="h-9 rounded-md border border-hairline px-3 font-mono text-[11px] uppercase tracking-wider text-alabaster/60 hover:border-brass/50 hover:text-brass disabled:opacity-40"
        >
          Reset ledger
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        {SCENES.filter((s) => s.kind === "utterance").map((sc) => (
          <button
            key={sc.id}
            onClick={() => run(sc.id)}
            disabled={!canAct}
            data-testid={`scene-${sc.id}`}
            className="rounded-full border border-hairline bg-deep px-3 py-1 font-mono text-[11px] text-alabaster/60 hover:border-brass/60 hover:text-brass disabled:opacity-40"
          >
            {sc.label}
          </button>
        ))}
      </div>
    </section>
  );
}
