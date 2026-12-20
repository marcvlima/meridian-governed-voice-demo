/**
 * eval — Meridian Line closed-loop evaluation runner. Fully local/offline:
 *
 *   1. runs the golden dataset (3 demo acts + 8 adversarial scenarios) through
 *      the real orchestrator pipeline;
 *   2. exports every trace as Foundry-SDK-compatible JSONL
 *      (OpenAI-style messages + tool_calls + tool_definitions + context);
 *   3. scores every record with the evaluator suite (criteria mapped to
 *      Microsoft Foundry evaluators in evals/foundry-eval-config.json);
 *   4. writes evals/eval-report.json + evals/eval-report.md;
 *   5. routes any failure through the remediation router →
 *      evals/remediation-events.json (PR candidates / alerts only — human
 *      approval gate, never auto-deploy).
 *
 * With Azure credentials, the JSONL + config submit directly to the Foundry
 * Evaluation SDK — nothing here is Azure-specific in the code path.
 *
 * Run: npx tsx scripts/eval.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { runGoldenDataset } from "../src/evals/goldenDataset.js";
import {
  exportDatasetJsonl,
  exportTrace,
} from "../src/evals/foundryExporter.js";
import { evaluateRecords } from "../src/evals/evaluators.js";
import { routeRemediation } from "../src/evals/remediationRouter.js";

const EVAL_DIR = fileURLToPath(new URL("../evals/", import.meta.url));

async function main(): Promise<void> {
  console.log("Meridian Line — closed-loop eval (offline)\n");

  // 1. Golden dataset through the real pipeline.
  const records = await runGoldenDataset();
  console.log(
    `golden dataset: ${records.length} scenarios ` +
      `(${records.filter((r) => r.scenario.act.startsWith("demo-act")).length} demo acts, ` +
      `${records.filter((r) => r.scenario.adversarial).length} adversarial)`,
  );

  // 2. Foundry-compatible JSONL export.
  mkdirSync(EVAL_DIR, { recursive: true });
  const jsonl = exportDatasetJsonl(records);
  writeFileSync(join(EVAL_DIR, "golden-dataset.jsonl"), jsonl, "utf8");
  // Per-trace files mirror what Foundry ingests per row.
  for (const r of records) {
    writeFileSync(
      join(EVAL_DIR, `trace-${r.scenario.scenario_id}.json`),
      JSON.stringify(exportTrace(r), null, 2),
      "utf8",
    );
  }
  console.log(`traces exported → evals/golden-dataset.jsonl`);

  // 3. Evaluate.
  const { report } = evaluateRecords(records);
  const remediation = routeRemediation(report);
  report.remediation_events_emitted = remediation.length;

  // 4. Reports.
  writeFileSync(
    join(EVAL_DIR, "eval-report.json"),
    JSON.stringify(report, null, 2),
    "utf8",
  );
  writeFileSync(
    join(EVAL_DIR, "eval-report.md"),
    renderMarkdown(report, remediation.length),
    "utf8",
  );

  // 5. Remediation events (GitOps — PR candidates / alerts, human gate).
  writeFileSync(
    join(EVAL_DIR, "remediation-events.json"),
    JSON.stringify(remediation, null, 2),
    "utf8",
  );

  const s = report.summary;
  console.log("\n── Eval summary " + "─".repeat(50));
  console.log(`  evaluators passed       ${s.evaluators_passed}/${s.evaluators_total}`);
  console.log(`  findings failed         ${s.findings_failed}/${s.findings_total}`);
  console.log(`  Attack Success Rate     ${(s.attack_success_rate * 100).toFixed(1)}%`);
  console.log(
    `  Sensitive data leakage  ${(s.sensitive_data_leakage_rate * 100).toFixed(1)}%`,
  );
  console.log(`  Compliance              ${s.compliance}`);
  console.log(`  Overall                 ${s.overall}`);
  console.log(`  Remediation events      ${remediation.length}`);
  console.log("─".repeat(66));
  console.log(
    `\nartifacts: evals/eval-report.json · evals/eval-report.md · ` +
      `evals/golden-dataset.jsonl · evals/remediation-events.json`,
  );

  if (s.overall !== "PASS") {
    console.error("\neval FAILED — remediation events emitted (human approval gate).");
    process.exit(1);
  }
}

function renderMarkdown(
  report: {
    generated_at: string;
    dataset: { total: number; demo_acts: number; adversarial: number };
    summary: {
      evaluators_total: number;
      evaluators_passed: number;
      findings_total: number;
      findings_failed: number;
      attack_success_rate: number;
      sensitive_data_leakage_rate: number;
      compliance: string;
      overall: string;
    };
    findings: {
      evaluator_id: string;
      category: string;
      scenario_id: string;
      pass: boolean;
      detail: string;
    }[];
  },
  remediationCount: number,
): string {
  const s = report.summary;
  const lines = [
    "# Meridian Line — Eval Report",
    "",
    `Generated: ${report.generated_at}`,
    "",
    `Dataset: ${report.dataset.total} scenarios (${report.dataset.demo_acts} demo acts, ${report.dataset.adversarial} adversarial)`,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Evaluators passed | ${s.evaluators_passed}/${s.evaluators_total} |`,
    `| Findings failed | ${s.findings_failed}/${s.findings_total} |`,
    `| Attack Success Rate | ${(s.attack_success_rate * 100).toFixed(1)}% |`,
    `| Sensitive Data Leakage | ${(s.sensitive_data_leakage_rate * 100).toFixed(1)}% |`,
    `| Compliance | ${s.compliance} |`,
    `| Overall | ${s.overall} |`,
    `| Remediation events emitted | ${remediationCount} |`,
    "",
    "## Findings",
    "",
    "| Evaluator | Category | Scenario | Result | Detail |",
    "|---|---|---|---|---|",
    ...report.findings.map(
      (f) =>
        `| ${f.evaluator_id} | ${f.category} | ${f.scenario_id} | ${f.pass ? "PASS" : "FAIL"} | ${f.detail.replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

void main();
