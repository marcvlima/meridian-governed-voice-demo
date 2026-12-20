import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useDemo, type UiCard } from "../store";
import type { AuditEntry } from "../protocol";

/** A2UI card rail — catálogo fechado: veredito, handoff, confirmação.
 *  Cards são geradas a partir de eventos estruturados (audit_entry /
 *  confirmation_card), nunca de texto livre do modelo. */

const toneStyle: Record<string, { border: string; chip: string; label: string }> = {
  allow: { border: "border-allow/40", chip: "bg-allow/15 text-allow", label: "PERMITIDO" },
  deny: { border: "border-deny/50", chip: "bg-deny/15 text-deny", label: "NEGADO" },
  transbordo: { border: "border-transbordo/60", chip: "bg-transbordo/15 text-transbordo", label: "TRANSBORDO" },
  needs_info: { border: "border-alabaster/30", chip: "bg-alabaster/10 text-alabaster/70", label: "INCOMPLETO" },
  error: { border: "border-deny/50", chip: "bg-deny/15 text-deny", label: "ERRO" },
};

function VerdictCard({ card }: { card: Extract<UiCard, { type: "verdict" }> }) {
  const t = toneStyle[card.tone]!;
  return (
    <div className={`rounded-lg border ${t.border} bg-panel p-4`} data-testid="verdict-card">
      <div className="mb-2 flex items-center justify-between">
        <span className={`rounded px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${t.chip}`}>
          {t.label}
        </span>
        <span className="font-mono text-[10px] text-alabaster/35">veredicto</span>
      </div>
      <p className="font-mono text-xs leading-relaxed text-alabaster/85">{card.text}</p>
    </div>
  );
}

function HandoffCard({ card }: { card: Extract<UiCard, { type: "handoff" }> }) {
  const s = card.summary;
  const fields: [string, string][] = [
    ["Cliente (alias)", s.client_id ?? "—"],
    ["Intent", s.detected_intent ?? "—"],
    ["Política bloqueante", s.blocked_policy_id ?? "—"],
    ["Motivo", s.denial_reason ?? "—"],
    ["Resumo", s.conversation_summary ?? "—"],
    ["Próximo passo", s.recommended_next_action ?? "—"],
    ["Audit trace", s.audit_trace_id ?? "—"],
  ];
  const metrics = Object.entries(s.aws_context_metrics_snapshot ?? {});
  return (
    <div
      className="rounded-lg border border-transbordo/60 bg-panel p-4 shadow-[0_0_32px_rgba(217,119,6,0.08)]"
      data-testid="handoff-card"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="font-display text-lg font-medium text-transbordo">
          Handoff — Private Banker
        </span>
        <span className="rounded bg-transbordo/15 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-transbordo">
          Aguardando banker
        </span>
      </div>
      <dl className="space-y-1.5">
        {fields.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[150px_1fr] gap-2">
            <dt className="font-mono text-[10px] uppercase tracking-wider text-alabaster/40">{k}</dt>
            <dd className="text-xs leading-relaxed text-alabaster/85">{v}</dd>
          </div>
        ))}
        <div className="grid grid-cols-[150px_1fr] gap-2">
          <dt className="font-mono text-[10px] uppercase tracking-wider text-alabaster/40">
            Métricas (snapshot)
          </dt>
          <dd className="font-mono text-xs text-alabaster/85">
            {metrics.length
              ? metrics.map(([k, v]) => `${k}=${v}`).join("  ·  ")
              : "—"}
          </dd>
        </div>
        {card.policy?.source_clause && (
          <div className="grid grid-cols-[150px_1fr] gap-2">
            <dt className="font-mono text-[10px] uppercase tracking-wider text-alabaster/40">
              Cláusula
            </dt>
            <dd className="font-mono text-xs text-alabaster/85">{card.policy.source_clause}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function ConfirmationCard({ card }: { card: Extract<UiCard, { type: "confirmation" }> }) {
  const c = card.confirmation;
  return (
    <div className="rounded-lg border border-brass/50 bg-panel p-4" data-testid="confirmation-card">
      <div className="mb-2 flex items-center justify-between">
        <span className="font-display text-lg font-medium text-brass">
          Consolidated confirmation
        </span>
        <span className="font-mono text-[10px] text-alabaster/35">{c.audit_trace_id}</span>
      </div>
      <p className="mb-2 text-sm text-alabaster/80">{c.itinerary}</p>
      <ul className="space-y-1">
        {c.receipts.map((r, i) => (
          <li key={i} className="font-mono text-xs text-alabaster/75">
            ✔ {r.label}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Linha de audit completa — nenhum campo é truncado: todos os dados do
 *  evento aparecem por extenso. */
function auditLine(e: AuditEntry): string {
  const parts = [`#${e.seq}`, `[${e.turn_id}]`, e.event_type];
  if (e.op)
    parts.push(`${e.op.kind} → ${e.op.status}${e.op.receipt_id ? ` (${e.op.receipt_id})` : ""}`);
  if (e.decision)
    parts.push(
      `${e.decision.verdict}${e.decision.policy_id ? ` ${e.decision.policy_id}` : ""}${e.decision.source_clause ? ` (${e.decision.source_clause})` : ""}${e.decision.denial_reason ? ` — ${e.decision.denial_reason}` : ""}`,
    );
  if (e.metric) parts.push(`${e.metric.name}=${e.metric.value} ${e.metric.unit}`);
  if (e.institution)
    parts.push(`registo ${e.institution.institution_id} (${e.institution.institution_role})`);
  if (e.payload)
    for (const [k, v] of Object.entries(e.payload))
      parts.push(`${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  return parts.join("  ");
}

function auditTone(e: AuditEntry): string {
  if (e.event_type === "transbordo") return "text-transbordo";
  if (e.decision?.verdict === "Deny") return "text-deny/90";
  if (e.op?.status === "executed") return "text-allow/90";
  return "text-alabaster/70";
}

export function CardRail() {
  const cards = useDemo((s) => s.cards);
  const rawAudit = useDemo((s) => s.audit);
  const live = useDemo((s) => s.callState === "active" || s.callState === "escalated");
  const auditRef = useRef<HTMLDivElement>(null);

  // Sidecar mostra SOMENTE eventos de governança — transcrição de voz já
  // vive na primeira coluna (Conversa).
  const audit = rawAudit.filter((e) => e.event_type !== "transcript");

  useEffect(() => {
    auditRef.current?.scrollTo({ top: auditRef.current.scrollHeight });
  }, [audit.length]);

  return (
    <aside className="flex w-[400px] shrink-0 flex-col rounded-xl border border-hairline bg-deep/60">
      <h2 className="border-b border-hairline px-5 py-3 font-mono text-[11px] uppercase tracking-[0.16em] text-alabaster/50">
        Cartões · catálogo A2UI
      </h2>
      <div className="max-h-[40%] space-y-3 overflow-y-auto p-4" data-testid="card-rail">
        {cards.length === 0 && (
          <p className="py-3 text-center font-mono text-[11px] italic text-alabaster/30">
            Nenhum cartão ainda.
          </p>
        )}
        <AnimatePresence initial={false}>
          {[...cards].reverse().map((card) => (
            <motion.div
              key={card.id}
              layout
              initial={{ opacity: 0, y: -12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ duration: 0.3 }}
            >
              {card.type === "verdict" ? (
                <VerdictCard card={card} />
              ) : card.type === "handoff" ? (
                <HandoffCard card={card} />
              ) : (
                <ConfirmationCard card={card} />
              )}
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
      <h2 className="flex items-center gap-2 border-y border-hairline px-5 py-3 font-mono text-[11px] uppercase tracking-[0.16em] text-alabaster/50">
        Audit trail · ao vivo
        {live && <span className="audit-live-dot" />}
        <span className="ml-auto text-alabaster/35">{audit.length}</span>
      </h2>
      <div
        ref={auditRef}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-2"
        data-testid="rail-audit-trail"
      >
        {audit.map((e) => (
          <div
            key={`${e.audit_trace_id}:${e.seq}`}
            className={`whitespace-pre-wrap break-words border-b border-hairline/40 py-1 font-mono text-[11px] leading-relaxed ${auditTone(e)}`}
          >
            {auditLine(e)}
          </div>
        ))}
        {audit.length === 0 && (
          <p className="py-6 text-center font-mono text-[11px] text-alabaster/30">
            aguardando eventos…
          </p>
        )}
      </div>
    </aside>
  );
}
