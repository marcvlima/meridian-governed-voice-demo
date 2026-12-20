import { useEffect, useRef } from "react";
import { useDemo } from "../store";
import type { AuditEntry } from "../protocol";

function entryLine(e: AuditEntry): string {
  const parts = [`[${e.turn_id}]`, e.event_type];
  if (e.op) parts.push(`${e.op.kind} → ${e.op.status}`);
  if (e.decision)
    parts.push(
      `${e.decision.verdict}${e.decision.policy_id ? ` ${e.decision.policy_id}` : ""}${e.decision.source_clause ? ` (${e.decision.source_clause})` : ""}`,
    );
  if (e.metric) parts.push(`${e.metric.name}=${e.metric.value} ${e.metric.unit}`);
  if (e.institution) parts.push(`registo ${e.institution.institution_id} (${e.institution.institution_role})`);
  if (e.payload?.["text"]) parts.push(`“${String(e.payload["text"])}”`);
  if (e.payload?.["reason"]) parts.push(String(e.payload["reason"]));
  return parts.join("  ");
}

function AuditPane() {
  const audit = useDemo((s) => s.audit);
  const showMsg = useDemo((s) => s.showMsgInAudit);
  const set = useDemo((s) => s.set);
  const live = useDemo((s) => s.callState === "active" || s.callState === "escalated");
  const ref = useRef<HTMLUListElement>(null);

  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [audit.length]);

  const rows = showMsg ? audit : audit.filter((e) => e.event_type !== "transcript");

  return (
    <section className="flex min-h-0 flex-1 flex-col border-r border-hairline">
      <h2 className="flex items-center gap-2 border-b border-hairline px-4 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-alabaster/50">
        Audit trail — TOOL → AWS Context → Greenlight → OP
        {live && <span className="audit-live-dot" />}
        <button
          onClick={() => set({ showMsgInAudit: !showMsg })}
          className="ml-auto rounded border border-hairline px-1.5 font-mono text-[10px] normal-case text-alabaster/50 hover:text-alabaster"
        >
          Transcript: {showMsg ? "on" : "off"}
        </button>
      </h2>
      <ul ref={ref} className="min-h-0 flex-1 overflow-y-auto px-4 py-2" data-testid="audit-trail">
        {rows.map((e, i) => (
          <li
            key={`${e.seq}-${i}`}
            className={`border-b border-hairline/40 py-1 font-mono text-[11px] leading-relaxed ${
              e.event_type === "transbordo"
                ? "text-transbordo"
                : e.decision?.verdict === "Deny"
                  ? "text-deny/90"
                  : e.op?.status === "executed"
                    ? "text-allow/90"
                    : "text-alabaster/70"
            }`}
          >
            {entryLine(e)}
          </li>
        ))}
        {rows.length === 0 && (
          <li className="py-6 text-center font-mono text-[11px] text-alabaster/30">
            waiting for governed events…
          </li>
        )}
      </ul>
    </section>
  );
}

function AguiPane() {
  const feed = useDemo((s) => s.feed);
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [feed.length]);

  return (
    <section className="flex min-h-0 flex-1 flex-col border-r border-hairline">
      <h2 className="border-b border-hairline px-4 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-alabaster/50">
        /monitor — vocabulário AG-UI
      </h2>
      <ul ref={ref} className="min-h-0 flex-1 overflow-y-auto px-4 py-2" data-testid="agui-feed">
        {feed.map((e) => (
          <li key={e.id} className="border-b border-hairline/40 py-1 font-mono text-[11px] leading-relaxed">
            <span className="mr-2 rounded bg-alabaster/8 px-1.5 py-0.5 text-[10px] text-brass">
              {e.agType}
            </span>
            <span className="text-alabaster/60">{e.name}</span>
            {e.detail && <span className="text-alabaster/40"> — {e.detail}</span>}
          </li>
        ))}
        {feed.length === 0 && (
          <li className="py-6 text-center font-mono text-[11px] text-alabaster/30">
            no events yet — start a call via the bridge
          </li>
        )}
      </ul>
    </section>
  );
}

function EvalsPane() {
  const evals = useDemo((s) => s.evals);
  const webmcp = useDemo((s) => s.webmcp);
  return (
    <section className="flex min-h-0 w-[340px] shrink-0 flex-col">
      <h2 className="border-b border-hairline px-4 py-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-alabaster/50">
        Evals &amp; closed loop
      </h2>
      <div className="min-h-0 flex-1 overflow-y-auto p-4" data-testid="evals-body">
        {!evals ? (
          <p className="font-mono text-[11px] text-alabaster/40">
            no eval-report.json yet — run <code>npx tsx scripts/eval.ts</code>
          </p>
        ) : (
          <dl className="space-y-2 font-mono text-xs">
            {(
              [
                ["Compliance", evals.compliance, evals.compliance === "PASS"],
                [
                  "Attack success",
                  `${(evals.attack_success_rate * 100).toFixed(0)}%`,
                  evals.attack_success_rate === 0,
                ],
                [
                  "Evaluators",
                  `${evals.evaluators_passed}/${evals.evaluators_total}`,
                  evals.evaluators_passed === evals.evaluators_total,
                ],
                ["remediationRouter", `${evals.remediation_events} event(s)`, evals.remediation_events === 0],
              ] as [string, string, boolean][]
            ).map(([k, v, ok]) => (
              <div key={k} className="flex justify-between">
                <dt className="text-alabaster/50">{k}</dt>
                <dd className={ok ? "text-allow" : "text-deny"}>{v}</dd>
              </div>
            ))}
            <p className="pt-2 text-[10px] text-alabaster/35">last run {evals.generated_at}</p>
          </dl>
        )}
        <div className="mt-4 border-t border-hairline pt-3 font-mono text-[11px] text-alabaster/50">
          WebMCP tools:{" "}
          <span className={webmcp === "armed" ? "text-allow" : "text-alabaster/40"}>
            {webmcp === "armed"
              ? "meridian.connect · end_call · set_source · run_scene · get_state"
              : "navigator.modelContext unavailable in this browser"}
          </span>
        </div>
      </div>
    </section>
  );
}

export function OperatorDock() {
  return (
    <div className="flex h-[300px] shrink-0 border-t border-hairline bg-deep/40" data-testid="operator-dock">
      <AuditPane />
      <AguiPane />
      <EvalsPane />
    </div>
  );
}
