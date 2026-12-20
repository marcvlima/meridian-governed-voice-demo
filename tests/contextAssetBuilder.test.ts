import { describe, expect, it } from "vitest";
import { flagship } from "./helpers.js";
import { InstitutionRegistry } from "../src/institutions/institutionRegistry.js";
import { InstitutionDataNormalizer } from "../src/institutions/institutionDataNormalizer.js";
import type { NormalizedRecord } from "../src/institutions/types.js";
import { loadOntology } from "../src/semantic/ontology.js";
import { buildAssets } from "../src/provision/contextAssetBuilder.js";

const persona = flagship();
const ontology = loadOntology();
const institutions = new InstitutionRegistry().list();
const normalizer = new InstitutionDataNormalizer();
const records = institutions.map((i) => normalizer.load(i).record);

const seed = { op_id: "provision-test", detail: "test seed" };

function record(partial: Partial<NormalizedRecord>): NormalizedRecord {
  return {
    record_id: "rec-t",
    institution_ref: "inst-t",
    source_format: "t.v1",
    client_ref: persona.persona_id,
    common_payload: { accounts: [], tier: null, edges: [] },
    extracted_at: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

describe("ContextAssetBuilder [FR2.1, FR4.1]", () => {
  it("emits persona, account, edge, ledger and metric assets", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const kinds = new Set(assets.map((a) => a.kind));
    for (const k of ["persona", "account", "edge", "ledger_entry", "metric_declaration"]) {
      expect(kinds.has(k as never)).toBe(true);
    }
  });

  it("persona asset carries the complete profile + merged private_tier [BR1.4]", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const pa = assets.find((a) => a.kind === "persona")!;
    expect(pa.table_ref).toBe("meridian-personas");
    expect(pa.asset_id).toBe(`persona:${persona.persona_id}`);
    expect(pa.payload["display_name"]).toBe(persona.display_name);
    expect(pa.payload["civil_name"]).toBe(persona.civil_name);
    expect(pa.payload["private_tier"]).toEqual({
      tier_id: "tier-p-001",
      annual_mcb_quota: 5,
      goodwill_budget_annual_usd: 500000,
    });
  });

  it("extracts never override profile fields — the ficha is authoritative [BR1.4]", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const pa = assets.find((a) => a.kind === "persona")!;
    expect(pa.payload["alias"]).toBe(persona.alias);
    expect(pa.payload["fx_authority_limit_usd"]).toBe(persona.fx_authority_limit_usd);
  });

  it("emits one account asset per account with the C2 payload", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const accounts = assets.filter((a) => a.kind === "account");
    const total = records.reduce(
      (n, r) => n + r.common_payload.accounts.length,
      0,
    );
    expect(accounts).toHaveLength(total);
    const d0 = accounts.find(
      (a) => a.payload["account_id"] === "ACC-P001-D0",
    )!;
    expect(d0.table_ref).toBe("meridian-accounts");
    expect(d0.payload).toMatchObject({ balance_usd: 2500000, settlement: "D+0" });
    expect(d0.source_ref).toMatch(/^record:/);
  });

  it("groups edge assets by src with the C2 payload {src, edges}", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const edges = assets.filter((a) => a.kind === "edge");
    const srcs = new Set(edges.map((a) => a.payload["src"]));
    expect(srcs.has("inst-aurora-card")).toBe(true);
    for (const e of edges) {
      expect(e.table_ref).toBe("meridian-context-edges");
      expect(Array.isArray(e.payload["edges"])).toBe(true);
    }
  });

  it("ledger seed writes the exact C2 shape {persona_id, kind, op_id, detail} [BR4.1]", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const led = assets.find((a) => a.kind === "ledger_entry")!;
    expect(led.table_ref).toBe("meridian-ledger");
    expect(led.payload).toEqual({
      persona_id: persona.persona_id,
      kind: "context_seed",
      op_id: "provision-test",
      detail: "test seed",
    });
  });

  it("emits a metric_declaration per ontology metric (no table)", () => {
    const assets = buildAssets({ persona, records, ontology, ledgerSeed: seed });
    const metrics = assets.filter((a) => a.kind === "metric_declaration");
    expect(metrics).toHaveLength(ontology.metrics.length);
    for (const m of metrics) {
      expect(m.table_ref).toBeNull();
      expect(m.source_ref).toBe(`ontology:${ontology.ontology_id}`);
    }
  });

  it("bank tier wins the merge when both records declare one [BR1.4]", () => {
    const tiered = [
      record({ institution_ref: "inst-meridian-bank", common_payload: { accounts: [{ account_id: "A", balance_usd: 1, settlement: "D+0" }], tier: { tier_id: "bank-t", annual_mcb_quota: 9, goodwill_budget_annual_usd: 9 }, edges: [] } }),
      record({ institution_ref: "inst-aurora-card", common_payload: { accounts: [], tier: { tier_id: "card-t", annual_mcb_quota: 1, goodwill_budget_annual_usd: 1 }, edges: [] } }),
    ];
    const insts = [
      { institution_id: "inst-meridian-bank", role: "bank" as const, client_ref: persona.persona_id, display_name: "B", extract_ref: "x", mapping_ref: "y" },
      { institution_id: "inst-aurora-card", role: "card_company" as const, client_ref: persona.persona_id, display_name: "C", extract_ref: "x", mapping_ref: "y" },
    ];
    const assets = buildAssets({ persona, records: tiered, institutions: insts, ontology, ledgerSeed: seed });
    const pa = assets.find((a) => a.kind === "persona")!;
    expect(pa.payload["private_tier"]).toMatchObject({ tier_id: "bank-t" });
  });

  it("divergent client_refs abort with client_ref_diverged [BR1.4]", () => {
    const bad = [records[0]!, { ...records[1]!, client_ref: "P-999" }];
    expect(() =>
      buildAssets({ persona, records: bad, ontology, ledgerSeed: seed }),
    ).toThrow(/client_ref_diverged/);
  });

  it("no D+0 account → metric_source_missing for Liquidez_Imediata_D0 [BR4.3]", () => {
    const noD0 = records.map((r) => ({
      ...r,
      common_payload: {
        ...r.common_payload,
        accounts: r.common_payload.accounts.filter((a) => a.settlement !== "D+0"),
      },
    }));
    expect(() =>
      buildAssets({ persona, records: noD0, ontology, ledgerSeed: seed }),
    ).toThrow(/metric_source_missing.*Liquidez_Imediata_D0/);
  });

  it("no tier anywhere → metric_source_missing for the quota metrics [BR4.3]", () => {
    const noTier = records.map((r) => ({
      ...r,
      common_payload: { ...r.common_payload, tier: null },
    }));
    const personaNoTier = { ...persona };
    delete personaNoTier.private_tier;
    expect(() =>
      buildAssets({ persona: personaNoTier, records: noTier, ontology, ledgerSeed: seed }),
    ).toThrow(/metric_source_missing/);
  });
});
