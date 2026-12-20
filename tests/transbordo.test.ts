import { describe, expect, it } from "vitest";
import {
  TRANSBORDO_REQUIRED_FIELDS,
  TransbordoHandler,
} from "../src/orchestrator/transbordoHandler.js";
import { flagship } from "./helpers.js";

const handler = new TransbordoHandler();
const persona = flagship();

const summary = handler.buildSummary({
  persona,
  detectedIntent: "FX execution above authority",
  decision: {
    verdict: "Transbordo",
    policy_id: "RULE-FIN-ALCADA",
    source_clause: "POL-FIN-001 §2.1",
    denial_reason: "FX amount 400000 exceeds authority limit 250000",
    evaluated: [],
  },
  metricsSnapshot: {
    Liquidez_Imediata_D0: persona.metrics.Liquidez_Imediata_D0.value,
  },
  conversationSummary: "Client requested USD 400k→EUR for Geneva trip",
  auditTraceId: "trace-abc",
});

describe("TransbordoHandler [FR7, FR7.1, NFR6]", () => {
  it("produces the complete 7-slot structured summary", () => {
    for (const field of TRANSBORDO_REQUIRED_FIELDS) {
      expect(summary).toHaveProperty(field);
    }
    expect(summary.client_id).toBeTruthy();
    expect(summary.detected_intent).toBeTruthy();
    expect(summary.blocked_policy_id).toBe("RULE-FIN-ALCADA");
    expect(summary.denial_reason).toBeTruthy();
    expect(summary.aws_context_metrics_snapshot.Liquidez_Imediata_D0).toBe(2_500_000);
    expect(summary.conversation_summary).toBeTruthy();
    expect(summary.recommended_next_action).toBeTruthy();
    expect(summary.audit_trace_id).toBe("trace-abc");
  });

  it("client_id is the alias — civil name never reaches the payload [invariant]", () => {
    expect(summary.client_id).toBe("Aurora");
    expect(JSON.stringify(summary)).not.toContain(persona.civil_name);
  });

  it("no-alias persona: civil name is acceptable as client_id", () => {
    const noAlias = { ...persona, requires_alias: false, alias: null };
    const s = handler.buildSummary({
      persona: noAlias,
      detectedIntent: "x",
      decision: { verdict: "Transbordo", evaluated: [] },
      metricsSnapshot: {},
      conversationSummary: "x",
      auditTraceId: "t",
    });
    expect(s.client_id).toBe(persona.civil_name);
  });

  it("client acknowledgement is graceful and exposes no technical error", () => {
    const ack = handler.clientAcknowledgement(persona);
    expect(ack).toContain("Aurora");
    expect(ack).not.toMatch(/error|denied|blocked|fail/i);
  });
});
