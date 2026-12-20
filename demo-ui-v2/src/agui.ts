import type { AuditEntry, ServerMsg } from "./protocol";

/** AG-UI vocabulary — the monitor feed classifies every /monitor event into
 *  the agent↔user interaction event names so an external reader sees a
 *  standard stream instead of the PoC's internal message types. */
export type AgUiType =
  | "RUN_STARTED"
  | "RUN_FINISHED"
  | "TEXT_MESSAGE_START"
  | "TEXT_MESSAGE_CONTENT"
  | "TOOL_CALL_START"
  | "TOOL_CALL_END"
  | "STEP_STARTED"
  | "STEP_FINISHED"
  | "STATE_DELTA"
  | "STATE_SNAPSHOT"
  | "CUSTOM"
  | "RAW";

export interface AgUiEvent {
  id: number;
  agType: AgUiType;
  name: string;
  detail: string;
  ts: number;
}

const AUDIT_TO_AGUI: Record<string, AgUiType> = {
  turn_start: "STEP_STARTED",
  semantic_query: "STEP_STARTED",
  context_access: "STATE_DELTA",
  metric_consumed: "STATE_DELTA",
  policy_evaluation: "STEP_STARTED",
  policy_decision: "CUSTOM",
  op_invocation: "TOOL_CALL_START",
  tool_call: "TOOL_CALL_START",
  op_outcome: "TOOL_CALL_END",
  transbordo: "CUSTOM",
  proactive_offer: "CUSTOM",
  call_end: "RUN_FINISHED",
};

function auditToAgui(e: AuditEntry): { agType: AgUiType; name: string; detail: string } {
  const op = e.op ? `${e.op.kind}${e.op.status ? ` → ${e.op.status}` : ""}` : "";
  const dec = e.decision
    ? `${e.decision.verdict}${e.decision.policy_id ? ` ${e.decision.policy_id}` : ""}`
    : "";
  return {
    agType: AUDIT_TO_AGUI[e.event_type] ?? "CUSTOM",
    name: `audit.${e.event_type}`,
    detail: [op, dec, e.turn_id ? `turn ${e.turn_id}` : ""].filter(Boolean).join(" · "),
  };
}

let seq = 0;

/** Map one wire message to its AG-UI event. Returns null for frames that
 *  carry no agent-interaction meaning (audio, playback control). */
export function toAgUiEvent(msg: ServerMsg): Omit<AgUiEvent, "id" | "ts"> | null {
  switch (msg.type) {
    case "connected":
      return { agType: "RUN_STARTED", name: "meridian.session", detail: `persona ${msg.persona.persona_id} · trace ${msg.audit_trace_id}` };
    case "transcript":
      return {
        agType: msg.speaker === "client" ? "TEXT_MESSAGE_START" : "TEXT_MESSAGE_CONTENT",
        name: `message.${msg.speaker}${msg.kind ? `.${msg.kind}` : ""}`,
        detail: msg.text,
      };
    case "activity":
      return { agType: "STEP_STARTED", name: "governed.hop", detail: msg.label };
    case "audit_entry":
      return auditToAgui(msg.entry);
    case "audit":
      return { agType: "STATE_SNAPSHOT", name: "audit.trail", detail: `${msg.entries.length} entries` };
    case "call_state":
      return { agType: "STATE_DELTA", name: "call.state", detail: msg.state };
    case "confirmation_card":
      return { agType: "CUSTOM", name: "a2ui.confirmation", detail: `${msg.receipts.length} receipt(s) · ${msg.itinerary}` };
    case "turn_latency":
      return { agType: "CUSTOM", name: "metric.turn_latency", detail: `${msg.latency_ms} ms` };
    case "roteiro_result":
      return { agType: "STEP_FINISHED", name: "roteiro", detail: msg.result.passed ? "PASSED" : "FAILED" };
    case "voice_state":
      return { agType: "STATE_DELTA", name: "voice.state", detail: msg.state };
    case "voice_status":
      return { agType: "CUSTOM", name: "voice.status", detail: `${msg.status}${msg.message ? ` — ${msg.message}` : ""}` };
    default:
      return null;
  }
}

export function nextAguiId(): number {
  return ++seq;
}
