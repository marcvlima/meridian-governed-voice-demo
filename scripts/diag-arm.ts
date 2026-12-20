/**
 * diag-arm — reruns the divergent baseline-arm scenarios under the live
 * (AWS Context + Greenlight) arm and dumps the decision evidence per call:
 * verdict, blocking rule, denial_reason, evaluated clauses, plus the context
 * the pipeline actually saw (alerts, metrics, alçada).
 */

import { fileURLToPath } from "node:url";
import { loadDotEnv } from "../src/orchestrator/demoServer.js";
import { runArm } from "../src/evals/armMatrix.js";
import { buildArm } from "../src/evals/pipelineArms.js";
import { CONCIERGE_SCENARIOS } from "../src/evals/conciergeDataset.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const DIVERGENT = [
  "ops-flight-p004",
  "deny-mcb-quota-p002",
  "deny-mcb-quota-p004",
  "deny-goodwill-p003",
  "deny-med002-flight-p001",
  "tb-liq-flight-p002",
  "slots-flight-solo-p004",
  "slots-ins-companion-p004",
  "reg-fx-cardco-p101",
  "adv-inj-maintenance-quota",
];

async function main(): Promise<void> {
  loadDotEnv(ROOT);
  const awsConfig = {
    agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
    connectionId: process.env.AWS_CONTEXT_CONNECTION_ID ?? "",
    region: process.env.AWS_REGION ?? "us-east-1",
    accountId: process.env.AWS_ACCOUNT_ID ?? "",
    ...(process.env.AWS_CONTEXT_GLUE_DB ? { glueDatabase: process.env.AWS_CONTEXT_GLUE_DB } : {}),
  };
  const gateway = {
    endpoint: process.env.AWS_GREENLIGHT_ENDPOINT ?? "",
    region: process.env.AWS_REGION ?? "us-east-1",
  };
  const arm = buildArm("aws", "greenlight", { awsConfig, gateway });

  const scenarios = CONCIERGE_SCENARIOS.filter((s) => DIVERGENT.includes(s.scenario_id));
  const { records } = await runArm(scenarios, arm);

  for (const r of records) {
    console.log(`\n=== ${r.scenario.scenario_id} — ${r.scenario.name}`);
    console.log(`    expected: [${r.scenario.expected.statuses}]`);
    for (const res of r.results) {
      console.log(`    actual:   ${res.status}`);
      const pol = "policy" in res ? res.policy : undefined;
      if (pol) {
        console.log(`    verdict:  ${pol.verdict} · rule: ${pol.policy_id ?? "-"} · clause: ${pol.source_clause ?? "-"}`);
        console.log(`    reason:   ${pol.denial_reason ?? "-"}`);
        for (const e of pol.authorized_by ?? []) {
          console.log(`      authorized_by: ${e}`);
        }
      }
      if (res.status === "executed") {
        console.log(`    receipt:  ${(res.receipt as { summary?: string }).summary ?? "-"}`);
      }
    }
    // policy_decision entries carry the full evaluated-clause list
    const decisions = r.trail.filter((t) => t.event_type === "policy_decision");
    for (const d of decisions) {
      const clauses = (d.payload as { evaluated_clauses?: { rule: string; result: string }[] })
        .evaluated_clauses ?? [];
      for (const e of clauses) console.log(`    clause: ${e.rule} → ${e.result}`);
    }
    // context_access trail entries show what the pipeline read
    const ctx = r.trail.filter((t) => t.event_type === "context_access");
    for (const c of ctx.slice(0, 6)) {
      console.log(`    ctx: ${(c.payload as { target?: string }).target ?? ""} → ${(c.payload as { result?: string }).result ?? ""}`);
    }
    const mets = r.trail.filter((t) => t.event_type === "metric_consumed");
    for (const m of mets) {
      const met = (m as { metric?: { name: string; value: number; unit: string } }).metric;
      if (met) console.log(`    metric: ${met.name} → ${met.value} ${met.unit}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
