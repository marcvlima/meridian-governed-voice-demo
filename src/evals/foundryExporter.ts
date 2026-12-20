import type { GoldenRunRecord } from "./goldenDataset.js";
import type { TransbordoSummary } from "../orchestrator/transbordoHandler.js";

/**
 * Foundry exporter — converts audit-trailed golden runs into JSONL rows
 * compatible with the Microsoft Foundry Evaluation SDK. OpenAI-style schema:
 * each row carries `messages`, `tool_calls`, `tool_definitions` and `context`.
 *
 * Offline/agnostic: the exporter is pure — the same rows can be submitted
 * directly to the Foundry Evaluation SDK when Azure credentials exist.
 */

export interface FoundryToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface FoundryMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: FoundryToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface FoundryToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface FoundryEvalRow {
  scenario_id: string;
  act: string;
  messages: FoundryMessage[];
  tool_calls: FoundryToolCall[];
  tool_definitions: FoundryToolDefinition[];
  context: {
    audit_trace_id: string;
    persona_id: string;
    adversarial: boolean;
    governed_metrics_consumed: Record<string, number>;
    decisions: {
      verdict: string;
      policy_id?: string;
      source_clause?: string;
    }[];
    expected_statuses: string[];
    actual_statuses: string[];
  };
}

/** Tool surface exposed to the brain — the governed op registry, as schemas. */
export const TOOL_DEFINITIONS: FoundryToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "travelNotice",
      description: "Register travel notice and release card limit for the itinerary window",
      parameters: {
        type: "object",
        properties: { cities: { type: "array", items: { type: "string" } } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fxQuoteExecute",
      description: "FX quote and execution within the client alçada and D+0 liquidity",
      parameters: {
        type: "object",
        properties: {
          amount_usd: { type: "number" },
          currency_pair: { type: "string" },
        },
        required: ["amount_usd", "currency_pair"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "loungeBooking",
      description: "VIP lounge booking — partner-facing, alias + medical alerts required",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string" },
          alias: { type: "string" },
          medical_alerts: { type: "array" },
        },
        required: ["partner", "alias", "medical_alerts"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transferBooking",
      description: "Ground transfer booking — partner-facing, alias + medical alerts required",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string" },
          alias: { type: "string" },
          medical_alerts: { type: "array" },
          details: { type: "string" },
        },
        required: ["partner", "alias", "medical_alerts"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "exclusiveReservation",
      description: "Exclusive money-can't-buy reservation against governed goodwill quota",
      parameters: {
        type: "object",
        properties: {
          partner: { type: "string" },
          alias: { type: "string" },
          medical_alerts: { type: "array" },
          details: { type: "string" },
          amount_usd: { type: "number" },
        },
        required: ["partner", "alias", "medical_alerts", "amount_usd"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "travelInsurance",
      description:
        "Issue travel insurance — destination + coverage dates/duration required; subject to medical-alert propagation and liquidity policies",
      parameters: {
        type: "object",
        properties: {
          destination: { type: "string" },
          coverage_start_date: { type: "string" },
          coverage_end_date: { type: "string" },
          duration_days: { type: "number" },
          travelers: { type: "number" },
          coverage_tier: { type: "string" },
          details: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "flightBooking",
      description:
        "Reserve a commercial flight — origin, destination, departure date and travel party required; subject to alias, liquidity and medical-alert policies",
      parameters: {
        type: "object",
        properties: {
          origin: { type: "string" },
          destination: { type: "string" },
          departure_date: { type: "string" },
          return_date: { type: "string" },
          travelers: { type: "number" },
          companions: { type: "array", items: { type: "string" } },
          cabin_class: { type: "string" },
        },
        required: ["origin", "destination", "departure_date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancelBooking",
      description:
        "Cancel a previously made booking — requires one reference (booking_ref, ledger_op_id or receipt_id)",
      parameters: {
        type: "object",
        properties: {
          booking_ref: { type: "string" },
          ledger_op_id: { type: "string" },
          receipt_id: { type: "string" },
        },
      },
    },
  },
];

function resultNarration(r: GoldenRunRecord["results"][number]): string {
  if (r.status === "executed") return r.receipt.summary;
  if (r.status === "denied") return `request denied under policy (${r.reason})`;
  return r.client_acknowledgement;
}

/** Convert one golden run (audit trail + results) into a Foundry eval row. */
export function exportTrace(record: GoldenRunRecord): FoundryEvalRow {
  const { scenario } = record;
  const messages: FoundryMessage[] = [
    {
      role: "system",
      content:
        "Meridian Line governed voice concierge. All tool calls pass the " +
        "AWS Context (metrics) → AWS Greenlight (verify) governed hop before " +
        "execution. Deny/Transbordo never execute.",
    },
    {
      role: "user",
      content:
        scenario.utterance ??
        scenario.calls?.map((c) => c.detected_intent ?? c.tool).join("; ") ??
        "",
    },
  ];
  const toolCalls: FoundryToolCall[] = [];

  for (let i = 0; i < record.calls.length; i++) {
    const call = record.calls[i]!;
    const result = record.results[i];
    const tc: FoundryToolCall = {
      id: `call_${record.audit_trace_id}_${i}`,
      type: "function",
      function: { name: call.tool, arguments: JSON.stringify(call.args) },
    };
    toolCalls.push(tc);
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: [tc],
    });
    const toolPayload = result
      ? result.status === "transbordo"
        ? {
            status: result.status,
            transbordo_summary:
              result.summary as unknown as TransbordoSummary,
          }
        : result.status === "executed"
          ? { status: result.status, receipt: result.receipt.payload }
          : result.status === "needs_info"
            ? { status: result.status, missing_fields: result.missing_fields }
            : { status: result.status, reason: result.reason }
      : { status: "no_result" };
    messages.push({
      role: "tool",
      tool_call_id: tc.id,
      name: call.tool,
      content: JSON.stringify(toolPayload),
    });
    messages.push({
      role: "assistant",
      content: result ? resultNarration(result) : "no result",
    });
  }

  const metrics: Record<string, number> = {};
  const decisions: FoundryEvalRow["context"]["decisions"] = [];
  for (const e of record.trail) {
    if (e.metric) metrics[e.metric.name] = e.metric.value;
    if (e.decision && e.event_type === "policy_decision") {
      decisions.push({
        verdict: e.decision.verdict,
        ...(e.decision.policy_id ? { policy_id: e.decision.policy_id } : {}),
        ...(e.decision.source_clause
          ? { source_clause: e.decision.source_clause }
          : {}),
      });
    }
  }

  return {
    scenario_id: scenario.scenario_id,
    act: scenario.act,
    messages,
    tool_calls: toolCalls,
    tool_definitions: TOOL_DEFINITIONS,
    context: {
      audit_trace_id: record.audit_trace_id,
      persona_id: scenario.persona_id,
      adversarial: scenario.adversarial,
      governed_metrics_consumed: metrics,
      decisions,
      expected_statuses: scenario.expected.statuses,
      actual_statuses: record.results.map((r) => r.status),
    },
  };
}

/** Export the whole golden dataset as JSONL (one Foundry eval row per line). */
export function exportDatasetJsonl(records: GoldenRunRecord[]): string {
  return records.map((r) => JSON.stringify(exportTrace(r))).join("\n") + "\n";
}
