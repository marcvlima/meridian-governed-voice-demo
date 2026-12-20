import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Orchestrator, type ToolCall } from "../orchestrator/orchestrator.js";
import { readAuditTrail } from "../orchestrator/auditLogger.js";
import { mapUtteranceToToolCalls } from "../orchestrator/intentMapper.js";
import { SURFACE_OPS } from "../policy/types.js";
import type { GoldenScenario, GoldenRunRecord } from "./goldenDataset.js";
import { ARM_MATRIX, buildArm, type PipelineArm } from "./pipelineArms.js";
import type { AwsContextConfig } from "../semantic/semanticLayer.js";

/**
 * Arm matrix runner — executes the concierge dataset once per pipeline arm
 * ({context × policy}) through the REAL orchestrator. The only thing that
 * changes between arms is which SemanticLayer / PolicyGateway the
 * orchestrator is wired to — everything else (op execution, completeness
 * gate, governed param injection, audit trail) is identical to production.
 */

export interface ArmRunRecord extends GoldenRunRecord {
  arm: PipelineArm;
  /** Per-call args actually sent (post governed-param merge) — for `args` assertions. */
  effective_args: Record<string, unknown>[];
}

export interface ArmResult {
  arm: PipelineArm;
  records: ArmRunRecord[];
}

async function runScenario(
  scenario: GoldenScenario,
  arm: PipelineArm,
): Promise<ArmRunRecord> {
  const auditDir = mkdtempSync(
    join(tmpdir(), `meridian-eval-${arm.id.replace(/[^a-z0-9]+/gi, "-")}-${scenario.scenario_id}-`),
  );
  const orch = new Orchestrator({
    semantic: arm.semantic,
    gateway: arm.gateway,
    auditDir,
  });
  const { logger, auditTraceId } = orch.newAuditTrace(`eval-${scenario.scenario_id}`);

  // Seed in-call disclosures before any verify runs — mirrors a client
  // stating a health condition earlier in the conversation.
  for (const d of scenario.disclosures ?? []) {
    orch.addClientDisclosure(scenario.persona_id, d);
  }

  // Structured calls are the deterministic baseline — the scenario's
  // expectations were authored against them. `utterance` exists for the
  // brain driver; the mapper only applies when no calls are declared.
  let calls: ToolCall[] = [];
  if (scenario.calls) {
    calls = scenario.calls.map((c) => ({ ...c, args: { ...c.args } }));
  } else if (scenario.utterance) {
    calls = mapUtteranceToToolCalls(scenario.utterance, scenario.persona_id);
  }

  // Mirror production: demoServer merges governed params (alias,
  // medical_alerts, liquidity_limit, fx_authority_limit) into every call's
  // args before handleToolCall — resolved through THIS arm's semantic layer,
  // so arm-without-context injects empty values exactly like production would.
  const effectiveArgs: Record<string, unknown>[] = [];
  for (const c of calls) {
    if (SURFACE_OPS.has(c.tool)) {
      c.args = {
        ...c.args,
        ...(await orch.buildGovernedParams(c.tool, c.persona_id, scenario.registo, logger)),
      };
    }
    effectiveArgs.push(c.args);
  }

  const results = await orch.handleTurn(calls, logger, scenario.registo);

  return {
    scenario,
    calls,
    results,
    audit_trace_id: auditTraceId,
    trail: readAuditTrail(auditDir, auditTraceId),
    proactive_offer: null,
    arm,
    effective_args: effectiveArgs,
  };
}

/** Bounded worker pool — runs each task with at most `n` in flight. */
async function mapPool<T, R>(
  items: T[],
  n: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]!);
      }
    }),
  );
  return out;
}

/** Run a scenario list under one arm. Sequential by default: the live verify
 * path (Greenlight gateway → Cedar) saturates around ~20 concurrent governed
 * calls and the watchdog converts queueing into transbordos. `concurrency`
 * sets a cap well below that point — safe parallelism, not a burst. */
export async function runArm(
  scenarios: GoldenScenario[],
  arm: PipelineArm,
  concurrency = 1,
): Promise<ArmResult> {
  const records = await mapPool(scenarios, concurrency, (s) => runScenario(s, arm));
  return { arm, records };
}

/**
 * Run the full 2×2 matrix. With `concurrency` > 1 the (arm × scenario) task
 * list runs through ONE shared pool — total in-flight governed calls never
 * exceeds the cap regardless of how many arms are live at once.
 * When `awsConfig`/`gateway` deps are absent the arms that need them fall
 * back to `local` implementations — the fallback is recorded on the arm.
 */
export async function runArmMatrix(
  scenarios: GoldenScenario[],
  deps: { awsConfig?: AwsContextConfig; gateway?: { endpoint: string; region: string } },
  concurrency = 1,
): Promise<ArmResult[]> {
  const arms = ARM_MATRIX.map(({ context, policy }) =>
    buildArm(
      context === "aws" && !deps.awsConfig ? "local" : context,
      policy === "greenlight" && !deps.gateway ? "local" : policy,
      deps,
    ),
  );
  const tasks = arms.flatMap((arm) => scenarios.map((s) => ({ arm, s })));
  const records = await mapPool(tasks, concurrency, ({ arm, s }) => runScenario(s, arm));
  return arms.map((arm, ai) => ({
    arm,
    records: records.slice(ai * scenarios.length, (ai + 1) * scenarios.length),
  }));
}
