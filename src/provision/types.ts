/**
 * Provisioning types — the ContextAsset unit of publishable lastro plus the
 * summary the provision command reports. Table refs conform to contract C2
 * (DynamoDB tables behind the AWS Context API GW). [FR2.1, FR4.1, NFR1.12]
 */

export type AssetKind =
  | "persona"
  | "edge"
  | "account"
  | "ledger_entry"
  | "metric_declaration"
  | "policy";

export type ContextTable =
  | "meridian-personas"
  | "meridian-context-edges"
  | "meridian-accounts"
  | "meridian-ledger";

export interface ContextAsset {
  asset_id: string;
  kind: AssetKind;
  /** null for kinds resolved outside DynamoDB (metric_declaration, policy). */
  table_ref: ContextTable | null;
  /**
   * Provenance — e.g. "record:<record_id>", "personaStore:<persona_id>",
   * "ontology:<id>", "rule:<rule_id>".
   */
  source_ref: string;
  payload: Record<string, unknown>;
}

/** Cedar policy generated from a structural ExtractedRule. [BR3.2, BR3.3] */
export interface CedarPolicy {
  policy_id: string;
  rule_ref: string;
  cedar_text: string;
  source_doc: string;
}

/** Structured report emitted by `npm run provision`. [NFR1.12, NFR1.15] */
export interface ProvisionSummary {
  /** Published item count per DynamoDB table (all four keys, zero-filled). */
  tables: Record<ContextTable, number>;
  /** Asset counts grouped by provenance source_ref. */
  assets_by_source: Record<string, number>;
  cedar_generated: number;
  cedar_loaded: number;
  /** Normative clauses refused because their document is not Verified. [BR3.1] */
  clauses_refused: number;
  /** doc_ids of the refused clauses — auditável. [NFR1.12] */
  clauses_refused_docs: string[];
  /** Extract fields ignored by the mappings. [BR1.3] */
  fields_ignored: number;
  /** Smoke-verify verdict, or null when no gateway was provided. [NFR2.4] */
  verify_verdict: string | null;
  duration_ms: number;
}
