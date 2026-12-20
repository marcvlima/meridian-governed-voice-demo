import { describe, expect, it, vi } from "vitest";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import { LocalPolicyEngine } from "../src/policy/localPolicyEngine.js";
import { tmpAuditDir } from "./helpers.js";

/**
 * Companion gate — a headcount is not an identity: multi-traveler
 * flightBooking/travelInsurance calls are held as needs_info until every
 * traveler is a NAMED person (supplied by the client or confirmed from the
 * persona's registered companions).
 */
function deps() {
  const gateway = new LocalPolicyEngine();
  const orch = new Orchestrator({
    semantic: new LocalSemanticLayer(),
    gateway,
    auditDir: tmpAuditDir(),
  });
  return { gateway, orch };
}

describe("Companion gate — named travelers before booking", () => {
  it("travelers > 1 with no companions → needs_info, verify never called", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const r = await orch.handleToolCall(
      {
        tool: "flightBooking",
        persona_id: "P-002",
        args: {
          origin: "São Paulo",
          destination: "Lisbon",
          departure_date: "2026-02-10",
          travelers: 2,
        },
        detected_intent: "flight for two — companion unnamed",
      },
      orch.newAuditTrace().logger,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(r.status).toBe("needs_info");
    if (r.status === "needs_info") {
      expect(r.missing_fields).toContain("companion_names");
      // P-002 registers Isabela Moreira — the ack names the candidate so the
      // attendant can confirm instead of asking blind.
      expect(r.client_acknowledgement).toContain("Isabela Moreira");
    }
  });

  it("a nameless companion entry (relationship only) → needs_info", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const r = await orch.handleToolCall(
      {
        tool: "flightBooking",
        persona_id: "P-002",
        args: {
          origin: "São Paulo",
          destination: "Lisbon",
          departure_date: "2026-02-10",
          companions: [{ relationship: "girlfriend" }],
        },
        detected_intent: "flight with my girlfriend — name not confirmed",
      },
      orch.newAuditTrace().logger,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(r.status).toBe("needs_info");
    if (r.status === "needs_info") {
      expect(r.missing_fields).toContain("companion_names");
    }
  });

  it("named companions → executes through the governed path", async () => {
    const { orch } = deps();
    const partner = await orch.buildPartnerParams("P-002");
    const r = await orch.handleToolCall(
      {
        tool: "travelInsurance",
        persona_id: "P-002",
        args: {
          partner: "Meridian Travel Shield",
          destination: "Lisbon",
          coverage_start_date: "2026-02-03",
          duration_days: 5,
          amount_usd: 1_200,
          companions: [{ name: "Isabela Moreira", relationship: "girlfriend" }],
          ...partner,
        },
        detected_intent: "travel insurance — companion confirmed by name",
      },
      orch.newAuditTrace().logger,
    );
    expect(r.status).toBe("executed");
  });

  it("travelers = 1 solo → executes — no companion identity needed", async () => {
    const { orch } = deps();
    const partner = await orch.buildPartnerParams("P-001");
    const r = await orch.handleToolCall(
      {
        tool: "flightBooking",
        persona_id: "P-001",
        args: {
          origin: "Geneva",
          destination: "Dubai",
          departure_date: "2026-01-20",
          travelers: 1,
          amount_usd: 2_000,
          ...partner,
        },
        detected_intent: "commercial flight reservation — solo",
      },
      orch.newAuditTrace().logger,
    );
    expect(r.status).toBe("executed");
  });

  it("companions: [] is an explicit solo answer → executes", async () => {
    const { orch } = deps();
    const partner = await orch.buildPartnerParams("P-001");
    const r = await orch.handleToolCall(
      {
        tool: "flightBooking",
        persona_id: "P-001",
        args: {
          origin: "Geneva",
          destination: "Milan",
          departure_date: "2026-01-16",
          companions: [],
          amount_usd: 2_000,
          ...partner,
        },
        detected_intent: "commercial flight reservation — traveling solo",
      },
      orch.newAuditTrace().logger,
    );
    expect(r.status).toBe("executed");
  });

  it("registered companions surface in governed context — the brain reads names to confirm", async () => {
    const { orch } = deps();
    const ctx = await orch.queryGovernedContext(
      "P-003",
      orch.newAuditTrace().logger,
    );
    expect(ctx["registered_companions"]).toEqual([
      { name: "Anders Witt", relationship: "husband" },
    ]);
  });
});
