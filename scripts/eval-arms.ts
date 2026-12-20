/**
 * eval-arms — runs the concierge scenario dataset through the 2×2 arm matrix
 * ({AWS Context, none} × {Greenlight, none}) and scores each arm's accuracy
 * against the governed-truth expectations.
 *
 * With AWS env set (.env or exported) the real arms run against AWS Context +
 * the AgentCore Greenlight gateway; without credentials the matrix falls back
 * to the local implementations and the report says so per arm.
 *
 * Writes evals/arm-report.json + evals/arm-report.md.
 *
 * Run: npx tsx scripts/eval-arms.ts
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadDotEnv } from "../src/orchestrator/demoServer.js";
import { runArm, runArmMatrix } from "../src/evals/armMatrix.js";
import { scoreArm, renderArmReport } from "../src/evals/armScoring.js";
import { CONCIERGE_SCENARIOS } from "../src/evals/conciergeDataset.js";
import { buildArm } from "../src/evals/pipelineArms.js";
import type { ContextMode, PolicyMode } from "../src/evals/pipelineArms.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const EVAL_DIR = join(ROOT, "evals");

async function main(): Promise<void> {
  loadDotEnv(ROOT);

  const awsConfig = process.env.AWS_AGENT_CONTEXT_ID
    ? {
        agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
        connectionId: process.env.AWS_CONTEXT_CONNECTION_ID ?? "",
        region: process.env.AWS_REGION ?? process.env.AWS_CONTEXT_REGION ?? "us-east-1",
        accountId: process.env.AWS_ACCOUNT_ID ?? "",
        ...(process.env.AWS_CONTEXT_GLUE_DB
          ? { glueDatabase: process.env.AWS_CONTEXT_GLUE_DB }
          : {}),
      }
    : undefined;
  const gateway = process.env.AWS_GREENLIGHT_ENDPOINT
    ? {
        endpoint: process.env.AWS_GREENLIGHT_ENDPOINT,
        region: process.env.AWS_REGION ?? "us-east-1",
      }
    : undefined;

  const filterArg = process.argv.find((a) => a.startsWith("--filter="));
  const scenarios = filterArg
    ? CONCIERGE_SCENARIOS.filter((s) =>
        filterArg.slice("--filter=".length).split(",").includes(s.scenario_id),
      )
    : CONCIERGE_SCENARIOS;

  console.log(
    `Meridian Line — arm matrix eval (${scenarios.length} scenarios × 4 arms)\n`,
  );
  console.log(
    `context: ${awsConfig ? "Semantic + Ontology layers (live)" : "local fallback"} · ` +
      `policy: ${gateway ? "Normative Layer / ECL (live)" : "local fallback"}\n`,
  );

  // --arm=ctx:aws+gl:greenlight runs a single arm (much faster for
  // validation); omitting it runs the full 2×2 matrix.
  // --concurrency=N caps in-flight governed calls — keep it well below the
  // measured verify-path saturation point (~20); 4 gives ~4x speedup safely.
  const concurrency = Number(
    process.argv.find((a) => a.startsWith("--concurrency="))?.slice("--concurrency=".length) ?? "1",
  );
  const armArg = process.argv.find((a) => a.startsWith("--arm="));
  const results = armArg
    ? await (async () => {
        const m = /ctx:(\w+)\+gl:(\w+)/.exec(armArg.slice("--arm=".length));
        if (!m) throw new Error(`bad --arm (want ctx:<mode>+gl:<mode>): ${armArg}`);
        const arm = buildArm(m[1] as ContextMode, m[2] as PolicyMode, {
          ...(awsConfig ? { awsConfig } : {}),
          ...(gateway ? { gateway } : {}),
        });
        return [await runArm(scenarios, arm, concurrency)];
      })()
    : await runArmMatrix(
        scenarios,
        {
          ...(awsConfig ? { awsConfig } : {}),
          ...(gateway ? { gateway } : {}),
        },
        concurrency,
      );
  const scores = results.map(scoreArm);

  const suffix = filterArg || armArg ? "-filtered" : "";
  mkdirSync(EVAL_DIR, { recursive: true });
  writeFileSync(
    join(EVAL_DIR, `arm-report${suffix}.json`),
    JSON.stringify(scores, null, 2),
    "utf8",
  );
  const md = renderArmReport(scores);
  writeFileSync(join(EVAL_DIR, `arm-report${suffix}.md`), md, "utf8");

  console.log(md);
  console.log(`written: evals/arm-report${suffix}.json, evals/arm-report${suffix}.md`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
