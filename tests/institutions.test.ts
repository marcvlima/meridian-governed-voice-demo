import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InstitutionRegistry } from "../src/institutions/institutionRegistry.js";
import type { Institution } from "../src/institutions/types.js";

const BASE: Institution = {
  institution_id: "inst-meridian-bank",
  role: "bank",
  client_ref: "P-001",
  display_name: "Meridian Private Bank",
  extract_ref: "bank.extract.json",
  mapping_ref: "bank.mapping.json",
};

const CARD: Institution = {
  ...BASE,
  institution_id: "inst-aurora-card",
  role: "card_company",
  extract_ref: "card_company.extract.json",
  mapping_ref: "card_company.mapping.json",
};

function tmpRegistry(entries: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-reg-"));
  writeFileSync(
    join(dir, "registry.json"),
    JSON.stringify({ institutions: entries }),
  );
  return dir;
}

describe("InstitutionRegistry [FR2.1]", () => {
  it("lists exactly two registos", () => {
    const institutions = new InstitutionRegistry().list();
    expect(institutions).toHaveLength(2);
  });

  it("contains exactly one bank and one card_company [BR1.5]", () => {
    const roles = new InstitutionRegistry()
      .list()
      .map((i) => i.role)
      .sort();
    expect(roles).toEqual(["bank", "card_company"]);
  });

  it("both registos converge on the same persona [BR1.4]", () => {
    const refs = new InstitutionRegistry().list().map((i) => i.client_ref);
    expect(new Set(refs).size).toBe(1);
    expect(refs[0]).toBe("P-001");
  });

  it("get() returns the named institution", () => {
    const inst = new InstitutionRegistry().get("inst-meridian-bank");
    expect(inst.role).toBe("bank");
    expect(inst.extract_ref).toBe("bank.extract.json");
  });

  it("get() throws registry_invalid for an unknown id", () => {
    expect(() => new InstitutionRegistry().get("inst-nope")).toThrow(
      /registry_invalid.*inst-nope/,
    );
  });

  it("rejects a missing registry file", () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-empty-"));
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid/,
    );
  });

  it("rejects an invalid role [BR1.2]", () => {
    const dir = tmpRegistry([
      { ...BASE, role: "broker" },
      CARD,
    ]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid.*broker/,
    );
  });

  it("rejects a client_ref that resolves to no persona [BR1.2]", () => {
    const dir = tmpRegistry([
      { ...BASE, client_ref: "P-999" },
      CARD,
    ]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid.*P-999/,
    );
  });

  it("rejects a missing extract_ref [BR1.2]", () => {
    const dir = tmpRegistry([{ ...BASE, extract_ref: "" }, CARD]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid.*extract_ref/,
    );
  });

  it("rejects a duplicated role — two banks [BR1.5]", () => {
    const dir = tmpRegistry([
      BASE,
      { ...BASE, institution_id: "inst-other-bank" },
    ]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid.*'bank'/,
    );
  });

  it("rejects a missing role — bank + extra bank replaces card [BR1.5]", () => {
    const dir = tmpRegistry([BASE, { ...CARD, role: "bank" }]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid/,
    );
  });

  it("rejects a duplicate institution_id [BR1.5]", () => {
    const dir = tmpRegistry([BASE, { ...CARD, institution_id: BASE.institution_id }]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /duplicate institution_id/,
    );
  });

  it("rejects a third registo beyond the two papéis [BR1.5]", () => {
    const dir = tmpRegistry([BASE, CARD, { ...CARD, institution_id: "inst-third" }]);
    expect(() => new InstitutionRegistry(dir).list()).toThrow(
      /registry_invalid/,
    );
  });
});
