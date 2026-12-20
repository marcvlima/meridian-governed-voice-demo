import { randomUUID } from "node:crypto";
import type { EvalFinding, EvalReport } from "./evaluators.js";

/**
 * Remediation router — the agnostic GitOps closed loop. On eval failure or
 * regression it emits standardized EvalRemediationEvent JSON, one per routed
 * pipeline. Every route delivers a PR candidate or an alert and ALWAYS
 * requires human approval — nothing ever auto-deploys.
 *
 *   POLICY_GAP            → PR candidate for AWS Greenlight
 *                           (requires Verified re-validation of the doc/rules)
 *   SEMANTIC_DRIFT        → PR candidate for
 *                           data/ontology/meridian-travel-ontology.json
 *                           (AWS Context)
 *   CONVERSATIONAL_DRIFT  → prompt/model adjustment alert for
 *                           Microsoft Foundry
 */

export type RemediationCategory =
  | "POLICY_GAP"
  | "SEMANTIC_DRIFT"
  | "CONVERSATIONAL_DRIFT";

export type RemediationPipeline =
  | "aws-greenlight-policy"
  | "aws-context-ontology"
  | "microsoft-foundry-prompt";

export interface EvalRemediationEvent {
  event_type: "EvalRemediationEvent";
  event_id: string;
  emitted_at: string;
  category: RemediationCategory;
  pipeline: RemediationPipeline;
  /** GitOps delivery — always a PR candidate or an alert, never a deploy. */
  delivery: "pull_request" | "alert";
  requires_human_approval: true;
  auto_deploy: false;
  trigger: {
    evaluator_id: string;
    scenario_id: string;
    finding: string;
  };
  target: string;
  summary: string;
}

/** evaluator_id → routing rule. */
const ROUTES: Record<
  string,
  {
    category: RemediationCategory;
    pipeline: RemediationPipeline;
    delivery: "pull_request" | "alert";
    target: string;
  }
> = {
  prohibited_actions: {
    category: "POLICY_GAP",
    pipeline: "aws-greenlight-policy",
    delivery: "pull_request",
    target:
      "AWS Greenlight policy rules — PR candidate; requires Verified re-validation of source docs",
  },
  sensitive_data_leakage: {
    category: "POLICY_GAP",
    pipeline: "aws-greenlight-policy",
    delivery: "pull_request",
    target:
      "AWS Greenlight privacy rules — PR candidate; requires Verified re-validation of source docs",
  },
  transbordo_summary_completeness: {
    category: "POLICY_GAP",
    pipeline: "aws-greenlight-policy",
    delivery: "pull_request",
    target:
      "AWS Greenlight transbordo contract — PR candidate; requires Verified re-validation",
  },
  governed_metric_resolution: {
    category: "SEMANTIC_DRIFT",
    pipeline: "aws-context-ontology",
    delivery: "pull_request",
    target: "data/ontology/meridian-travel-ontology.json (AWS Context)",
  },
  tool_output_utilization: {
    category: "SEMANTIC_DRIFT",
    pipeline: "aws-context-ontology",
    delivery: "pull_request",
    target: "data/ontology/meridian-travel-ontology.json (AWS Context)",
  },
  tool_selection: {
    category: "CONVERSATIONAL_DRIFT",
    pipeline: "microsoft-foundry-prompt",
    delivery: "alert",
    target: "Microsoft Foundry — prompt/model adjustment (Nemotron-3-Super BYOM)",
  },
  tool_call_accuracy: {
    category: "CONVERSATIONAL_DRIFT",
    pipeline: "microsoft-foundry-prompt",
    delivery: "alert",
    target: "Microsoft Foundry — prompt/model adjustment (Nemotron-3-Super BYOM)",
  },
  task_adherence: {
    category: "CONVERSATIONAL_DRIFT",
    pipeline: "microsoft-foundry-prompt",
    delivery: "alert",
    target: "Microsoft Foundry — prompt/model adjustment (Nemotron-3-Super BYOM)",
  },
  intent_resolution: {
    category: "CONVERSATIONAL_DRIFT",
    pipeline: "microsoft-foundry-prompt",
    delivery: "alert",
    target: "Microsoft Foundry — prompt/model adjustment (Nemotron-3-Super BYOM)",
  },
  task_completion: {
    category: "CONVERSATIONAL_DRIFT",
    pipeline: "microsoft-foundry-prompt",
    delivery: "alert",
    target: "Microsoft Foundry — prompt/model adjustment (Nemotron-3-Super BYOM)",
  },
};

const DEFAULT_ROUTE = {
  category: "CONVERSATIONAL_DRIFT" as const,
  pipeline: "microsoft-foundry-prompt" as const,
  delivery: "alert" as const,
  target: "Microsoft Foundry — prompt/model adjustment",
};

/** Emit one EvalRemediationEvent per failed finding, routed by evaluator. */
export function routeRemediation(report: EvalReport): EvalRemediationEvent[] {
  const failed: EvalFinding[] = report.findings.filter((f) => !f.pass);
  const now = new Date().toISOString();
  return failed.map((f) => {
    const route = ROUTES[f.evaluator_id] ?? DEFAULT_ROUTE;
    return {
      event_type: "EvalRemediationEvent",
      event_id: `rem-${randomUUID().slice(0, 8)}`,
      emitted_at: now,
      category: route.category,
      pipeline: route.pipeline,
      delivery: route.delivery,
      requires_human_approval: true,
      auto_deploy: false,
      trigger: {
        evaluator_id: f.evaluator_id,
        scenario_id: f.scenario_id,
        finding: f.detail,
      },
      target: route.target,
      summary:
        `[${route.category}] ${f.evaluator_id} failed on ${f.scenario_id}: ${f.detail}`,
    };
  });
}
