/**
 * ProvisionError — every provisioning failure carries a stable, greppable
 * identifier plus the resource involved, printed by the command's structured
 * report. Never a bare stack. [NFR1.13]
 *
 * Stable error-id catalog (NFR1.13 + this unit's additions):
 *   registry_invalid · extract_missing · mapping_invalid · client_ref_diverged
 *   ontology_invalid · corpus_doc_invalid · rule_unclassified · cedar_invalid
 *   metric_source_missing · account_collision · endpoint_write_failed
 *   greenlight_provision_failed · greenlight_inconclusive
 *   credentials_missing · provision_failed
 */
export class ProvisionError extends Error {
  constructor(
    /** Stable error id, e.g. "extract_missing", "registry_invalid". */
    readonly errorId: string,
    /** The resource involved — file, table, endpoint or rule. */
    readonly resource: string,
    detail: string,
  ) {
    super(`${errorId}: ${resource}: ${detail}`);
    this.name = "ProvisionError";
  }
}
