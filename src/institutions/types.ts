/**
 * Institution frontier types — u1-context-assets. [FR2.1]
 *
 * The demo's two institution registos (one bank, one card company) converge
 * on the same persona: the Institution record is the authoritative source of
 * the papel (C1 contract) and carries the paths to its extract fixture and
 * declarative mapping config under data/institutions/.
 */

export type InstitutionRole = "bank" | "card_company";

export const INSTITUTION_ROLES: readonly InstitutionRole[] = [
  "bank",
  "card_company",
];

export interface Institution {
  /** Stable id — the registry key. */
  institution_id: string;
  /** Authoritative role — ∈ {bank, card_company}. [C1] */
  role: InstitutionRole;
  /** PersonaProfile.persona_id this registo converges on. [BR1.2] */
  client_ref: string;
  display_name: string;
  /** Path (relative to the registry dir) of the institution extract fixture. */
  extract_ref: string;
  /** Path (relative to the registry dir) of the declarative mapping config. */
  mapping_ref: string;
}

/** One entry of InstitutionMapping.fields_map — extract field → common form. */
export interface FieldMapping {
  /** Dot-path into the raw extract document, e.g. "cliente.id". */
  source_path: string;
  /** The common-payload field this source feeds. */
  target_field:
    | "client_ref"
    | "source_format"
    | "accounts"
    | "tier"
    | "edges"
    | "fx_authority_limit_usd";
  /** Absent source value fails the normalization when true. [BR1.3] */
  required: boolean;
  /**
   * For object/array-of-object targets: canonical common key → dot-path inside
   * each source item, e.g. { "account_id": "numero" }.
   */
  item_map?: Record<string, string>;
  /** Optional scalar coercion applied to the resolved value. */
  transform?: "identity" | "toNumber" | "toString";
}

/** Declarative institution→common-form mapping config (<id>.mapping.json). */
export interface InstitutionMapping {
  mapping_id: string;
  /** Must equal the owning Institution.institution_id. */
  institution_ref: string;
  version: string;
  fields_map: FieldMapping[];
}

export interface CommonAccount {
  account_id: string;
  balance_usd: number;
  settlement: string;
}

export interface CommonTier {
  tier_id: string;
  annual_mcb_quota: number;
  goodwill_budget_annual_usd: number;
}

export interface CommonEdge {
  from: string;
  rel: string;
  to: string;
}

/** The single shape both instituições normalize to — feeds assets + verify context. */
export interface NormalizedRecord {
  record_id: string;
  institution_ref: string;
  /** Source-shape identifier carried from the extract, e.g. "bank.extract.v1". */
  source_format: string;
  client_ref: string;
  common_payload: {
    accounts: CommonAccount[];
    tier: CommonTier | null;
    edges: CommonEdge[];
    /** Institution-declared FX authority ceiling in USD — absent when unmapped. */
    fx_authority_limit_usd?: number;
  };
  extracted_at: string;
}
