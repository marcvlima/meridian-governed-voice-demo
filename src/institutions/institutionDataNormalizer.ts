import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ProvisionError } from "../provision/errors.js";
import { DEFAULT_REGISTRY_DIR } from "./institutionRegistry.js";
import type {
  CommonAccount,
  CommonEdge,
  CommonTier,
  FieldMapping,
  Institution,
  InstitutionMapping,
  NormalizedRecord,
} from "./types.js";

/**
 * InstitutionDataNormalizer — turns one institution's raw extract into the
 * common NormalizedRecord shape via its declarative InstitutionMapping. [FR2.1]
 *
 * Fail-closed (BR1.1): missing or malformed extract aborts with a named
 * error — partial data never enters the pipeline. Per BR1.3 a required mapped
 * field absent is an error; an unmapped extract field is ignored and counted.
 */
export interface NormalizeResult {
  record: NormalizedRecord;
  /** Top-level extract fields with no fields_map entry — ignored + counted. [BR1.3, NFR1.15] */
  ignored_fields: string[];
}

const TARGET_FIELDS = new Set([
  "client_ref",
  "source_format",
  "accounts",
  "tier",
  "edges",
  "fx_authority_limit_usd",
]);

/** Resolve a dot-path ("a.b.c") inside a plain JSON document. */
function resolvePath(doc: unknown, path: string): unknown {
  let cur: unknown = doc;
  for (const part of path.split(".")) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function applyTransform(
  value: unknown,
  transform: FieldMapping["transform"],
  at: string,
): unknown {
  switch (transform ?? "identity") {
    case "identity":
      return value;
    case "toString":
      return value === null || value === undefined ? value : String(value);
    case "toNumber": {
      const n = Number(value);
      if (Number.isNaN(n)) {
        throw new ProvisionError(
          "mapping_invalid",
          at,
          `toNumber transform failed on value ${JSON.stringify(value)}`,
        );
      }
      return n;
    }
  }
}

export class InstitutionDataNormalizer {
  constructor(private readonly dir: string = DEFAULT_REGISTRY_DIR) {}

  /** Load + map one institution's extract — throws ProvisionError (fail-closed). */
  load(institution: Institution): NormalizeResult {
    const extract = this.readExtract(institution);
    const mapping = this.readMapping(institution);

    const mappedRoots = new Set(
      mapping.fields_map.map((f) => f.source_path.split(".")[0]!),
    );
    const ignored = Object.keys(extract).filter((k) => !mappedRoots.has(k));

    const payload: NormalizedRecord["common_payload"] = {
      accounts: [],
      tier: null,
      edges: [],
    };
    let client_ref: string | undefined;
    let source_format: string | undefined;

    for (const field of mapping.fields_map) {
      const at = `${institution.mapping_ref} → ${field.target_field}`;
      const raw = resolvePath(extract, field.source_path);
      if (raw === undefined) {
        if (field.required) {
          throw new ProvisionError(
            "mapping_invalid",
            at,
            `required source '${field.source_path}' absent in ${institution.extract_ref}`,
          );
        }
        continue;
      }
      const value = applyTransform(raw, field.transform, at);
      switch (field.target_field) {
        case "client_ref":
          client_ref = String(value);
          break;
        case "source_format":
          source_format = String(value);
          break;
        case "accounts":
          payload.accounts = this.mapItems<CommonAccount>(
            value,
            field,
            at,
            ["account_id", "balance_usd", "settlement"],
          );
          break;
        case "edges":
          payload.edges = this.mapItems<CommonEdge>(value, field, at, [
            "from",
            "rel",
            "to",
          ]);
          break;
        case "tier":
          payload.tier = this.mapObject<CommonTier>(value, field, at, [
            "tier_id",
            "annual_mcb_quota",
            "goodwill_budget_annual_usd",
          ]);
          break;
        case "fx_authority_limit_usd": {
          const limit = Number(value);
          if (Number.isNaN(limit)) {
            throw new ProvisionError(
              "mapping_invalid",
              at,
              `target 'fx_authority_limit_usd' expects a number at '${field.source_path}'`,
            );
          }
          payload.fx_authority_limit_usd = limit;
          break;
        }
      }
    }

    if (!client_ref) {
      throw new ProvisionError(
        "mapping_invalid",
        institution.mapping_ref,
        "no fields_map entry resolved client_ref",
      );
    }
    if (!source_format) {
      throw new ProvisionError(
        "mapping_invalid",
        institution.mapping_ref,
        "no fields_map entry resolved source_format",
      );
    }

    return {
      record: {
        record_id: `${institution.institution_id}:${mapping.version}`,
        institution_ref: institution.institution_id,
        source_format,
        client_ref,
        common_payload: payload,
        extracted_at: new Date().toISOString(),
      },
      ignored_fields: ignored,
    };
  }

  private readExtract(institution: Institution): Record<string, unknown> {
    const path = join(this.dir, institution.extract_ref);
    if (!existsSync(path)) {
      throw new ProvisionError(
        "extract_missing",
        path,
        `extract for institution '${institution.institution_id}' not found`,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      throw new ProvisionError(
        "extract_missing",
        path,
        `malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new ProvisionError(
        "extract_missing",
        path,
        "extract must be a JSON object",
      );
    }
    return raw as Record<string, unknown>;
  }

  private readMapping(institution: Institution): InstitutionMapping {
    const path = join(this.dir, institution.mapping_ref);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      throw new ProvisionError(
        "mapping_invalid",
        path,
        `cannot load mapping: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const m = raw as Partial<InstitutionMapping>;
    if (!m || typeof m !== "object" || !Array.isArray(m.fields_map)) {
      throw new ProvisionError(
        "mapping_invalid",
        path,
        "mapping must declare a fields_map array",
      );
    }
    if (m.institution_ref !== institution.institution_id) {
      throw new ProvisionError(
        "mapping_invalid",
        path,
        `institution_ref '${String(m.institution_ref)}' does not match '${institution.institution_id}'`,
      );
    }
    for (const f of m.fields_map) {
      if (!f || typeof f.source_path !== "string" || !TARGET_FIELDS.has(f.target_field)) {
        throw new ProvisionError(
          "mapping_invalid",
          path,
          `bad fields_map entry: ${JSON.stringify(f)}`,
        );
      }
      if (typeof f.required !== "boolean") {
        throw new ProvisionError(
          "mapping_invalid",
          path,
          `fields_map entry '${f.source_path}' missing boolean 'required'`,
        );
      }
    }
    if (typeof m.version !== "string" || !m.version) {
      throw new ProvisionError("mapping_invalid", path, "missing version");
    }
    return m as InstitutionMapping;
  }

  /** Map an array of source objects to canonical items via item_map. */
  private mapItems<T>(
    value: unknown,
    field: FieldMapping,
    at: string,
    requiredKeys: string[],
  ): T[] {
    if (!Array.isArray(value)) {
      throw new ProvisionError(
        "mapping_invalid",
        at,
        `target '${field.target_field}' expects an array at '${field.source_path}'`,
      );
    }
    return value.map((item) => this.mapObject<T>(item, field, at, requiredKeys));
  }

  private mapObject<T>(
    item: unknown,
    field: FieldMapping,
    at: string,
    requiredKeys: string[],
  ): T {
    if (typeof item !== "object" || item === null) {
      throw new ProvisionError(
        "mapping_invalid",
        at,
        `target '${field.target_field}' expects objects, got ${JSON.stringify(item)}`,
      );
    }
    const out: Record<string, unknown> = field.item_map
      ? Object.fromEntries(
          Object.entries(field.item_map).map(([canonical, srcPath]) => [
            canonical,
            resolvePath(item, srcPath),
          ]),
        )
      : { ...(item as Record<string, unknown>) };
    for (const key of requiredKeys) {
      if (out[key] === undefined) {
        throw new ProvisionError(
          "mapping_invalid",
          at,
          `target '${field.target_field}' item missing '${key}' (item_map ${JSON.stringify(field.item_map ?? null)})`,
        );
      }
    }
    return out as T;
  }
}
