import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InstitutionRegistry } from "../src/institutions/institutionRegistry.js";
import { InstitutionDataNormalizer } from "../src/institutions/institutionDataNormalizer.js";
import type { Institution } from "../src/institutions/types.js";

const normalizer = new InstitutionDataNormalizer();
const institutions = new InstitutionRegistry().list();
const bank = institutions.find((i) => i.role === "bank")!;
const card = institutions.find((i) => i.role === "card_company")!;

function tmpInstitution(
  files: Record<string, string>,
  overrides: Partial<Institution> = {},
): { dir: string; institution: Institution } {
  const dir = mkdtempSync(join(tmpdir(), "meridian-norm-"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return {
    dir,
    institution: {
      institution_id: "inst-t",
      role: "bank",
      client_ref: "P-001",
      display_name: "T",
      extract_ref: "e.json",
      mapping_ref: "m.json",
      ...overrides,
    },
  };
}

const GOOD_MAPPING = {
  mapping_id: "m",
  institution_ref: "inst-t",
  version: "1.0",
  fields_map: [
    { source_path: "fmt", target_field: "source_format", required: true },
    { source_path: "ref", target_field: "client_ref", required: true },
    {
      source_path: "accs",
      target_field: "accounts",
      required: true,
      item_map: { account_id: "id", balance_usd: "bal", settlement: "stl" },
    },
  ],
};

describe("InstitutionDataNormalizer [FR2.1]", () => {
  it("normalizes the bank extract into the common shape", () => {
    const { record } = normalizer.load(bank);
    expect(record.institution_ref).toBe("inst-meridian-bank");
    expect(record.source_format).toBe("bank.extract.v1");
    expect(record.client_ref).toBe("P-001");
    expect(record.record_id).toBe("inst-meridian-bank:1.0");
  });

  it("maps bank accounts via item_map (numero→account_id)", () => {
    const { record } = normalizer.load(bank);
    const accounts = record.common_payload.accounts;
    expect(accounts.length).toBeGreaterThanOrEqual(2);
    expect(accounts[0]).toMatchObject({
      account_id: "ACC-P001-D0",
      balance_usd: 2500000,
      settlement: "D+0",
    });
  });

  it("maps the bank tier via item_map (nivel→tier)", () => {
    const { record } = normalizer.load(bank);
    expect(record.common_payload.tier).toEqual({
      tier_id: "tier-p-001",
      annual_mcb_quota: 5,
      goodwill_budget_annual_usd: 500000,
    });
  });

  it("maps bank edges via item_map (origem/tipo/destino → from/rel/to)", () => {
    const { record } = normalizer.load(bank);
    const edge = record.common_payload.edges[0]!;
    expect(edge).toMatchObject({ from: "inst-meridian-bank", rel: "SERVES" });
  });

  it("normalizes the card-company extract — a different source shape", () => {
    const { record } = normalizer.load(card);
    expect(record.source_format).toBe("cardco.extract.v2");
    expect(record.client_ref).toBe("P-001");
    expect(record.common_payload.edges.length).toBeGreaterThanOrEqual(3);
    expect(record.common_payload.tier?.tier_id).toBe("tier-p-001");
  });

  it("counts unmapped extra extract fields [BR1.3]", () => {
    const { ignored_fields } = normalizer.load(bank);
    expect(ignored_fields.length).toBeGreaterThanOrEqual(1);
    expect(ignored_fields).not.toContain("contas");
  });

  it("extract_missing when the extract file is absent [BR1.1]", () => {
    const { dir, institution } = tmpInstitution({ "m.json": JSON.stringify(GOOD_MAPPING) });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /extract_missing/,
    );
  });

  it("extract_missing on malformed JSON [BR1.1]", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": "{not json",
      "m.json": JSON.stringify(GOOD_MAPPING),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /extract_missing.*malformed/,
    );
  });

  it("mapping_invalid when a required field is absent from the extract [BR1.3]", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({ fmt: "x", accs: [] }),
      "m.json": JSON.stringify(GOOD_MAPPING),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /mapping_invalid.*ref/,
    );
  });

  it("mapping_invalid when the mapping's institution_ref mismatches", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({ fmt: "x", ref: "P-001", accs: [] }),
      "m.json": JSON.stringify({ ...GOOD_MAPPING, institution_ref: "inst-other" }),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /mapping_invalid.*inst-other/,
    );
  });

  it("mapping_invalid on a bad target_field", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({ fmt: "x", ref: "P-001" }),
      "m.json": JSON.stringify({
        ...GOOD_MAPPING,
        fields_map: [
          { source_path: "ref", target_field: "bogus", required: true },
        ],
      }),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /mapping_invalid.*fields_map/,
    );
  });

  it("mapping_invalid when an item_map misses a canonical key", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({
        fmt: "x",
        ref: "P-001",
        accs: [{ id: "A1", stl: "D+0" }],
      }),
      "m.json": JSON.stringify(GOOD_MAPPING),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /mapping_invalid.*balance_usd/,
    );
  });

  it("non-array source for an array target fails mapping_invalid", () => {
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({ fmt: "x", ref: "P-001", accs: { nope: 1 } }),
      "m.json": JSON.stringify(GOOD_MAPPING),
    });
    expect(() => new InstitutionDataNormalizer(dir).load(institution)).toThrow(
      /mapping_invalid.*array/,
    );
  });

  it("non-required absent source is skipped silently", () => {
    const mapping = {
      ...GOOD_MAPPING,
      fields_map: [
        ...GOOD_MAPPING.fields_map,
        { source_path: "optional.thing", target_field: "edges", required: false },
      ],
    };
    const { dir, institution } = tmpInstitution({
      "e.json": JSON.stringify({ fmt: "x", ref: "P-001", accs: [{ id: "A", bal: 1, stl: "D+0" }] }),
      "m.json": JSON.stringify(mapping),
    });
    const { record } = new InstitutionDataNormalizer(dir).load(institution);
    expect(record.common_payload.edges).toEqual([]);
    expect(record.client_ref).toBe("P-001");
  });
});
