import { motion } from "motion/react";
import { useDemo } from "../store";
import { acknowledgeEnd } from "../session";
import { Emblem } from "./Emblem";

/** Tela final — LINE INACTIVE. Aparece no auto-encerramento (a chamada
 *  termina sozinha: socket fechado, ou call_end no stream do monitor) e no
 *  End call manual. */
export function FinalScreen() {
  const callState = useDemo((s) => s.callState);
  const persona = useDemo((s) => s.persona);
  const receipts = useDemo((s) => s.receipts);
  const auditTraceId = useDemo((s) => s.auditTraceId);
  const confirmation = useDemo((s) => s.confirmation);
  const cards = useDemo((s) => s.cards);
  const callStartedAt = useDemo((s) => s.callStartedAt);
  const callEndedAt = useDemo((s) => s.callEndedAt);
  const source = useDemo((s) => s.source);

  if (callState !== "ended") return null;

  const handedOff = cards.some((c) => c.type === "handoff");
  const durS =
    callStartedAt && callEndedAt ? Math.round((callEndedAt - callStartedAt) / 1000) : null;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.5 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-obsidian/95"
      data-testid="final-screen"
    >
      <div className="w-[560px] text-center">
        <div className="mb-6 flex justify-center text-hairline">
          <Emblem size={72} />
        </div>
        <h1 className="font-display text-5xl font-medium tracking-[0.18em] text-alabaster">
          LINE INACTIVE
        </h1>
        <p className="mt-3 font-mono text-xs uppercase tracking-wider text-alabaster/45">
          {handedOff ? "handed off — Aguardando banker" : "chamada encerrada"}
        </p>

        <div className="private-line mx-auto mt-8" />

        <dl className="mx-auto mt-8 max-w-[440px] space-y-2 text-left">
          {persona && (
            <div className="flex justify-between font-mono text-xs">
              <dt className="text-alabaster/40">Cliente</dt>
              <dd className="text-alabaster/85">
                {persona.persona_id} ·{" "}
                {persona.requires_alias ? (persona.alias ?? "alias") : persona.display_name}
              </dd>
            </div>
          )}
          {durS != null && (
            <div className="flex justify-between font-mono text-xs">
              <dt className="text-alabaster/40">Duração</dt>
              <dd className="text-alabaster/85">
                {Math.floor(durS / 60)}:{String(durS % 60).padStart(2, "0")}
              </dd>
            </div>
          )}
          {confirmation && (
            <div className="flex justify-between font-mono text-xs">
              <dt className="text-alabaster/40">Itinerário</dt>
              <dd className="text-alabaster/85">{confirmation.itinerary}</dd>
            </div>
          )}
          <div className="flex justify-between font-mono text-xs">
            <dt className="text-alabaster/40">Ops executadas</dt>
            <dd className="text-alabaster/85">{receipts.length}</dd>
          </div>
          {auditTraceId && (
            <div className="flex justify-between font-mono text-xs">
              <dt className="text-alabaster/40">Audit trace</dt>
              <dd className="text-alabaster/60">{auditTraceId}</dd>
            </div>
          )}
        </dl>

        {receipts.length > 0 && (
          <ul className="mx-auto mt-4 max-w-[440px] space-y-1 text-left">
            {receipts.map((r, i) => (
              <li key={i} className="font-mono text-[11px] text-allow/80">
                ✔ {r.label}
              </li>
            ))}
          </ul>
        )}

        <button
          onClick={acknowledgeEnd}
          data-testid="new-call-button"
          className="mt-10 h-10 rounded-md border border-brass px-6 font-mono text-xs uppercase tracking-widest text-brass hover:bg-brass/10"
        >
          {source === "bridge" ? "Voltar a assistir" : "Nova chamada"}
        </button>
      </div>
    </motion.div>
  );
}
