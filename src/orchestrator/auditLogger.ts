import { appendFileSync, mkdirSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { GovernedMetricName } from "../data/types.js";
import type { PolicyDecision, Verdict } from "../policy/types.js";

/**
 * AuditLogger — the visible deterministic proof: every entry links
 * conversation turn → AWS Context metric consumed → gateway decision → op
 * outcome, keyed by audit_trace_id. [FR8, NFR7]
 */

export type AuditEventType =
  | "turn_start"
  | "context_access"
  | "metric_consumed"
  | "policy_evaluation"
  | "policy_decision"
  | "op_invocation"
  | "op_outcome"
  | "transbordo"
  | "proactive_offer"
  | "semantic_query"
  | "tool_call"
  | "transcript"
  | "call_end";

export interface AuditEntry {
  audit_trace_id: string;
  seq: number;
  ts: string; // ISO-8601
  turn_id: string;
  event_type: AuditEventType;
  persona_id?: string;
  /** Governed metric consumed this turn, when applicable. */
  metric?: { name: GovernedMetricName; value: number; unit: string };
  /** Gateway decision linkage. */
  decision?: {
    verdict: Verdict;
    policy_id?: string;
    /** Clause provenance of the blocking rule, e.g. "POL-FIN-001 §2.1". [FR5.6] */
    source_clause?: string;
    denial_reason?: string;
  };
  /** Op outcome linkage. */
  op?: { op_id: string; kind: string; status: "executed" | "blocked" | "transbordo"; receipt_id?: string };
  /** Institution context the policy was consulted under (per registo). */
  institution?: { institution_id: string; institution_role: string };
  /** Freeform payload (transbordo summary, offer details, transcript line). */
  payload?: Record<string, unknown>;
}

export type Clock = () => Date;
const systemClock: Clock = () => new Date();

export class AuditLogger {
  private seq = 0;
  private readonly file: string;

  constructor(
    private readonly auditTraceId: string,
    dir: string,
    private readonly clock: Clock = systemClock,
  ) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${auditTraceId}.jsonl`);
  }

  get path(): string {
    return this.file;
  }

  /** The trace this logger writes to — the registo's audit_trace_id. [BR6.1] */
  get traceId(): string {
    return this.auditTraceId;
  }

  /** Bind the registo's institution context — stamped on every later entry,
   * so each decision/outcome names the context it was consulted under. */
  private institution?: AuditEntry["institution"];
  bindInstitution(inst: NonNullable<AuditEntry["institution"]>): void {
    this.institution = inst;
  }

  /** Fires for every entry as it is written — the SSE push to the panel. */
  onEntry?: (entry: AuditEntry) => void;

  log(entry: Omit<AuditEntry, "audit_trace_id" | "seq" | "ts">): AuditEntry {
    const full: AuditEntry = {
      audit_trace_id: this.auditTraceId,
      seq: ++this.seq,
      ts: this.clock().toISOString(),
      ...(this.institution !== undefined
        ? { institution: this.institution }
        : {}),
      ...entry,
    };
    appendFileSync(this.file, JSON.stringify(full) + "\n", "utf8");
    this.onEntry?.(full);
    return full;
  }

  logMetric(
    turnId: string,
    personaId: string,
    name: GovernedMetricName,
    value: number,
    unit: string,
  ): AuditEntry {
    return this.log({
      turn_id: turnId,
      event_type: "metric_consumed",
      persona_id: personaId,
      metric: { name, value, unit },
    });
  }

  logDecision(
    turnId: string,
    personaId: string,
    decision: PolicyDecision,
    tool?: string,
  ): AuditEntry {
    return this.log({
      turn_id: turnId,
      event_type: "policy_decision",
      persona_id: personaId,
      decision: {
        verdict: decision.verdict,
        ...(decision.policy_id ? { policy_id: decision.policy_id } : {}),
        ...(decision.source_clause ? { source_clause: decision.source_clause } : {}),
        ...(decision.denial_reason ? { denial_reason: decision.denial_reason } : {}),
      },
      // Full rule→clause provenance for every evaluated rule, incl. Allow.
      // `tool` names WHICH op this decision governs — a Deny without its op
      // is unreadable in the trail. [FR5.6]
      payload: {
        ...(tool ? { tool } : {}),
        evaluated_clauses: decision.evaluated.map((e) => ({
          rule: e.policy_id,
          source_clause: e.source_clause,
          result: e.result,
        })),
      },
    });
  }
}

/** Reconstruct the full trail for one call from the JSONL store. [FR8] */
export function readAuditTrail(dir: string, auditTraceId: string): AuditEntry[] {
  const file = join(dir, `${auditTraceId}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AuditEntry)
    .sort((a, b) => a.seq - b.seq);
}

export function listAuditTrails(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.replace(/\.jsonl$/, ""));
}
