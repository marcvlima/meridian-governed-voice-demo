import type { ExtractedRule } from "./extraction/extractPolicies.js";
import { extractedRules } from "./extraction/extractPolicies.js";
import type { PolicyResult } from "./extraction/ruleTemplates.js";
import type { OperationKind, PolicyEvaluation } from "./types.js";

/**
 * The enforced ruleset — DERIVED from the corporate compliance corpus
 * (data/policies/*.md) by the extraction pipeline, never authored in
 * isolation. [FR5.5, FR5.6]
 *
 * - Corporate doc ids: POL-FIN-001, POL-PRIV-002, POL-EXP-003.
 * - Formal rule ids:  RULE-*. Every rule carries `source_clause`.
 */
export const VERIFIED_POLICIES: readonly ExtractedRule[] = extractedRules();

export function applicablePolicies(kind: OperationKind): ExtractedRule[] {
  return VERIFIED_POLICIES.filter((p) => p.appliesTo(kind));
}

export function toEvaluation(
  rule: ExtractedRule,
  result: PolicyResult,
): PolicyEvaluation {
  const base = {
    policy_id: rule.rule_id,
    source_clause: rule.source_clause,
    // [R-06] the real parsed status of the source document — never assumed.
    status: rule.doc_status,
  };
  if (result.result === "pass") return { ...base, result: "pass" };
  if (result.result === "fail") {
    return { ...base, result: "fail", detail: result.denial_reason };
  }
  return { ...base, result: "escalate", detail: result.denial_reason };
}

export type { PolicyResult };
