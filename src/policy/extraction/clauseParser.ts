import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Clause parser — reads the corporate compliance corpus (data/policies/*.md)
 * into individually addressable clauses. [FR5.5]
 *
 * Clause syntax: `## §<n.m> <title>` opens a clause; body follows until the
 * next clause heading or EOF. A clause marked `[informativa]` is informative;
 * every other `§n.m` clause is normative and MUST yield ≥1 extracted rule.
 */

export interface PolicyClause {
  /** Corporate document id, e.g. "POL-FIN-001". */
  doc_id: string;
  /**
   * Governance status parsed from the document header, e.g. "Verified",
   * "Draft", "Deprecated". Only "Verified" docs may yield enforceable
   * rules. [R-06]
   */
  doc_status: string;
  /** Fully-addressable clause ref, e.g. "POL-FIN-001 §3.1". */
  clause_ref: string;
  /** Clause number within the document, e.g. "3.1". */
  number: string;
  /** Title from the clause heading. */
  title: string;
  /** Title + body text — what the classifiers match on. */
  text: string;
  /** false when the clause is marked [informativa]. */
  normative: boolean;
}

export const DEFAULT_CORPUS_DIR = fileURLToPath(
  new URL("../../../data/policies/", import.meta.url),
);

const CLAUSE_RE = /^##\s+§(\d+\.\d+)\s+(.+)$/;
const DOC_ID_RE = /^#\s+(POL-[A-Z]+-\d+)\b/;
const STATUS_RE = /\bStatus:\s*([A-Za-z][\w-]*)/i;

/**
 * Parse the document-level governance status declared in the header block
 * (before the first § clause). Absent/unknown statuses parse as "Unspecified"
 * — never "Verified". [R-06]
 */
export function parseDocStatus(markdown: string): string {
  const header = markdown.split(/^##\s+§/m)[0] ?? markdown;
  const m = header.match(STATUS_RE);
  return m ? m[1]! : "Unspecified";
}

export function parsePolicyDocument(markdown: string): PolicyClause[] {
  const lines = markdown.split(/\r?\n/);
  const docLine = lines.map((l) => l.match(DOC_ID_RE)).find((m) => m !== null);
  if (!docLine) throw new Error("policy document missing '# POL-XXX-NNN' id header");
  const doc_id = docLine[1]!;
  const doc_status = parseDocStatus(markdown);

  const clauses: PolicyClause[] = [];
  let current: { number: string; title: string; body: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const text = `${current.title}\n${current.body.join("\n")}`.trim();
    clauses.push({
      doc_id,
      doc_status,
      clause_ref: `${doc_id} §${current.number}`,
      number: current.number,
      title: current.title,
      text,
      normative: !/\[informativ[ao]\]/i.test(current.title),
    });
    current = null;
  };
  for (const line of lines) {
    const m = line.match(CLAUSE_RE);
    if (m) {
      flush();
      current = { number: m[1]!, title: m[2]!.trim(), body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  flush();
  return clauses;
}

export function parseCorpus(dir: string = DEFAULT_CORPUS_DIR): PolicyClause[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .flatMap((f) => parsePolicyDocument(readFileSync(join(dir, f), "utf8")));
}
