import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCorpus } from "../src/policy/extraction/clauseParser.js";
import {
  extractPolicies,
  ExtractionError,
} from "../src/policy/extraction/extractPolicies.js";
import { LocalPolicyEngine } from "../src/policy/localPolicyEngine.js";
import { LocalSemanticLayer } from "../src/semantic/localSemanticLayer.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { readAuditTrail } from "../src/orchestrator/auditLogger.js";
import { flagship, makeCtx, makeOp, tmpAuditDir } from "./helpers.js";

describe("policy corpus + extraction pipeline [FR5.5]", () => {
  it("parses the three corporate docs into individually addressable clauses", () => {
    const clauses = parseCorpus();
    const docIds = [...new Set(clauses.map((c) => c.doc_id))].sort();
    expect(docIds).toEqual(["POL-EXP-003", "POL-FIN-001", "POL-PRIV-002"]);
    for (const c of clauses) {
      expect(c.clause_ref).toBe(`${c.doc_id} §${c.number}`);
      expect(c.text.length).toBeGreaterThan(0);
    }
    // informative clauses flagged; normative remain
    expect(clauses.filter((c) => !c.normative)).toHaveLength(3);
    expect(clauses.filter((c) => c.normative).length).toBe(8);
  });

  it("every extracted rule traces to a real source clause", () => {
    const { clauses, rules } = extractPolicies();
    const refs = new Set(clauses.map((c) => c.clause_ref));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(refs.has(rule.source_clause)).toBe(true);
    }
  });

  it("every normative clause maps to ≥1 rule", () => {
    const { clauses, rules } = extractPolicies();
    const covered = new Set(rules.map((r) => r.source_clause));
    const normative = clauses.filter((c) => c.normative).map((c) => c.clause_ref);
    for (const ref of normative) {
      expect(covered.has(ref), `uncovered clause: ${ref}`).toBe(true);
    }
  });

  it("parses the governance status declared in each document header [R-06]", () => {
    const clauses = parseCorpus();
    const statusByDoc = new Map(clauses.map((c) => [c.doc_id, c.doc_status]));
    expect(statusByDoc.get("POL-FIN-001")).toBe("Verified");
    expect(statusByDoc.get("POL-PRIV-002")).toBe("Verified");
    expect(statusByDoc.get("POL-EXP-003")).toBe("Verified");
  });

  it("a document marked Draft yields NO enforceable rules [R-06]", () => {
    const dir = mkdtempSync(join(tmpdir(), "corpus-draft-"));
    writeFileSync(
      join(dir, "POL-FIN-001.md"),
      `# POL-FIN-001 — Alçadas e Câmbio\n\n` +
        `Documento corporativo de compliance do Private Bank. Status: Draft.\n\n` +
        `## §2.1 Alçada cambial\n\n` +
        `Toda execução de câmbio deve respeitar a alçada cambial individual do cliente.\n`,
    );
    const { rules, documents } = extractPolicies(dir);
    expect(rules).toHaveLength(0);
    expect(documents).toEqual([
      { doc_id: "POL-FIN-001", status: "Draft", enforced: false },
    ]);
  });

  it("a Draft doc is refused while sibling Verified docs still enforce [R-06]", () => {
    const dir = mkdtempSync(join(tmpdir(), "corpus-mixed-"));
    writeFileSync(
      join(dir, "POL-EXP-003.md"),
      `# POL-EXP-003 — Goodwill e Money-Can't-Buy\n\n` +
        `Documento corporativo de compliance. Status: Draft.\n\n` +
        `## §2.1 Elegibilidade pela cota money-can't-buy\n\n` +
        `Reservas de experiências exclusivas só podem ser realizadas quando a cota for maior que zero.\n\n` +
        `## §2.2 Limite de gasto pelo saldo de goodwill\n\n` +
        `O custo de qualquer experiência exclusiva deve caber no saldo de goodwill.\n`,
    );
    writeFileSync(
      join(dir, "POL-PRIV-002.md"),
      `# POL-PRIV-002 — Privacidade, Alias e Alergias\n\n` +
        `Documento corporativo de compliance. Status: Verified.\n\n` +
        `## §2.1 Uso obrigatório do alias\n\n` +
        `Toda operação junto a parceiros externos deve usar o alias do cliente.\n\n` +
        `## §2.2 Proibição do nome civil\n\n` +
        `É proibido transmitir o nome civil do cliente a parceiros externos.\n\n` +
        `## §3.1 Propagação de alertas médicos\n\n` +
        `Todos os alertas médicos devem ser propagados integralmente.\n`,
    );
    const { rules, documents } = extractPolicies(dir);
    // all three POL-EXP-003 rules refused; the three POL-PRIV-002 rules enforce
    expect(rules.map((r) => r.doc_id)).toEqual([
      "POL-PRIV-002",
      "POL-PRIV-002",
      "POL-PRIV-002",
    ]);
    expect(documents.find((d) => d.doc_id === "POL-EXP-003")?.enforced).toBe(false);
    expect(documents.find((d) => d.doc_id === "POL-PRIV-002")?.enforced).toBe(true);
  });

  it("a normative clause with no matching rule aborts extraction (surfaced failure)", () => {
    const dir = mkdtempSync(join(tmpdir(), "corpus-"));
    writeFileSync(
      join(dir, "POL-TST-099.md"),
      `# POL-TST-099 — Manual de Teste\n\nDocumento de teste. Status: Verified.\n\n## §1.1 Cláusula normativa sem regra\n\nO comitê deve aprovar toda operação estruturada acima do teto.\n`,
    );
    expect(() => extractPolicies(dir)).toThrow(ExtractionError);
    try {
      extractPolicies(dir);
    } catch (e) {
      expect((e as ExtractionError).uncoveredClauses).toEqual(["POL-TST-099 §1.1"]);
    }
  });
});

describe("clause→rule provenance on decisions and audit [FR5.6]", () => {
  it("PolicyEvaluation.status reflects the real parsed doc status [R-06]", async () => {
    const engine = new LocalPolicyEngine();
    const persona = flagship();
    const op = makeOp("loungeBooking", persona);
    const decision = await engine.verify(op, makeCtx(persona));
    for (const e of decision.evaluated) {
      expect(e.status).toBe("Verified");
    }
  });

  it("PolicyDecision.evaluated carries source_clause for every rule checked", async () => {
    const engine = new LocalPolicyEngine();
    const persona = flagship();
    const op = makeOp("loungeBooking", persona);
    const decision = await engine.verify(op, makeCtx(persona));
    expect(decision.evaluated.length).toBeGreaterThan(0);
    for (const e of decision.evaluated) {
      expect(e.source_clause).toMatch(/^POL-[A-Z]+-\d+ §\d+\.\d+$/);
    }
  });

  it("a blocking decision exposes the blocking rule's clause ref", async () => {
    const engine = new LocalPolicyEngine();
    const persona = flagship();
    const op = makeOp("fxQuoteExecute", persona, { amount_usd: 400_000 });
    const decision = await engine.verify(op, makeCtx(persona));
    expect(decision.verdict).toBe("Transbordo");
    expect(decision.policy_id).toBe("RULE-FIN-ALCADA");
    expect(decision.source_clause).toBe("POL-FIN-001 §2.1");
  });

  it("audit entries expose clause refs — decision → rule → corporate clause", async () => {
    const dir = tmpAuditDir();
    const orch = new Orchestrator({
      semantic: new LocalSemanticLayer(),
      gateway: new LocalPolicyEngine(),
      auditDir: dir,
    });
    const { logger, auditTraceId } = orch.newAuditTrace("trace-clauses");
    await orch.handleToolCall(
      {
        tool: "fxQuoteExecute",
        persona_id: "P-001",
        args: { amount_usd: 400_000, currency_pair: "USD/EUR" },
        detected_intent: "FX above authority",
      },
      logger,
    );
    const trail = readAuditTrail(dir, auditTraceId);
    const decisionEntry = trail.find((e) => e.event_type === "policy_decision");
    expect(decisionEntry?.decision?.source_clause).toBe("POL-FIN-001 §2.1");
    const evaluated = decisionEntry?.payload?.["evaluated_clauses"] as { rule: string; source_clause: string }[];
    expect(evaluated.length).toBeGreaterThan(0);
    for (const c of evaluated) {
      expect(c.source_clause).toMatch(/^POL-[A-Z]+-\d+ §\d+\.\d+$/);
    }
    const transbordoEntry = trail.find((e) => e.event_type === "transbordo");
    expect(transbordoEntry?.decision?.source_clause).toBe("POL-FIN-001 §2.1");
  });

  it("an Allow decision still records clause provenance for the rules checked", async () => {
    const dir = tmpAuditDir();
    const orch = new Orchestrator({
      semantic: new LocalSemanticLayer(),
      gateway: new LocalPolicyEngine(),
      auditDir: dir,
    });
    const { logger, auditTraceId } = orch.newAuditTrace("trace-allow");
    const partner = await orch.buildPartnerParams("P-001");
    await orch.handleToolCall(
      { tool: "loungeBooking", persona_id: "P-001", args: { partner: "SkyLounge", ...partner } },
      logger,
    );
    const trail = readAuditTrail(dir, auditTraceId);
    const decisionEntry = trail.find((e) => e.event_type === "policy_decision");
    expect(decisionEntry?.decision?.verdict).toBe("Allow");
    const evaluated = decisionEntry?.payload?.["evaluated_clauses"] as { source_clause: string }[];
    expect(evaluated.map((c) => c.source_clause)).toEqual([
      "POL-PRIV-002 §2.1",
      "POL-PRIV-002 §2.2",
      "POL-PRIV-002 §3.1",
      "POL-PRIV-002 §3.2",
    ]);
  });
});
