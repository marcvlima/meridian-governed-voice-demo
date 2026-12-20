import { describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runRoteiro } from "../src/orchestrator/roteiro.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import { LocalPolicyEngine } from "../src/policy/localPolicyEngine.js";
import { tmpAuditDir } from "./helpers.js";

const ORDER = [
  "ontology",
  "institution_data",
  "semantic_layer",
  "common_policies",
  "travelNotice",
  "fxQuoteExecute",
  "loungeBooking",
  "transferBooking",
  "exclusiveReservation",
];

function run(registros: string[] = ["P-001"]) {
  const orch = new Orchestrator({
    semantic: new LocalSemanticLayer(),
    gateway: new LocalPolicyEngine(),
    auditDir: tmpAuditDir(),
  });
  return runRoteiro({
    orchestrator: orch,
    semantic: new LocalSemanticLayer(),
    registros,
  });
}

describe("Roteiro — institution-service demo script [FR1, FR2, FR3]", () => {
  it("runs the ordered script for both registos with zero errors and selective policy", async () => {
    const r = await run();
    expect(r.registros).toHaveLength(2);
    for (const reg of r.registros) {
      expect(reg.steps.map((s) => s.step)).toEqual(ORDER);
    }
    expect(r.errors).toBe(0);
    expect(r.divergent).toBe(true);
    expect(r.passed).toBe(true);
  });

  it("bank registo executes; card-company registo diverges via existing rules", async () => {
    const r = await run();
    const bank = r.registros[0]!;
    const card = r.registros[1]!;
    expect(bank.institution_role).toBe("bank");
    expect(card.institution_role).toBe("card_company");
    const status = (reg: typeof bank, step: string) =>
      reg.steps.find((s) => s.step === step)!.status;
    // Same operation, different verdict — selective policy shown. [FR2.2]
    expect(status(bank, "fxQuoteExecute")).toBe("executed");
    expect(status(card, "fxQuoteExecute")).toBe("transbordo"); // BR3.1: card has no fx_authority_limit_usd
    // Same client both sides — MCB quota is equal across registos, so
    // exclusiveReservation executes in both; only fx diverges (BR3.1).
    expect(status(bank, "exclusiveReservation")).toBe("executed");
    expect(status(card, "exclusiveReservation")).toBe("executed");
    // Ops without a differing rule stay executed in both.
    expect(status(bank, "travelNotice")).toBe("executed");
    expect(status(card, "travelNotice")).toBe("executed");
    expect(status(bank, "loungeBooking")).toBe("executed");
    expect(status(card, "loungeBooking")).toBe("executed");
    expect(status(bank, "transferBooking")).toBe("executed");
    expect(status(card, "transferBooking")).toBe("executed");
  });

  it("a missing registo fails before the run starts [BR1.1]", async () => {
    await expect(run(["P-999"])).rejects.toThrow(/unknown registo 'P-999'/);
  });

  it("registos resolve by client_ref into both institutions of the same client [BR1.1]", async () => {
    const r = await run(["P-001"]);
    expect(r.registros).toHaveLength(2);
    expect(r.registros[0]!.persona_id).toBe("P-001");
    expect(r.registros[1]!.persona_id).toBe("P-001");
    expect(r.registros[0]!.institution_id).not.toBe(r.registros[1]!.institution_id);
  });

  it("registos resolve by institution_id too", async () => {
    const r = await run(["inst-meridian-bank"]);
    expect(r.registros).toHaveLength(1);
    expect(r.registros[0]!.institution_role).toBe("bank");
    expect(r.errors).toBe(0);
  });

  it("duration_ms and aborted_at are reported [NFR1.16, BR4.2]", async () => {
    const r = await run(["P-001"]);
    expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    expect(r.aborted_at).toBeNull();
  });
});
