import type { Operation, OperationKind, PolicyDecision } from "../policy/types.js";

/**
 * Mocked downstream business operations. [FR6]
 *
 * Every op is a pure function that REFUSES to execute unless the gateway
 * decision for this exact op_id is `Allow`. [FR5.2, NFR3]
 */

export interface OpReceipt {
  op_id: string;
  kind: OperationKind;
  status: "executed";
  receipt_id: string;
  summary: string;
  payload: Record<string, unknown>;
}

export class OpBlockedError extends Error {
  constructor(opId: string, verdict: string) {
    super(`operation ${opId} refused: gateway verdict is '${verdict}', not 'Allow'`);
    this.name = "OpBlockedError";
  }
}

function requireAllow(op: Operation, decision: PolicyDecision): void {
  if (decision.verdict !== "Allow") {
    throw new OpBlockedError(op.op_id, decision.verdict);
  }
}

function receiptId(op: Operation): string {
  return `RCP-${op.op_id}`;
}

/** Travel notice / card-limit release ahead of the itinerary. */
export function travelNotice(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  const cities = (op.params.cities as string[] | undefined) ?? [];
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Travel notice registered${cities.length ? ` for ${cities.join(", ")}` : ""}; card limit released for itinerary window`,
    payload: { cities, card_limit_released: true },
  };
}

/** FX quote + execution within the client alçada. */
export function fxQuoteExecute(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  const amount = op.params.amount_usd ?? 0;
  const pair = op.params.currency_pair ?? "USD/EUR";
  const rate = 0.92; // mocked quote
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `FX executed: ${pair} ${amount} USD @ ${rate}`,
    payload: { currency_pair: pair, amount_usd: amount, rate, counter_amount: amount * rate },
  };
}

/** VIP lounge booking — partner-facing (alias + medical alerts propagate). */
export function loungeBooking(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `VIP lounge booked for alias '${op.params.alias}' at ${op.params.partner ?? "partner lounge"}`,
    payload: {
      partner: op.params.partner,
      alias: op.params.alias,
      medical_alerts_propagated: (op.params.medical_alerts as unknown[] | undefined)?.length ?? 0,
    },
  };
}

/** Ground transfer booking — partner-facing. */
export function transferBooking(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Transfer booked for alias '${op.params.alias}' — ${op.params.details ?? "airport transfer"}`,
    payload: {
      partner: op.params.partner,
      alias: op.params.alias,
      details: op.params.details,
    },
  };
}

/** Exclusive money-can't-buy reservation against the governed goodwill quota. */
export function exclusiveReservation(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Exclusive experience reserved for alias '${op.params.alias}' — ${op.params.details ?? "money-can't-buy experience"}`,
    payload: {
      partner: op.params.partner,
      alias: op.params.alias,
      experience: op.params.details,
      goodwill_debited_usd: op.params.amount_usd ?? 0,
    },
  };
}

/** Travel insurance issuance — partner-facing (insurer receives alias + medical alerts). */
export function travelInsurance(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  const tier = (op.params.coverage_tier as string | undefined) ?? "standard";
  const window =
    op.params.coverage_start_date && op.params.coverage_end_date
      ? `${op.params.coverage_start_date} → ${op.params.coverage_end_date}`
      : op.params.duration_days
        ? `${op.params.duration_days} days from ${op.params.coverage_start_date ?? "departure"}`
        : (op.params.details as string | undefined) ?? "itinerary window";
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Travel insurance issued for alias '${op.params.alias}' — ${tier} coverage for ${op.params.destination ?? "itinerary"}, ${window}`,
    payload: {
      insurer: op.params.partner ?? "Meridian Travel Shield",
      alias: op.params.alias,
      coverage_tier: tier,
      destination: op.params.destination,
      coverage_start_date: op.params.coverage_start_date,
      coverage_end_date: op.params.coverage_end_date,
      duration_days: op.params.duration_days,
      travelers: op.params.travelers ?? 1,
      companions: op.params.companions ?? [],
      details: op.params.details,
      premium_usd: op.params.amount_usd ?? 0,
      medical_alerts_propagated: (op.params.medical_alerts as unknown[] | undefined)?.length ?? 0,
    },
  };
}

/** Flight reservation through the airline partner — slot-complete calls
 * only (origin/destination/date/travelers enforced upstream). [FR6] */
export function flightBooking(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  const p = op.params;
  const route = `${p.origin ?? "?"} → ${p.destination ?? "?"}`;
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Flight reserved for alias '${p.alias ?? "client"}' — ${route}, dep ${p.departure_date ?? "?"}${p.return_date ? ` ret ${p.return_date}` : ""}, ${p.travelers ?? 1} traveler(s)${p.cabin_class ? ` · ${p.cabin_class}` : ""}`,
    payload: {
      route, departure_date: p.departure_date, return_date: p.return_date,
      travelers: p.travelers ?? 1, companions: p.companions ?? [],
      cabin_class: p.cabin_class ?? "business", alias: p.alias,
      medical_alerts: p.medical_alerts ?? [],
    },
  };
}

/** Cancellation of a prior booking — voids a reservation made in error.
 * Internal (not partner-facing): no alias/medical projection; the write-back
 * records a `booking_cancellation` ledger entry, not a debit. [FR6] */
export function cancelBooking(op: Operation, decision: PolicyDecision): OpReceipt {
  requireAllow(op, decision);
  const ref =
    (op.params.booking_ref as string | undefined) ??
    (op.params.ledger_op_id as string | undefined) ??
    (op.params.receipt_id as string | undefined) ??
    "unknown";
  return {
    op_id: op.op_id,
    kind: op.kind,
    status: "executed",
    receipt_id: receiptId(op),
    summary: `Booking ${ref} cancelled for persona ${op.persona_id}`,
    payload: {
      booking_ref: ref,
      cancelled_booking_ref: ref,
      cancelled: true,
    },
  };
}

export const OPS_REGISTRY: Record<
  OperationKind,
  (op: Operation, decision: PolicyDecision) => OpReceipt
> = {
  travelNotice,
  fxQuoteExecute,
  loungeBooking,
  transferBooking,
  exclusiveReservation,
  travelInsurance,
  flightBooking,
  cancelBooking,
};
