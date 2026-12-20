/** Server → client protocol of the Meridian demo server (/session & /monitor).
 *  Mirrors the shapes emitted by src/orchestrator/demoServer.ts — /monitor
 *  streams the same events plus audio_in (the bridge client's voice). */

export interface PersonaRef {
  persona_id: string;
  display_name: string;
  alias?: string;
  requires_alias?: boolean;
}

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
  ts: string;
  turn_id: string;
  event_type: AuditEventType;
  persona_id?: string;
  metric?: { name: string; value: number; unit: string };
  decision?: {
    verdict: string;
    policy_id?: string;
    source_clause?: string;
    denial_reason?: string;
  };
  op?: {
    op_id: string;
    kind: string;
    status: "executed" | "blocked" | "transbordo";
    receipt_id?: string;
  };
  institution?: { institution_id: string; institution_role: string };
  payload?: Record<string, unknown>;
}

/** Transbordo summary — the closed 8-field contract handed to the banker. */
export interface TransbordoSummary {
  client_id: string;
  detected_intent: string;
  blocked_policy_id: string | null;
  denial_reason: string | null;
  aws_context_metrics_snapshot: Record<string, number>;
  conversation_summary: string;
  recommended_next_action: string;
  audit_trace_id: string;
}

export interface Receipt {
  label: string;
  payload?: Record<string, unknown>;
}

export interface Confirmation {
  audit_trace_id: string;
  itinerary: string;
  receipts: Receipt[];
}

export type ServerMsg =
  | { type: "connected"; audit_trace_id: string; voice_available: boolean; voice_mode?: string | null; persona: PersonaRef }
  | { type: "transcript"; speaker: "client" | "agent"; text: string; kind?: string }
  | { type: "audit"; entries: AuditEntry[] }
  | { type: "audit_entry"; entry: AuditEntry }
  | { type: "activity"; label: string }
  | { type: "roteiro_result"; result: { passed: boolean; errors: number; divergent: number; registros: { persona_id: string; institution_role: string; steps: { step: string; status: string }[] }[] } }
  | { type: "call_state"; state: "escalated" | string }
  | { type: "confirmation_card"; audit_trace_id: string; itinerary: string; receipts: Receipt[] }
  | { type: "turn_latency"; latency_ms: number }
  | { type: "audio_delta" | "audio_out" | "audio_in"; data: string }
  | { type: "playback_clear" }
  | { type: "voice_state"; state: string }
  | { type: "voice_status"; status: string; message?: string };

export const PERSONAS: { id: string; label: string }[] = [
  { id: "P-001", label: "P-001 — Aurora · bank registo" },
  { id: "P-101", label: "P-101 — Aurora · card company registo" },
  { id: "P-002", label: "P-002 — Rafael (MCB quota zeroed)" },
  { id: "P-003", label: "P-003 — Helena (insufficient goodwill)" },
  { id: "P-004", label: "P-004 — Tomás (no alias required)" },
];
