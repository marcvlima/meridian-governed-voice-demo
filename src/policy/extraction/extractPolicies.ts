import {
  DEFAULT_CORPUS_DIR,
  parseCorpus,
  type PolicyClause,
} from "./clauseParser.js";
import {
  RULE_TEMPLATES,
  type PolicyResult,
  type RuleTemplate,
} from "./ruleTemplates.js";
import type { Operation, OperationKind, PolicyContext } from "../types.js";

/**
 * Policy extraction pipeline — parses the natural-language compliance corpus
 * and produces the formal rules the gateway enforces. [FR5.5, FR5.6]
 *
 * Guarantees:
 * - every extracted rule carries `source_clause` (doc id + clause ref);
 * - every NORMATIVE clause must yield ≥1 rule — an uncovered clause is an
 *   extraction failure and aborts the pipeline (fail-surfaced, never silent);
 * - a clause matching >1 template is ambiguous and also aborts.
 */

export interface ExtractedRule {
  rule_id: string;
  /** e.g. "POL-PRIV-002 §2.1" — the clause this rule was extracted from. */
  source_clause: string;
  doc_id: string;
  /** Governance status parsed from the source document header. [R-06] */
  doc_status: string;
  description: string;
  appliesTo: (kind: OperationKind) => boolean;
  verify: (op: Operation, ctx: PolicyContext) => PolicyResult;
}

export interface ExtractionResult {
  clauses: PolicyClause[];
  rules: ExtractedRule[];
  /**
   * Per-document governance status — a doc whose status is not "Verified" is
   * refused: none of its clauses produce enforceable rules. [R-06]
   */
  documents: { doc_id: string; status: string; enforced: boolean }[];
}

export class ExtractionError extends Error {
  constructor(
    public readonly uncoveredClauses: string[],
    public readonly ambiguousClauses: string[],
  ) {
    super(
      `policy extraction failed: ` +
        (uncoveredClauses.length
          ? `normative clauses with no rule: ${uncoveredClauses.join(", ")} `
          : "") +
        (ambiguousClauses.length
          ? `clauses matching >1 template: ${ambiguousClauses.join(", ")}`
          : ""),
    );
    this.name = "ExtractionError";
  }
}

function matchesFor(clause: PolicyClause): RuleTemplate[] {
  return RULE_TEMPLATES.filter((t) => t.match(clause));
}

export function extractPolicies(
  corpusDir: string = DEFAULT_CORPUS_DIR,
): ExtractionResult {
  const clauses = parseCorpus(corpusDir);
  const rules: ExtractedRule[] = [];
  const uncovered: string[] = [];
  const ambiguous: string[] = [];

  // [R-06] Governance gate: only documents whose parsed status is "Verified"
  // may yield enforceable rules. Draft/Deprecated/Unspecified docs are refused
  // wholesale — their clauses produce no rules AND are excluded from the
  // normative-coverage check (an unenforceable clause cannot be "uncovered").
  const docStatus = new Map<string, string>();
  for (const c of clauses) docStatus.set(c.doc_id, c.doc_status);
  const enforced = (docId: string) =>
    (docStatus.get(docId) ?? "").toLowerCase() === "verified";
  const documents = [...docStatus.entries()].map(([doc_id, status]) => ({
    doc_id,
    status,
    enforced: enforced(doc_id),
  }));

  for (const clause of clauses) {
    if (!clause.normative) continue;
    if (!enforced(clause.doc_id)) continue; // refused: doc not Verified
    const matches = matchesFor(clause);
    if (matches.length === 0) {
      uncovered.push(clause.clause_ref);
      continue;
    }
    if (matches.length > 1) {
      ambiguous.push(clause.clause_ref);
      continue;
    }
    const t = matches[0]!;
    rules.push({
      rule_id: t.rule_id,
      source_clause: clause.clause_ref,
      doc_id: clause.doc_id,
      doc_status: clause.doc_status,
      description: t.description,
      appliesTo: t.appliesTo,
      verify: t.verify,
    });
  }

  if (uncovered.length > 0 || ambiguous.length > 0) {
    throw new ExtractionError(uncovered, ambiguous);
  }
  return { clauses, rules, documents };
}

let cached: ExtractionResult | null = null;

/** Shared extracted ruleset (corpus is static inside a PoC run). */
export function extractedRules(corpusDir?: string): ExtractedRule[] {
  if (corpusDir) return extractPolicies(corpusDir).rules;
  if (!cached) cached = extractPolicies();
  return cached.rules;
}
