import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPersonas } from "../data/personaStore.js";
import { ProvisionError } from "../provision/errors.js";
import {
  INSTITUTION_ROLES,
  type Institution,
  type InstitutionRole,
} from "./types.js";

/**
 * InstitutionRegistry — loads and validates the institution registo set
 * (data/institutions/registry.json). [FR2.1]
 *
 * Per-record validation (BR1.2): valid papel, client_ref resolving to a
 * loadable PersonaProfile, declared extract/mapping paths. Set-level rule
 * (BR1.5): exactly two registos — one bank, one card_company.
 */
export const DEFAULT_REGISTRY_DIR = fileURLToPath(
  new URL("../../data/institutions/", import.meta.url),
);

export class InstitutionRegistry {
  private readonly registryPath: string;

  constructor(
    private readonly dir: string = DEFAULT_REGISTRY_DIR,
    private readonly personasDir?: string,
  ) {
    this.registryPath = join(dir, "registry.json");
  }

  /** The validated registos — throws ProvisionError on any violation. */
  list(): Institution[] {
    const raw = this.readRegistry();
    const institutions = raw.map((entry, i) => this.validateEntry(entry, i));
    this.validateSet(institutions);
    return institutions;
  }

  get(institutionId: string): Institution {
    const found = this.list().find(
      (i) => i.institution_id === institutionId,
    );
    if (!found) {
      throw new ProvisionError(
        "registry_invalid",
        this.registryPath,
        `unknown institution_id: ${institutionId}`,
      );
    }
    return found;
  }

  private readRegistry(): unknown[] {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.registryPath, "utf8"));
    } catch (err) {
      throw new ProvisionError(
        "registry_invalid",
        this.registryPath,
        `cannot load registry: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const entries = (raw as { institutions?: unknown }).institutions;
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new ProvisionError(
        "registry_invalid",
        this.registryPath,
        "registry must declare a non-empty institutions array",
      );
    }
    return entries;
  }

  private validateEntry(entry: unknown, index: number): Institution {
    if (typeof entry !== "object" || entry === null) {
      throw new ProvisionError(
        "registry_invalid",
        this.registryPath,
        `institution #${index} is not an object`,
      );
    }
    const e = entry as Record<string, unknown>;
    const institution_id = e["institution_id"];
    const role = e["role"];
    const client_ref = e["client_ref"];
    const display_name = e["display_name"];
    const extract_ref = e["extract_ref"];
    const mapping_ref = e["mapping_ref"];
    const at = `institutions[${index}]`;
    if (typeof institution_id !== "string" || !institution_id) {
      throw new ProvisionError("registry_invalid", at, "missing institution_id");
    }
    if (
      typeof role !== "string" ||
      !INSTITUTION_ROLES.includes(role as InstitutionRole)
    ) {
      throw new ProvisionError(
        "registry_invalid",
        at,
        `invalid role: ${String(role)} — expected one of ${INSTITUTION_ROLES.join(", ")}`,
      );
    }
    if (typeof client_ref !== "string" || !client_ref) {
      throw new ProvisionError("registry_invalid", at, "missing client_ref");
    }
    if (typeof display_name !== "string" || !display_name) {
      throw new ProvisionError("registry_invalid", at, "missing display_name");
    }
    if (typeof extract_ref !== "string" || !extract_ref) {
      throw new ProvisionError("registry_invalid", at, "missing extract_ref");
    }
    if (typeof mapping_ref !== "string" || !mapping_ref) {
      throw new ProvisionError("registry_invalid", at, "missing mapping_ref");
    }
    // client_ref must resolve to a loadable PersonaProfile. [BR1.2]
    const known = new Set(
      loadPersonas(this.personasDir).map((p) => p.persona_id),
    );
    if (!known.has(client_ref)) {
      throw new ProvisionError(
        "registry_invalid",
        at,
        `client_ref '${client_ref}' does not resolve to a persona`,
      );
    }
    return {
      institution_id,
      role: role as InstitutionRole,
      client_ref,
      display_name,
      extract_ref,
      mapping_ref,
    };
  }

  /** Set-level: exactly one bank and one card_company. [BR1.5] */
  private validateSet(institutions: Institution[]): void {
    const byRole = new Map<InstitutionRole, number>();
    const ids = new Set<string>();
    for (const i of institutions) {
      if (ids.has(i.institution_id)) {
        throw new ProvisionError(
          "registry_invalid",
          this.registryPath,
          `duplicate institution_id: ${i.institution_id}`,
        );
      }
      ids.add(i.institution_id);
      byRole.set(i.role, (byRole.get(i.role) ?? 0) + 1);
    }
    if (institutions.length !== 2) {
      throw new ProvisionError(
        "registry_invalid",
        this.registryPath,
        `registry must contain exactly 2 registos (one bank, one card_company), found ${institutions.length}`,
      );
    }
    for (const role of INSTITUTION_ROLES) {
      const count = byRole.get(role) ?? 0;
      if (count !== 1) {
        throw new ProvisionError(
          "registry_invalid",
          this.registryPath,
          `registry must contain exactly one '${role}' registo, found ${count}`,
        );
      }
    }
  }
}
