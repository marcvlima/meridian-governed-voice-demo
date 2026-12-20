import {
  applicablePolicies,
  toEvaluation,
  type PolicyResult,
} from "./policies.js";
import type {
  Operation,
  PolicyContext,
  PolicyDecision,
  PolicyGateway,
} from "./types.js";

/**
 * LocalPolicyEngine — the FR1.1 contingency: a local deterministic policy
 * engine exposing the identical `verify → Allow | Deny | Transbordo` contract
 * as AWS Greenlight on Bedrock AgentCore Gateway. Swap-in requires no
 * call-site changes (see selectGateway).
 *
 * FAIL-CLOSED [FR5.4]: any verifier error resolves the whole operation to
 * Transbordo — never Allow.
 */
export class LocalPolicyEngine implements PolicyGateway {
  async verify(op: Operation, ctx: PolicyContext): Promise<PolicyDecision> {
    const evaluated: PolicyDecision["evaluated"] = [];
    try {
      for (const policy of applicablePolicies(op.kind)) {
        let result: PolicyResult;
        try {
          result = policy.verify(op, ctx);
        } catch (err) {
          // Fail-closed: a verifier error blocks the write op → Transbordo.
          evaluated.push({
            policy_id: policy.rule_id,
            source_clause: policy.source_clause,
            status: policy.doc_status,
            result: "escalate",
            detail: `verifier_error: ${err instanceof Error ? err.message : String(err)}`,
          });
          return {
            verdict: "Transbordo",
            policy_id: policy.rule_id,
            source_clause: policy.source_clause,
            denial_reason: `verifier_error in ${policy.rule_id}: ${err instanceof Error ? err.message : String(err)}`,
            evaluated,
          };
        }
        evaluated.push(toEvaluation(policy, result));
        if (result.result === "fail") {
          return {
            verdict: "Deny",
            policy_id: policy.rule_id,
            source_clause: policy.source_clause,
            denial_reason: result.denial_reason,
            evaluated,
          };
        }
        if (result.result === "escalate") {
          return {
            verdict: "Transbordo",
            policy_id: policy.rule_id,
            source_clause: policy.source_clause,
            denial_reason: result.denial_reason,
            evaluated,
          };
        }
      }
      return { verdict: "Allow", evaluated };
    } catch (err) {
      // Outer fail-closed net — unreachable through normal flow but kept so the
      // contract can never resolve an errored write op to Allow.
      return {
        verdict: "Transbordo",
        policy_id: "FAIL-CLOSED",
        denial_reason: `engine_error: ${err instanceof Error ? err.message : String(err)}`,
        evaluated,
      };
    }
  }
}
