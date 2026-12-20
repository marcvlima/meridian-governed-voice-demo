import { describe, expect, it, vi } from "vitest";
import { Orchestrator, type ToolCall } from "../src/orchestrator/orchestrator.js";
import { runRoteiro, type RunRoteiroDeps } from "../src/orchestrator/roteiro.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import { LocalPolicyEngine } from "../src/policy/localPolicyEngine.js";
import { tmpAuditDir } from "./helpers.js";
import { readAuditTrail } from "../src/orchestrator/auditLogger.js";

function deps() {
  const semantic = new LocalSemanticLayer();
  const gateway = new LocalPolicyEngine();
  const orch = new Orchestrator({
    semantic,
    gateway,
    auditDir: tmpAuditDir(),
  });
  return { semantic, gateway, orch };
}

describe("GovernedContext — institution dimension [BR2.3]", () => {
  it("PolicyContext carries the registo's institution into verify", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const call: ToolCall = {
      tool: "fxQuoteExecute",
      persona_id: "P-001",
      args: { amount_usd: 1000 },
    };
    await orch.handleToolCall(call, orch.newAuditTrace().logger, {
      institution_id: "inst-meridian-bank",
      institution_role: "bank",
    });
    const ctx = spy.mock.calls[0]![1];
    expect(ctx.institution?.institution_id).toBe("inst-meridian-bank");
    expect(ctx.institution?.institution_role).toBe("bank");
  });

  it("fx authority resolves per registo — bank has alçada, card has none [BR3.1]", async () => {
    const { semantic } = deps();
    const bankCtx = {
      institution_id: "inst-meridian-bank",
      institution_role: "bank",
      normalized: { common_payload: { fx_authority_limit_usd: 250000 } },
    };
    const cardCtx = {
      institution_id: "inst-aurora-card",
      institution_role: "card_company",
      normalized: { common_payload: {} },
    };
    const pb = await semantic.getPersona("P-001", bankCtx as never);
    const pc = await semantic.getPersona("P-001", cardCtx as never);
    expect(pb.fx_authority_limit_usd).toBe(250000);
    expect(pc.fx_authority_limit_usd).toBe(0);
  });
});

describe("Boundary — only the governed surface ops [BR7.1]", () => {
  it("handleToolCall discards tools off the surface before verify", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const result = await orch.handleToolCall(
      { tool: "buyCrypto", persona_id: "P-001", args: {} } as unknown as ToolCall,
      orch.newAuditTrace().logger,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(result.status).toBe("denied");
    if (result.status === "denied") {
      expect(result.reason).toMatch(/unsupported_tool/);
      // Speakable — the voice agent reports the refusal, never goes mute.
      expect(result.client_acknowledgement).toBeTruthy();
    }
  });

  it("travelInsurance is on the surface — governed through verify like the other ops", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const partner = await orch.buildPartnerParams("P-001");
    const result = await orch.handleToolCall(
      {
        tool: "travelInsurance",
        persona_id: "P-001",
        args: {
          amount_usd: 500,
          destination: "Japan",
          coverage_start_date: "2026-03-01",
          coverage_end_date: "2026-03-10",
          travelers: 1,
          ...partner,
        },
      },
      orch.newAuditTrace().logger,
    );
    expect(spy).toHaveBeenCalled();
    expect(result.status).toBe("executed");
  });

  it("an under-specified travelInsurance call is held as needs_info — never verified, never executed", async () => {
    const { gateway, orch } = deps();
    const spy = vi.spyOn(gateway, "verify");
    const r = await orch.handleToolCall(
      {
        tool: "travelInsurance",
        persona_id: "P-001",
        args: { destination: "Japan" },
      } as ToolCall,
      orch.newAuditTrace().logger,
    );
    expect(spy).not.toHaveBeenCalled();
    expect(r.status).toBe("needs_info");
    if (r.status === "needs_info") {
      expect(r.missing_fields).toContain("coverage_start_date");
      expect(r.client_acknowledgement).toContain("trip start date");
    }
    // duration_days satisfies the end-date slot group
    const r2 = await orch.handleToolCall(
      {
        tool: "travelInsurance",
        persona_id: "P-001",
        args: {
          destination: "Japan",
          coverage_start_date: "2026-03-01",
          duration_days: 9,
          companions: [],
          ...(await orch.buildPartnerParams("P-001")),
        },
      } as ToolCall,
      orch.newAuditTrace().logger,
    );
    expect(r2.status).not.toBe("needs_info");
  });
});

describe("Ledger write-back [BR6.2]", () => {
  it("op_id is run-<trace>-<entryKind> per entry and awaited", async () => {
    const semantic = new LocalSemanticLayer();
    const spy = vi.fn().mockResolvedValue(undefined);
    (semantic as { recordLedgerEntry?: unknown }).recordLedgerEntry = spy;
    const orch = new Orchestrator({
      semantic,
      gateway: new LocalPolicyEngine(),
      auditDir: tmpAuditDir(),
    });
    await orch.handleToolCall(
      { tool: "travelNotice", persona_id: "P-001", args: {} },
      orch.newAuditTrace().logger,
    );
    expect(spy).toHaveBeenCalled();
    const entry = spy.mock.calls[0]![1] as { op_id: string; kind: string };
    expect(entry.op_id).toMatch(/^run-.+-travel_notice$/);
  });

  it("a ledger write failure propagates as an error (never silent)", async () => {
    const semantic = new LocalSemanticLayer();
    (semantic as { recordLedgerEntry?: unknown }).recordLedgerEntry = vi
      .fn()
      .mockRejectedValue(new Error("ledger_down"));
    const orch = new Orchestrator({
      semantic,
      gateway: new LocalPolicyEngine(),
      auditDir: tmpAuditDir(),
    });
    const result = await orch.handleToolCall(
      { tool: "travelNotice", persona_id: "P-001", args: {} },
      orch.newAuditTrace().logger,
    );
    expect(result.status).not.toBe("executed");
  });
});

describe("Policy evidence on results [FR5.6]", () => {
  it("an Allow result names the rules that authorized it", async () => {
    const { orch, gateway } = deps();
    vi.spyOn(gateway, "verify").mockResolvedValue({
      verdict: "Allow",
      evaluated: [
        { policy_id: "RULE-ALIAS-001", status: "Verified", result: "pass" },
        { policy_id: "RULE-LIQ-D0", status: "Verified", result: "pass" },
      ],
    });
    const r = await orch.handleToolCall(
      { tool: "fxQuoteExecute", persona_id: "P-001", args: { amount_usd: 1000 } },
      orch.newAuditTrace().logger,
      {
        institution_id: "inst-meridian-bank",
        institution_role: "bank",
      } as never,
    );
    expect(r.status).toBe("executed");
    expect(r.policy?.verdict).toBe("Allow");
    expect(r.policy?.authorized_by).toEqual(["RULE-ALIAS-001", "RULE-LIQ-D0"]);
    expect(r.policy?.institution?.institution_id).toBe("inst-meridian-bank");
  });

  it("a boundary deny returns a speakable acknowledgement — never silence", async () => {
    const { orch } = deps();
    const r = await orch.handleToolCall(
      { tool: "unknownOp", persona_id: "P-001", args: {} } as unknown as ToolCall,
      orch.newAuditTrace().logger,
    );
    expect(r.status).toBe("denied");
    if (r.status === "denied") {
      expect(r.client_acknowledgement).toBeTruthy();
    }
    expect(r.policy?.verdict).toBe("Deny");
  });

  it("AuditLogger.onEntry fires per written entry — the SSE push", async () => {
    const { orch } = deps();
    const seen: string[] = [];
    const trace = orch.newAuditTrace();
    trace.logger.onEntry = (e) => seen.push(`${e.seq}:${e.event_type}`);
    await orch.handleToolCall(
      { tool: "travelNotice", persona_id: "P-001", args: {} },
      trace.logger,
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((s) => s.includes("policy_decision"))).toBe(true);
    // seq is strictly increasing — the audit order number.
    const seqs = seen.map((s) => Number(s.split(":")[0]));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
});

describe("Denied ops are recorded [BR6.2]", () => {
  const cardRegisto = {
    institution_id: "inst-aurora-card",
    institution_role: "card_company",
    normalized: { common_payload: {} },
  } as never;

  it("a transbordo attempt writes a policy_denial ledger entry", async () => {
    const semantic = new LocalSemanticLayer();
    const spy = vi.fn().mockResolvedValue(undefined);
    (semantic as { recordLedgerEntry?: unknown }).recordLedgerEntry = spy;
    const orch = new Orchestrator({
      semantic,
      gateway: new LocalPolicyEngine(),
      auditDir: tmpAuditDir(),
    });
    const result = await orch.handleToolCall(
      { tool: "fxQuoteExecute", persona_id: "P-001", args: { amount_usd: 120000 } },
      orch.newAuditTrace().logger,
      cardRegisto,
    );
    expect(result.status).toBe("transbordo");
    const denied = spy.mock.calls
      .map((c) => c[1] as { kind: string; op_id: string; detail?: string })
      .filter((e) => e.kind === "policy_denial");
    expect(denied).toHaveLength(1);
    expect(denied[0]!.op_id).toMatch(/policy_denial-fxQuoteExecute$/);
    expect(denied[0]!.detail).toMatch(/inst-aurora-card/);
  });

  it("audit entries carry the institution context they were consulted under", async () => {
    const auditDir = tmpAuditDir();
    const orch2 = new Orchestrator({
      semantic: new LocalSemanticLayer(),
      gateway: new LocalPolicyEngine(),
      auditDir,
    });
    const trace = orch2.newAuditTrace();
    await orch2.handleToolCall(
      { tool: "fxQuoteExecute", persona_id: "P-001", args: { amount_usd: 120000 } },
      trace.logger,
      cardRegisto,
    );
    const entries = readAuditTrail(auditDir, trace.auditTraceId).filter(
      (e) => e.event_type === "policy_decision" || e.event_type === "transbordo",
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.institution).toEqual({
        institution_id: "inst-aurora-card",
        institution_role: "card_company",
      });
    }
  });

  it("the roteiro emits an explicit verdict line per op", async () => {
    const { orch } = deps();
    const emitted: { kind?: string; text?: string }[] = [];
    await runRoteiro({
      orchestrator: orch,
      semantic: new LocalSemanticLayer(),
      registros: ["inst-aurora-card"],
      emit: (e: Record<string, unknown>) => {
        if (e.type === "transcript" && e.kind === "verdict")
          emitted.push(e as { kind?: string; text?: string });
      },
    } as RunRoteiroDeps);
    const fx = emitted.find((e) => e.text?.includes("fxQuoteExecute"));
    expect(fx?.text).toMatch(/TRANSBORDO/);
    expect(fx?.text).toMatch(/inst-aurora-card/);
    expect(emitted.some((e) => e.text?.includes("PERMITIDO"))).toBe(true);
  });
});

describe("Abort on first integration error [BR4.2]", () => {
  it("a failing foundation step stops the run before the ops", async () => {
    const { orch } = deps();
    // Force the semantic step to fail — persona lookup blows up.
    const sem = {
      getPersona: vi.fn().mockRejectedValue(new Error("semantic_down")),
      getMetric: vi.fn(),
    };
    const r = await runRoteiro({
      orchestrator: orch,
      semantic: sem as never,
      registros: ["inst-meridian-bank"],
    } as RunRoteiroDeps);
    expect(r.passed).toBe(false);
    expect(r.aborted_at).not.toBeNull();
    const reg = r.registros[0]!;
    expect(reg.steps.at(-1)!.status).toBe("error");
    // Nothing after semantic_layer ran.
    expect(reg.steps.some((s) => s.step === "travelNotice")).toBe(false);
  });
});

describe("Alternating speech channel [BR5.1, WF3]", () => {
  it("concierge narrate fires before the persona utterance in voice mode", async () => {
    const { orch } = deps();
    const calls: string[] = [];
    const voice: NonNullable<RunRoteiroDeps["voice"]> = {
      narrate: async (line) => {
        calls.push(`narrate:${line.speaker}`);
      },
      bindRegisto: () => {},
      speak: async () => {
        calls.push("speak");
        return {
          error: "no session in unit test",
        };
      },
    };
    await runRoteiro({
      orchestrator: orch,
      semantic: new LocalSemanticLayer(),
      registros: ["inst-meridian-bank"],
      voice,
    } as RunRoteiroDeps);
    expect(calls[0]).toBe("narrate:concierge");
    expect(calls[1]).toBe("speak");
  });
});
