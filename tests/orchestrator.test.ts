import { describe, expect, it } from "vitest";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { readAuditTrail } from "../src/orchestrator/auditLogger.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import { LocalPolicyEngine } from "../src/policy/localPolicyEngine.js";
import type { PolicyGateway } from "../src/policy/types.js";
import type { SemanticLayer } from "../src/semantic/semanticLayer.js";
import { explodingGateway, tmpAuditDir } from "./helpers.js";

function makeOrchestrator(auditDir: string, gateway?: PolicyGateway) {
  return new Orchestrator({
    semantic: new LocalSemanticLayer(),
    gateway: gateway ?? new LocalPolicyEngine(),
    auditDir,
  });
}

describe("Orchestrator [FR3, FR5.2]", () => {
  it("dispatches a hybrid multi-intent turn in order [FR3.1]", async () => {
    const dir = tmpAuditDir();
    const orch = makeOrchestrator(dir);
    const { logger } = orch.newAuditTrace("call-hybrid");
    const partner = await orch.buildPartnerParams("P-001");
    const results = await orch.handleTurn(
      [
        { tool: "travelNotice", persona_id: "P-001", args: { cities: ["Geneva"] }, detected_intent: "travel" },
        { tool: "loungeBooking", persona_id: "P-001", args: { partner: "SkyLounge", ...partner }, detected_intent: "lounge" },
        { tool: "transferBooking", persona_id: "P-001", args: { partner: "AlpineDrive", ...partner }, detected_intent: "transfer" },
      ],
      logger,
    );
    expect(results.map((r) => r.status)).toEqual(["executed", "executed", "executed"]);
    // every result ties back to the same audit trace
    expect(new Set(results.map((r) => r.audit_trace_id)).size).toBe(1);
  });

  it("proactive offer surfaces only when governed metrics allow [FR3.2, NFR4]", async () => {
    const dir = tmpAuditDir();
    const orch = makeOrchestrator(dir);
    const { logger } = orch.newAuditTrace("call-offer");
    const eligible = await orch.evaluateProactiveOffer("P-001", "turn-1", logger);
    expect(eligible.eligible).toBe(true);
    expect(eligible.offer).toContain("private experience");

    const { logger: logger2 } = orch.newAuditTrace("call-no-offer");
    const ineligible = await orch.evaluateProactiveOffer("P-002", "turn-1", logger2);
    expect(ineligible.eligible).toBe(false);
    expect(ineligible.offer).toBeNull();
  });

  it("Deny → op never executes; transbordo → structured summary + ack [FR5.2, FR7]", async () => {
    const dir = tmpAuditDir();
    const orch = makeOrchestrator(dir);
    const { logger, auditTraceId } = orch.newAuditTrace("call-deny");

    const denied = await orch.handleToolCall(
      {
        tool: "loungeBooking",
        persona_id: "P-001",
        args: { partner: "SkyLounge", alias: null, medical_alerts: [] },
        detected_intent: "lounge booking without alias",
      },
      logger,
    );
    expect(denied.status).toBe("denied");

    const escalated = await orch.handleToolCall(
      {
        tool: "fxQuoteExecute",
        persona_id: "P-001",
        args: { amount_usd: 400_000, currency_pair: "USD/EUR" },
        detected_intent: "FX above authority",
      },
      logger,
    );
    expect(escalated.status).toBe("transbordo");
    if (escalated.status === "transbordo") {
      expect(escalated.summary.client_id).toBe("Aurora");
      expect(escalated.client_acknowledgement).toBeTruthy();
    }

    // Audit linkage: turn → metric consumed → decision → outcome [FR8, NFR7]
    const trail = readAuditTrail(dir, auditTraceId);
    const fxTurn = trail.filter((e) => e.op?.kind === "fxQuoteExecute" || e.event_type === "policy_decision" || e.metric);
    expect(trail.some((e) => e.metric?.name === "Liquidez_Imediata_D0")).toBe(true);
    expect(trail.some((e) => e.decision?.verdict === "Transbordo")).toBe(true);
    expect(fxTurn.length).toBeGreaterThan(0);
  });

  it("emits a filler phrase during the governed hop [FR2.2]", async () => {
    const dir = tmpAuditDir();
    const orch = makeOrchestrator(dir);
    const { logger } = orch.newAuditTrace("call-filler");
    const partner = await orch.buildPartnerParams("P-001");
    const result = await orch.handleToolCall(
      { tool: "loungeBooking", persona_id: "P-001", args: { partner: "X", ...partner } },
      logger,
    );
    expect(result.filler).toBeTruthy();
  });

  it("gateway error degrades gracefully — op never executes (fail-closed) [FR5.4]", async () => {
    const dir = tmpAuditDir();
    const exploding: PolicyGateway = {
      verify: async () => ({ verdict: "Transbordo", policy_id: "FAIL-CLOSED", denial_reason: "greenlight_timeout", evaluated: [] }),
    };
    const orch = makeOrchestrator(dir, exploding);
    const { logger } = orch.newAuditTrace("call-failclosed");
    const result = await orch.handleToolCall(
      { tool: "travelNotice", persona_id: "P-001", args: {} },
      logger,
    );
    expect(result.status).toBe("transbordo");
  });

  it("adapter exception inside the governed hop → auto-block + Transbordo audit entry [R-01, FR5.4]", async () => {
    const dir = tmpAuditDir();
    // explodingGateway.verify throws — the orchestrator must catch, block the
    // op and degrade to Transbordo instead of propagating.
    const orch = makeOrchestrator(dir, explodingGateway);
    const { logger, auditTraceId } = orch.newAuditTrace("call-exploding-gw");
    const result = await orch.handleToolCall(
      {
        tool: "fxQuoteExecute",
        persona_id: "P-001",
        args: { amount_usd: 100_000, currency_pair: "USD/EUR" },
        detected_intent: "FX during gateway outage",
      },
      logger,
    );
    expect(result.status).toBe("transbordo");
    if (result.status === "transbordo") {
      expect(result.summary.client_id).toBe("Aurora"); // alias, never civil name
      expect(result.summary.denial_reason).toContain("gateway exploded");
      expect(result.summary.blocked_policy_id).toBe("FAIL-CLOSED");
    }
    const trail = readAuditTrail(dir, auditTraceId);
    const transbordo = trail.find((e) => e.event_type === "transbordo");
    expect(transbordo?.op?.status).toBe("transbordo");
    expect(transbordo?.decision?.verdict).toBe("Transbordo");
    // the op never executed — no receipt anywhere in the trail
    expect(trail.some((e) => e.op?.status === "executed")).toBe(false);
  });

  it("semantic-layer exception before verify → transbordo with safe client_id [R-01]", async () => {
    const dir = tmpAuditDir();
    const explodingSemantic: SemanticLayer = {
      getPersona: async () => {
        throw new Error("aws context unreachable");
      },
      getMetric: async () => {
        throw new Error("aws context unreachable");
      },
    };
    const orch = new Orchestrator({
      semantic: explodingSemantic,
      gateway: new LocalPolicyEngine(),
      auditDir: dir,
    });
    const { logger, auditTraceId } = orch.newAuditTrace("call-exploding-semantic");
    const result = await orch.handleToolCall(
      { tool: "travelNotice", persona_id: "P-001", args: {} },
      logger,
    );
    expect(result.status).toBe("transbordo");
    if (result.status === "transbordo") {
      // persona unreadable → falls back to persona_id, never a civil name
      expect(result.summary.client_id).toBe("P-001");
    }
    const trail = readAuditTrail(dir, auditTraceId);
    expect(trail.some((e) => e.event_type === "transbordo")).toBe(true);
  });
});
