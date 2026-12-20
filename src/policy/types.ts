import type { GovernedMetricName, PersonaProfile } from "../data/types.js";

/**
 * Policy gateway contract — identical for AWS Greenlight on Bedrock AgentCore
 * Gateway and the FR1.1 local contingency engine. [FR5, FR1.1]
 */

export type OperationKind =
  | "travelNotice"
  | "fxQuoteExecute"
  | "loungeBooking"
  | "transferBooking"
  | "exclusiveReservation"
  | "travelInsurance"
  | "flightBooking"
  | "cancelBooking";

/** Ops that talk to external partners — alias + medical-alert policies apply. [FR5.1, NFR5] */
export const PARTNER_FACING_OPS: ReadonlySet<OperationKind> = new Set([
  "loungeBooking",
  "transferBooking",
  "exclusiveReservation",
  "travelInsurance",
  "flightBooking",
]);

/** Ops that debit D+0 liquidity — the D+0 liquidity policy applies. [FR5.1] */
export const LIQUIDITY_DEBITING_OPS: ReadonlySet<OperationKind> = new Set([
  "fxQuoteExecute",
  "travelInsurance",
  "flightBooking",
]);

/** The governed tool surface — the seven client-callable ops. [FR6.1] */
export const SURFACE_OPS: ReadonlySet<OperationKind> = new Set([
  "travelNotice",
  "fxQuoteExecute",
  "loungeBooking",
  "transferBooking",
  "exclusiveReservation",
  "travelInsurance",
  "flightBooking",
  "cancelBooking",
]);

/**
 * Completeness slots per op — each inner group is OR'd: at least one param
 * name in the group must be present for the request to be executable. A call
 * missing a required slot is INCOMPLETE: the governed path returns
 * needs_info and the brain must ask the client — it must never fill the gap
 * with a plausible invented value (invented trip durations, guessed
 * destinations). Completeness is checked before the governed hop, so an
 * under-specified call never reaches verify or execution.
 */
export const REQUIRED_SLOTS: Partial<
  Record<OperationKind, readonly (readonly string[])[]>
> = {
  travelInsurance: [
    ["destination"],
    ["coverage_start_date"],
    ["coverage_end_date", "duration_days"],
    ["travelers", "companions"],
  ],
  flightBooking: [
    ["origin"],
    ["destination"],
    ["departure_date"],
    ["travelers", "companions"],
  ],
  cancelBooking: [["booking_ref", "ledger_op_id", "receipt_id"]],
};

/** Human-facing label for a missing slot — used in the needs_info
 * acknowledgement the voice agent speaks. */
export const SLOT_LABELS: Record<string, string> = {
  destination: "the destination",
  coverage_start_date: "the trip start date",
  coverage_end_date: "the return date (or how long you'll be away)",
  duration_days: "how long you'll be away",
  travelers: "who's traveling with you — family, a partner, or traveling solo",
  companions: "who's traveling with you — family, a partner, or traveling solo",
  origin: "the departure city",
  departure_date: "the departure date",
  companion_names: "the names of who's traveling with you",
  booking_ref: "the booking reference you want to cancel",
  ledger_op_id: "the booking reference you want to cancel",
  receipt_id: "the booking reference you want to cancel",
};

/** The registo a governed resolution/verify runs under — the institution
 * dimension keyed by (persona, registo), never persona alone. `normalized` is
 * the registo's NormalizedRecord loaded in institution_data. [BR2.3] */
export interface RegistoContext {
  /** Institution.id from the u1 InstitutionRegistry. */
  institution_id: string;
  /** Institution role — "bank" | "card_company". */
  institution_role: string;
  normalized?: unknown;
}

export interface Operation {
  op_id: string;
  kind: OperationKind;
  persona_id: string;
  /** Conversation turn that produced this op — audit linkage. */
  turn_id: string;
  audit_trace_id: string;
  /**
   * Op parameters. For partner-facing ops these MUST carry `alias` (never the
   * civil name) and `medical_alerts` — the engine verifies both. [FR5.1]
   */
  params: {
    amount_usd?: number;
    currency_pair?: string;
    partner?: string;
    alias?: string | null;
    medical_alerts?: unknown[];
    details?: string;
    [key: string]: unknown;
  };
}

/** Everything the gateway needs — assembled by the orchestrator from governed sources only. */
export interface PolicyContext {
  persona: PersonaProfile;
  /** Governed metric values resolved via the SemanticLayer — keyed by metric name. [FR4.1] */
  metrics: Record<GovernedMetricName, number>;
  /** Institution dimension of the registo corrente — additive in the
   * verify_request (C3); present whenever the call runs under a registo. [BR2.3] */
  institution?: RegistoContext;
  conversation_summary?: string;
}

export type Verdict = "Allow" | "Deny" | "Transbordo";

export interface PolicyEvaluation {
  /** Formal rule id (RULE-*) — extracted from a corporate policy clause. */
  policy_id: string;
  /** Clause provenance, e.g. "POL-PRIV-002 §2.1". [FR5.6] */
  source_clause?: string;
  /**
   * Governance status of the source document, as parsed from its header
   * (e.g. "Verified", "Draft"). Only rules extracted from "Verified" docs are
   * enforced — this field reports the real parsed value, never assumed. [R-06]
   */
  status: string;
  result: "pass" | "fail" | "escalate";
  detail?: string;
}

export interface PolicyDecision {
  verdict: Verdict;
  /** Rule that produced a Deny/Transbordo, when applicable. */
  policy_id?: string;
  /** Corporate clause the blocking rule was extracted from. [FR5.6] */
  source_clause?: string;
  denial_reason?: string;
  evaluated: PolicyEvaluation[];
}

export interface PolicyGateway {
  /**
   * Verify an operation BEFORE it executes. Contract: Allow | Deny | Transbordo.
   * Fail-closed: any internal error, timeout or inconclusive result MUST
   * resolve to Transbordo, never Allow. [FR5, FR5.4]
   */
  verify(op: Operation, ctx: PolicyContext): Promise<PolicyDecision>;
  /**
   * Invoke a tool THROUGH the gateway — the policy engine authorizes the
   * tools/call before the target runs. Present on real gateways only; the
   * governed context-write ops (recordPolicyDenial, recordClientMemory) ride
   * this path so no write ever bypasses policy. [BR6.2]
   */
  callGatewayOp?(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}
