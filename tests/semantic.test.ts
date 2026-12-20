import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AwsContextAdapter } from "../src/semantic/awsContextAdapter.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import {
  loadOntology,
  OntologyError,
  resolveMetric,
} from "../src/semantic/ontology.js";
import { GOVERNED_METRICS } from "../src/data/types.js";
import { loadPersona } from "../src/data/personaStore.js";

describe("LocalSemanticLayer [FR4, FR4.1, FR4.2]", () => {
  const layer = new LocalSemanticLayer();

  it("serves all three governed metrics", async () => {
    for (const name of GOVERNED_METRICS) {
      const m = await layer.getMetric(name, "P-001");
      expect(typeof m.value).toBe("number");
      expect(m.unit).toBeTruthy();
    }
  });

  it("serves persona context: alias requirement + medical alerts + itinerary", async () => {
    const p = await layer.getPersona("P-001");
    expect(p.requires_alias).toBe(true);
    expect(p.alias).toBe("Aurora");
    expect(p.medical_alerts.length).toBeGreaterThan(0);
    expect(p.itinerary.length).toBeGreaterThan(0);
  });

  it("rejects non-governed metric names (no ad-hoc path)", async () => {
    await expect(
      layer.getMetric("Risk_Score_Inferred" as never, "P-001"),
    ).rejects.toThrow(/not a governed metric/);
  });

  it("serves offers scoped by (operation, institution) — registo does not leak", async () => {
    const bank = { institution_id: "inst-meridian-bank" } as never;
    const card = { institution_id: "inst-aurora-card" } as never;
    const bankFlight = await layer.getOffers("flightBooking", bank);
    expect(bankFlight.map((o) => o.slot)).toContain("cabin_class");
    // The bank's cabin offer must not surface under the card's registo.
    expect(await layer.getOffers("flightBooking", card)).toHaveLength(0);
    expect((await layer.getOffers("travelInsurance", card)).map((o) => o.slot)).toContain("coverage_tier");
  });
});

const CONFIG = {
  agentContextId: "ac-test",
  connectionId: "conn-test",
  region: "us-east-1",
  accountId: "000000000000",
};

function stubClient(rows: Record<string, unknown>[][], statements?: string[]) {
  return {
    executeSql: async (input: {
      query: { sql: { statement: string } };
    }) => {
      statements?.push(input.query.sql.statement);
      const r = rows.shift() ?? [];
      const cols = r.length ? Object.keys(r[0]!).map((name) => ({ name })) : [];
      return {
        columnMetadata: cols,
        rows: r.map((row) => ({
          values: Object.values(row).map((v) =>
            typeof v === "number" ? { doubleValue: v } : { stringValue: String(v) },
          ),
        })),
      };
    },
  };
}

describe("AwsContextAdapter (real AWS Context — stubbed client)", () => {
  it("getMetric issues ExecuteSql against the Glue tables and returns the derived value", async () => {
    const statements: string[] = [];
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ Cota_MoneyCantBuy_Disponivel: 2 }]], statements),
    });
    const m = await adapter.getMetric("Cota_MoneyCantBuy_Disponivel", "P-001");
    expect(m.value).toBe(2);
    // Derived as a correlation — personas × ledger join, never a stored value.
    expect(statements[0]).toContain("meridian_personas");
    expect(statements[0]).toContain("meridian_ledger");
    expect(statements[0]).toContain("persona_id");
  });

  it("getMetrics resolves the whole set in ONE statement — one column per metric", async () => {
    const statements: string[] = [];
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient(
        [[{ Cota_MoneyCantBuy_Disponivel: 2, Saldo_Goodwill_Anual: 42000, Liquidez_Imediata_D0: 50000 }]],
        statements,
      ),
    });
    const ms = await adapter.getMetrics(
      ["Cota_MoneyCantBuy_Disponivel", "Saldo_Goodwill_Anual", "Liquidez_Imediata_D0"],
      "P-001",
    );
    // One ExecuteSql round trip — N metrics ride as scalar-subquery columns.
    expect(statements).toHaveLength(1);
    for (const name of ["Cota_MoneyCantBuy_Disponivel", "Saldo_Goodwill_Anual", "Liquidez_Imediata_D0"]) {
      expect(statements[0]).toContain(`AS "${name}"`);
    }
    expect(statements[0]).toContain("meridian_personas");
    expect(statements[0]).toContain("meridian_ledger");
    expect(statements[0]).toContain("meridian_accounts");
    expect(ms["Cota_MoneyCantBuy_Disponivel"]!.value).toBe(2);
    expect(ms["Saldo_Goodwill_Anual"]!.value).toBe(42000);
    expect(ms["Liquidez_Imediata_D0"]!.value).toBe(50000);
  });

  it("registo-scoped metric filters the institution on accounts + ledger", async () => {
    const statements: string[] = [];
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ Liquidez_Imediata_D0: 0 }]], statements),
    });
    await adapter.getMetric("Liquidez_Imediata_D0", "P-001", {
      institution_id: "inst-meridian-bank",
    } as never);
    expect(statements[0]).toContain("inst-meridian-bank");
    expect(statements[0]).toContain("settlement");
  });

  it("derived metric executes its correlated SQL", async () => {
    const statements: string[] = [];
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ Alcada_FX_Restante_YTD: 250000 }]], statements),
    });
    const m = await adapter.getMetric("Alcada_FX_Restante_YTD", "P-001", {
      institution_id: "inst-meridian-bank",
    } as never);
    expect(m.value).toBe(250000);
    expect(m.unit).toBe("USD");
    expect(statements[0]).toContain("fx_authority_limit_usd");
  });

  it("getPersona validates the profile shape from the doc column", async () => {
    const persona = loadPersona("P-001");
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ doc: JSON.stringify(persona) }]]),
    });
    const p = await adapter.getPersona("P-001");
    expect(p.persona_id).toBe("P-001");
  });

  it("getPersona scopes the alçada to the registo's accounts column", async () => {
    const persona = loadPersona("P-001");
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ doc: JSON.stringify(persona) }], [{ fx: 250000 }]]),
    });
    const p = await adapter.getPersona("P-001", {
      institution_id: "inst-meridian-bank",
    } as never);
    expect(p.fx_authority_limit_usd).toBe(250000);
  });

  it("getOffers reads active rows scoped by (operation, institution)", async () => {
    const statements: string[] = [];
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient(
        [[{
          offer_id: "OFR-1",
          slot: "cabin_class",
          offer_label_en: "Business cabin open",
          offer_label_pt: "Cabine executiva disponível",
        }]],
        statements,
      ),
    });
    const offers = await adapter.getOffers("flightBooking", {
      institution_id: "inst-meridian-bank",
    } as never);
    expect(statements[0]).toContain("meridian_offers");
    expect(statements[0]).toContain("flightBooking");
    expect(statements[0]).toContain("inst-meridian-bank");
    expect(statements[0]).toContain("offer_ativa");
    expect(offers).toHaveLength(1);
    expect(offers[0]!.slot).toBe("cabin_class");
  });

  it("getEdges parses rel_target into rel + label rows", async () => {
    const adapter = new AwsContextAdapter({
      ...CONFIG,
      client: stubClient([[{ rel_target: "HAS_AFFINITY#SkyLounge", label: "SkyLounge" }]]),
    });
    const edges = await adapter.getEdges("P-001");
    expect(edges[0]).toEqual({ rel: "HAS_AFFINITY", label: "SkyLounge" });
  });
});

describe("declarative ontology — meridian-travel-ontology.json", () => {
  it("loads and validates the shipped ontology", () => {
    const onto = loadOntology();
    expect(onto.ontology_id).toBe("meridian-travel-ontology");
    const names = onto.entities.map((e) => e.name);
    for (const e of [
      "Client",
      "PrivateTier",
      "AccountLiquidity",
      "TravelItinerary",
      "PartnerExperience",
      "MedicalRestriction",
      "PrivacyPreference",
    ]) {
      expect(names).toContain(e);
    }
    const rels = new Set(onto.relationships.map((r) => r.name));
    for (const r of [
      "BELONGS_TO",
      "HAS_PRIVACY_RULE",
      "HAS_MEDICAL_RESTRICTION",
      "HAS_AFFINITY",
      "MATCHES_EXPERIENCE",
    ]) {
      expect(rels.has(r)).toBe(true);
    }
  });

  it("resolves every governed metric through the entity/relationship model", () => {
    const onto = loadOntology();
    for (const name of GOVERNED_METRICS) {
      const m = resolveMetric(onto, name);
      expect(m.resolution_path[0]).toBe("Client");
      expect(m.resolution_path[m.resolution_path.length - 1]).toBe(m.entity);
      expect(m.derivation.length).toBeGreaterThan(0);
    }
  });

  it("fail-fast: LocalSemanticLayer refuses to start on an invalid ontology", () => {
    const dir = mkdtempSync(join(tmpdir(), "onto-"));
    const bad = join(dir, "bad-ontology.json");
    writeFileSync(
      bad,
      JSON.stringify({
        ontology_id: "broken",
        entities: [{ name: "Client", key: "persona_id" }],
        relationships: [],
        metrics: [],
      }),
    );
    expect(() => new LocalSemanticLayer(undefined, bad)).toThrow(OntologyError);
    expect(
      () =>
        new AwsContextAdapter({
          agentContextId: "ac-test",
          connectionId: "conn-test",
          region: "us-east-1",
          accountId: "000000000000",
          ontology: bad,
        }),
    ).toThrow(OntologyError);
  });

  it("fail-fast: an ontology missing a governed metric aborts startup", () => {
    const onto = loadOntology();
    const corrupted = {
      ...onto,
      metrics: onto.metrics.filter((m) => m.name !== "Liquidez_Imediata_D0"),
    };
    expect(() => new LocalSemanticLayer(undefined, corrupted)).toThrow(
      /governed metric not declared: Liquidez_Imediata_D0/,
    );
  });
});
