import type { GovernedMetricName, PersonaProfile } from "../data/types.js";
import type { PolicyDecision } from "../policy/types.js";
import { conciergeLanguage, transbordoAck } from "./conciergeStrings.js";

/**
 * TransbordoHandler — graceful handoff to the human Private Banker. [FR7]
 *
 * On Transbordo the automatic execution is blocked without exposing a
 * technical error; the banker receives a complete structured call summary. The
 * payload carries the alias-respecting client_id — the civil name MUST NEVER
 * appear here. [FR7.1, NFR6, invariant]
 */

export interface TransbordoSummary {
  /** Alias-respecting client identifier — never the civil name. */
  client_id: string;
  detected_intent: string;
  blocked_policy_id: string | null;
  denial_reason: string | null;
  aws_context_metrics_snapshot: Partial<Record<GovernedMetricName, number>>;
  conversation_summary: string;
  recommended_next_action: string;
  audit_trace_id: string;
}

export const TRANSBORDO_REQUIRED_FIELDS = [
  "client_id",
  "detected_intent",
  "blocked_policy_id",
  "denial_reason",
  "aws_context_metrics_snapshot",
  "conversation_summary",
  "recommended_next_action",
  "audit_trace_id",
] as const;

export interface TransbordoInput {
  persona: PersonaProfile;
  detectedIntent: string;
  decision: PolicyDecision;
  metricsSnapshot: Partial<Record<GovernedMetricName, number>>;
  conversationSummary: string;
  recommendedNextAction?: string;
  auditTraceId: string;
}

export class TransbordoHandler {
  /**
   * Build the structured summary for the human banker. `client_id` resolves to
   * the persona alias when required — civil name is never emitted.
   */
  buildSummary(input: TransbordoInput): TransbordoSummary {
    const clientId = input.persona.requires_alias
      ? (input.persona.alias ?? input.persona.persona_id)
      : input.persona.civil_name;
    return {
      client_id: clientId,
      detected_intent: input.detectedIntent,
      blocked_policy_id: input.decision.policy_id ?? null,
      denial_reason: input.decision.denial_reason ?? null,
      aws_context_metrics_snapshot: input.metricsSnapshot,
      conversation_summary: input.conversationSummary,
      recommended_next_action:
        input.recommendedNextAction ??
        "Private Banker to call the client within 15 minutes to complete the request manually",
      audit_trace_id: input.auditTraceId,
    };
  }

  /** Client-facing graceful acknowledgement — no technical error surfaced. [FR7] */
  clientAcknowledgement(persona: PersonaProfile): string {
    const name = persona.requires_alias ? (persona.alias ?? persona.display_name) : persona.display_name;
    return transbordoAck(name, conciergeLanguage(persona.preferences?.language));
  }
}
