import { describe, expect, it } from "vitest";
import { loadPersona, loadPersonas } from "../src/data/personaStore.js";
import { GOVERNED_METRICS } from "../src/data/types.js";

describe("fictitious persona dataset [FR9]", () => {
  it("loads 5 schema-valid personas", () => {
    const personas = loadPersonas();
    expect(personas).toHaveLength(5);
    for (const p of personas) {
      expect(p.persona_id).toMatch(/^P-\d{3}$/);
      for (const m of GOVERNED_METRICS) {
        expect(typeof p.metrics[m].value).toBe("number");
        expect(p.metrics[m].unit).toBeTruthy();
      }
    }
  });

  it("flagship persona: alias enforced, severe allergy, high D+0 liquidity, active quotas", () => {
    const p = loadPersona("P-001");
    expect(p.requires_alias).toBe(true);
    expect(p.alias).toBe("Aurora");
    expect(p.civil_name).not.toBe(p.alias);
    expect(p.medical_alerts.some((a) => a.severity === "severe")).toBe(true);
    expect(p.metrics.Liquidez_Imediata_D0.value).toBeGreaterThan(1_000_000);
    expect(p.metrics.Cota_MoneyCantBuy_Disponivel.value).toBeGreaterThan(0);
    expect(p.metrics.Saldo_Goodwill_Anual.value).toBeGreaterThan(0);
    expect(p.itinerary.length).toBeGreaterThan(0);
  });

  it("edge cases cover: zeroed MCB quota, insufficient goodwill, no alias requirement", () => {
    const personas = loadPersonas();
    expect(personas.some((p) => p.metrics.Cota_MoneyCantBuy_Disponivel.value === 0)).toBe(true);
    expect(personas.some((p) => p.metrics.Saldo_Goodwill_Anual.value < 10_000)).toBe(true);
    expect(personas.some((p) => !p.requires_alias)).toBe(true);
  });
});
