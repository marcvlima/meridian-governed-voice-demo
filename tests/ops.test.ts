import { describe, expect, it } from "vitest";
import { OpBlockedError, OPS_REGISTRY } from "../src/ops/operations.js";
import type { OperationKind, PolicyDecision } from "../src/policy/types.js";
import { flagship, makeOp } from "./helpers.js";

const allow: PolicyDecision = { verdict: "Allow", evaluated: [] };
const deny: PolicyDecision = { verdict: "Deny", evaluated: [], denial_reason: "x" };
const transbordo: PolicyDecision = { verdict: "Transbordo", evaluated: [] };

const KINDS: OperationKind[] = [
  "travelNotice",
  "fxQuoteExecute",
  "loungeBooking",
  "transferBooking",
  "exclusiveReservation",
];

describe("mocked ops layer [FR6]", () => {
  it.each(KINDS)("executes %s on Allow and returns a realistic receipt", (kind) => {
    const persona = flagship();
    const op = makeOp(kind, persona, {
      amount_usd: kind === "fxQuoteExecute" ? 100_000 : 60_000,
      currency_pair: "USD/EUR",
      cities: ["Geneva"],
    });
    const receipt = OPS_REGISTRY[kind](op, allow);
    expect(receipt.status).toBe("executed");
    expect(receipt.receipt_id).toMatch(/^RCP-/);
    expect(receipt.summary).toBeTruthy();
  });

  it.each(KINDS)("%s refuses execution without Allow [FR5.2, NFR3]", (kind) => {
    const persona = flagship();
    const op = makeOp(kind, persona);
    expect(() => OPS_REGISTRY[kind](op, deny)).toThrow(OpBlockedError);
    expect(() => OPS_REGISTRY[kind](op, transbordo)).toThrow(OpBlockedError);
  });

  it("partner-facing receipts carry the alias, never the civil name [invariant]", () => {
    const persona = flagship();
    for (const kind of ["loungeBooking", "transferBooking", "exclusiveReservation"] as const) {
      const op = makeOp(kind, persona);
      const receipt = OPS_REGISTRY[kind](op, allow);
      expect(JSON.stringify(receipt)).toContain(persona.alias);
      expect(JSON.stringify(receipt)).not.toContain(persona.civil_name);
    }
  });
});
