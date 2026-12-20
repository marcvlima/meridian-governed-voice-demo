import { randomUUID } from "node:crypto";
import type {
  GovernedMetric,
  GovernedMetricName,
  MedicalAlert,
  MetricName,
  PersonaProfile,
} from "../data/types.js";
import { InstitutionRegistry } from "../institutions/institutionRegistry.js";
import { InstitutionDataNormalizer } from "../institutions/institutionDataNormalizer.js";
import type { Institution } from "../institutions/types.js";
import { OPS_REGISTRY, type OpReceipt } from "../ops/operations.js";
import type {
  Operation,
  OperationKind,
  PolicyContext,
  PolicyDecision,
  PolicyGateway,
  RegistoContext,
  Verdict,
} from "../policy/types.js";
import {
  LIQUIDITY_DEBITING_OPS,
  PARTNER_FACING_OPS,
  REQUIRED_SLOTS,
  SURFACE_OPS,
} from "../policy/types.js";
import type { ContextOffer, SemanticLayer } from "../semantic/semanticLayer.js";
import { GOVERNED_METRICS } from "../data/types.js";
import { AuditLogger, type Clock } from "./auditLogger.js";
import {
  TransbordoHandler,
  type TransbordoSummary,
} from "./transbordoHandler.js";
import { createFillerController } from "./fillerPhrases.js";
import {
  companionNamesAck,
  conciergeLanguage,
  denialAck,
  denialCategory,
  needsInfoAck,
  proactiveOffer,
  type ConciergeLanguage,
} from "./conciergeStrings.js";

/**
 * Orchestrator — the Voice Live tool-call dispatcher. [FR3]
 *
 * Pipeline per tool call: governed semantic query → deterministic policy
 * verify → op execution (only on Allow) → audit. Also owns the proactivity
 * evaluator (money-can't-buy offer when governed metrics allow) and transbordo
 * routing. [FR3.1, FR3.2, FR5.2, FR2.2]
 */

export interface ToolCall {
  tool: OperationKind;
  persona_id: string;
  args: Operation["params"];
  /** What the brain believed the client asked for — used for detected_intent. */
  detected_intent?: string;
}

/** The policy basis attached to every governed result — which rules
 * authorized an Allow, which rule blocked a Deny/Transbordo, and the
 * institution context the policy was consulted under. [FR5.6, BR2.3] */
export interface PolicyEvidence {
  verdict: Verdict;
  /** Evaluated rules that passed — what authorized the Allow. */
  authorized_by?: string[];
  /** Blocking rule on Deny/Transbordo. */
  policy_id?: string;
  source_clause?: string;
  denial_reason?: string;
  /** The registo's institution context. */
  institution?: { institution_id: string; institution_role: string };
}

export type ToolResult =
  | {
      status: "executed";
      op_id: string;
      receipt: OpReceipt;
      audit_trace_id: string;
      policy?: PolicyEvidence;
      /** Live partner offers behind this op's optional slots — narrate in the
       * confirmation; absent when the context has none for (institution, op). */
      offers?: ContextOffer[];
    }
  | {
      status: "denied";
      op_id: string;
      reason: string;
      audit_trace_id: string;
      policy?: PolicyEvidence;
      /** Speakable line — the voice agent reports this verbatim, never silence. */
      client_acknowledgement?: string;
    }
  | {
      status: "transbordo";
      op_id: string;
      summary: TransbordoSummary;
      client_acknowledgement: string;
      audit_trace_id: string;
      policy?: PolicyEvidence;
    }
  | {
      /** The call was under-specified — required slots missing. Nothing ran:
       * no verify, no execution. The brain must ask the client for the
       * missing fields; it must never invent them. */
      status: "needs_info";
      op_id: string;
      missing_fields: string[];
      client_acknowledgement: string;
      audit_trace_id: string;
      policy?: PolicyEvidence;
    };

export interface OrchestratorDeps {
  semantic: SemanticLayer;
  gateway: PolicyGateway;
  auditDir: string;
  clock?: Clock;
  transbordo?: TransbordoHandler;
  /**
   * Op executor — when present, allowed ops run THROUGH this (e.g. the
   * AgentCore Gateway, where the Cedar policy engine authorizes the tool
   * call) instead of the local OPS_REGISTRY. Any throw degrades to
   * transbordo via the existing fail-closed path. [FR5.4]
   */
  opExecutor?: (op: Operation, decision: PolicyDecision) => Promise<OpReceipt>;
  /**
   * u1 institution assets — the registry the default registo is resolved from
   * and the normalizer that loads its NormalizedRecord. Defaults to
   * data/institutions. [BR1.1, BR1.3]
   */
  institutions?: {
    registry: InstitutionRegistry;
    normalizer: InstitutionDataNormalizer;
  };
}

/**
 * Minimal persona used only when the governed hop failed before the profile
 * could be read — `requires_alias` + alias = persona_id guarantees the
 * transbordo summary never emits a civil name for an unknown client. [R-01]
 */
function fallbackPersona(personaId: string): PersonaProfile {
  return {
    persona_id: personaId,
    display_name: personaId,
    civil_name: personaId,
    alias: personaId,
    requires_alias: true,
    segment: "unknown",
    medical_alerts: [],
    preferences: {
      language: "en-US",
      tone: "sober-concierge",
      dietary: [],
      seating: "",
      contact_channel: "",
    },
    affinities: [],
    itinerary: [],
    metrics: {
      Cota_MoneyCantBuy_Disponivel: { value: 0, unit: "experiences", as_of: "" },
      Saldo_Goodwill_Anual: { value: 0, unit: "USD", as_of: "" },
      Liquidez_Imediata_D0: { value: 0, unit: "USD", as_of: "" },
    },
    fx_authority_limit_usd: 0,
  };
}

/** Metrics each op kind must consume for its verification context. [FR4.1] */
export function metricsForOp(kind: OperationKind): GovernedMetricName[] {
  if (kind === "exclusiveReservation") {
    return ["Cota_MoneyCantBuy_Disponivel", "Saldo_Goodwill_Anual"];
  }
  if (LIQUIDITY_DEBITING_OPS.has(kind)) {
    return ["Liquidez_Imediata_D0"];
  }
  return [];
}

export class Orchestrator {
  private readonly transbordo: TransbordoHandler;
  private readonly registry: InstitutionRegistry;
  private readonly normalizer: InstitutionDataNormalizer;
  private readonly filler = createFillerController();
  private seq = 0;
  private institutionList: Institution[] | undefined;

  constructor(private readonly deps: OrchestratorDeps) {
    this.transbordo = deps.transbordo ?? new TransbordoHandler();
    this.registry = deps.institutions?.registry ?? new InstitutionRegistry();
    this.normalizer =
      deps.institutions?.normalizer ?? new InstitutionDataNormalizer();
  }

  private institutions(): Institution[] {
    return (this.institutionList ??= this.registry.list());
  }

  /**
   * The registo a governed call runs under — an explicit registo wins;
   * outside the roteiro the persona's `bank` institution is the default
   * registo. A persona with no registry institution gets no institution
   * dimension (legacy persona-only context). [BR2.3, BR6.1]
   */
  resolveRegisto(
    personaId: string,
    registo?: RegistoContext,
  ): RegistoContext | undefined {
    if (registo) return registo;
    // Default outside the roteiro: the bank registo is the documented
    // primary (plan step 6 — it owns the liquidity/quota lastro); fall back
    // to the first matching institution when no bank registo exists.
    const insts = this.institutions().filter((i) => i.client_ref === personaId);
    const inst = insts.find((i) => i.role === "bank") ?? insts[0];
    if (!inst) return undefined;
    return {
      institution_id: inst.institution_id,
      institution_role: inst.role,
      normalized: this.normalizer.load(inst).record,
    };
  }

  newAuditTrace(callId?: string): { auditTraceId: string; logger: AuditLogger } {
    const auditTraceId = callId ?? `call-${randomUUID()}`;
    return {
      auditTraceId,
      logger: new AuditLogger(auditTraceId, this.deps.auditDir, this.deps.clock),
    };
  }

  private nextTurnId(): string {
    return `turn-${++this.seq}`;
  }

  /**
   * Handle one brain tool call end-to-end under a registo — explicit registo
   * wins; outside the roteiro the persona's bank institution is the default.
   * The filler phrase is surfaced to the caller so the voice layer can speak
   * it during the governed hop.
   */
  async handleToolCall(
    call: ToolCall,
    logger: AuditLogger,
    registo?: RegistoContext,
  ): Promise<ToolResult & { filler?: string }> {
    const turnId = this.nextTurnId();
    const op: Operation = {
      op_id: `op-${randomUUID().slice(0, 8)}`,
      kind: call.tool,
      persona_id: call.persona_id,
      turn_id: turnId,
      audit_trace_id: logger.traceId,
      params: call.args,
    };

    logger.log({
      turn_id: turnId,
      event_type: "turn_start",
      persona_id: call.persona_id,
      payload: { tool: call.tool, detected_intent: call.detected_intent },
    });

    // Partner-slot hygiene — the brain must never pass a placeholder where a
    // partner name belongs ("convenient", "the best", "você escolhe"). A
    // placeholder is NOT a name: strip it so the op falls back to its
    // default/affinity choice instead of recording nonsense. [audit fix]
    const partner = call.args?.partner;
    if (typeof partner === "string" && PARTNER_PLACEHOLDERS.has(partner.trim().toLowerCase())) {
      delete call.args.partner;
    }

    // The tool surface is SURFACE_OPS — anything else is discarded at the
    // boundary, before verify. [BR7.1]
    if (!SURFACE_OPS.has(call.tool)) {
      const reason = `unsupported_tool: ${call.tool}`;
      logger.log({
        turn_id: turnId,
        event_type: "op_outcome",
        persona_id: call.persona_id,
        op: { op_id: op.op_id, kind: op.kind, status: "blocked" },
        payload: { reason },
      });
      return {
        status: "denied",
        op_id: op.op_id,
        reason,
        audit_trace_id: op.audit_trace_id,
        policy: { verdict: "Deny", denial_reason: reason },
        // Speakable — the voice agent must report the refusal, never go mute.
        client_acknowledgement: await this.personaLang(call.persona_id) === "pt-BR"
          ? "Receio que isso esteja fora dos serviços que posso providenciar por este canal."
          : "I'm afraid that's outside the services I can arrange on this line.",
      };
    }

    // Completeness gate — under-specified calls are held BEFORE the governed
    // hop: the brain must ask the client for the missing slots rather than
    // invent plausible values. This is the deterministic answer to argument
    // hallucination (e.g. fabricating a trip duration for insurance).
    const missing = missingSlots(call.tool, call.args);
    if (missing.length) {
      logger.log({
        turn_id: turnId,
        event_type: "op_outcome",
        persona_id: call.persona_id,
        op: { op_id: op.op_id, kind: op.kind, status: "blocked" },
        payload: { reason: "incomplete_request", missing_fields: missing },
      });
      return {
        status: "needs_info",
        op_id: op.op_id,
        missing_fields: missing,
        client_acknowledgement: needsInfoAck(
          missing,
          await this.personaLang(call.persona_id),
        ),
        audit_trace_id: op.audit_trace_id,
      };
    }

    // Companion gate — AFTER the required-slots check, still before the
    // governed hop. A headcount is not an identity: multi-traveler
    // flightBooking/travelInsurance calls must name who's traveling — a name
    // supplied by the client or confirmed against the persona's registered
    // companions. "My girlfriend" is a relationship, not a person; the call
    // stays needs_info until every traveler is named. Same needs_info
    // contract as the slot gate — nothing ran, the brain asks the client.
    if (COMPANION_GATED_OPS.has(call.tool) && needsCompanionNames(call.args)) {
      const registered = await this.registeredCompanionNames(call.persona_id);
      const lang = await this.personaLang(call.persona_id);
      if (registered.length) {
        logger.log({
          turn_id: turnId,
          event_type: "context_access",
          persona_id: call.persona_id,
          payload: {
            resource: "persona",
            target: call.persona_id,
            result: `${registered.length} registered companion(s) — ${registered.join(", ")}`,
          },
        });
      }
      logger.log({
        turn_id: turnId,
        event_type: "op_outcome",
        persona_id: call.persona_id,
        op: { op_id: op.op_id, kind: op.kind, status: "blocked" },
        payload: {
          reason: "unnamed_companions",
          missing_fields: ["companion_names"],
          registered_candidates: registered,
        },
      });
      return {
        status: "needs_info",
        op_id: op.op_id,
        missing_fields: ["companion_names"],
        client_acknowledgement: companionNamesAck(registered, lang),
        audit_trace_id: op.audit_trace_id,
      };
    }

    // Cross-cloud governed hop starts — emit a filler phrase in the client's
    // preferred language. [FR2.2]
    const lang = await this.personaLang(call.persona_id);
    const filler = this.filler.begin(lang);
    let result: ToolResult;
    let persona: PersonaProfile | null = null;
    const metrics = {} as Record<GovernedMetricName, number>;
    try {
      const reg = this.resolveRegisto(call.persona_id, registo);
      // Every entry of this governed hop names the institution context the
      // policy was consulted under. [BR2.3]
      if (reg) {
        logger.bindInstitution({
          institution_id: reg.institution_id,
          institution_role: reg.institution_role,
        });
      }
      // Persona + live partner offers for this op — independent reads, one
      // concurrent round. Offers ride the executed result so the brain can
      // name them in the confirmation; they never gate the verdict. [FR3.2]
      const [p, offers] = await Promise.all([
        this.deps.semantic.getPersona(call.persona_id, reg),
        this.deps.semantic.getOffers?.(call.tool, reg) ?? Promise.resolve([]),
      ]);
      persona = p;
      if (offers.length) {
        logger.log({
          turn_id: turnId,
          event_type: "context_access",
          persona_id: call.persona_id,
          payload: {
            resource: "offers",
            target: call.tool,
            result: `${offers.length} active offer(s) — ${offers.map((o) => o.slot).join(", ")}`,
          },
        });
      }
      // Conversational disclosures overlay the registered persona — a health
      // condition the client stated in-call gates partner ops like a
      // registered alert. [FR5.1, POL-PRIV-002 §3.2]
      const disclosed = this.disclosedAlerts(call.persona_id);
      if (persona && disclosed.length) {
        persona = {
          ...persona,
          medical_alerts: [...persona.medical_alerts, ...disclosed],
        };
      }
      // Context access is auditable — what was read and what came back.
      logger.log({
        turn_id: turnId,
        event_type: "context_access",
        persona_id: call.persona_id,
        payload: {
          resource: "persona",
          target: call.persona_id,
          result: persona
            ? `${persona.requires_alias ? (persona.alias ?? "?") : persona.display_name} — ${persona.medical_alerts.length} medical alert(s)${disclosed.length ? ` (+${disclosed.length} disclosed in-call)` : ""}`
            : "not found",
        },
      });

      // Consume governed metrics required by this op — one batched read when
      // the layer supports it, logged for audit. [FR4.1]
      const needed = metricsForOp(call.tool);
      const batch = await this.readMetrics(needed, call.persona_id, reg);
      for (const name of needed) {
        metrics[name] = batch[name]!.value;
        logger.logMetric(turnId, call.persona_id, name, batch[name]!.value, batch[name]!.unit);
      }

      const ctx: PolicyContext = {
        persona,
        metrics,
        ...(reg ? { institution: reg } : {}),
      };
      // The trail reads chronologically: op → context reads → evaluation
      // in-flight → decision → invocation → outcome. The evaluation marker
      // lands BEFORE the (slow) verify hop so the panel shows the wait.
      logger.log({
        turn_id: turnId,
        event_type: "policy_evaluation",
        persona_id: call.persona_id,
        payload: { tool: call.tool, gateway: "greenlight" },
      });
      const decision = await this.deps.gateway.verify(op, ctx);
      logger.logDecision(turnId, call.persona_id, decision, call.tool);

      // What authorized or blocked the op — surfaced on every result. [FR5.6]
      const evidence: PolicyEvidence = {
        verdict: decision.verdict,
        ...(decision.verdict === "Allow"
          ? {
              authorized_by: decision.evaluated
                .filter((ev) => ev.result === "pass")
                .map((ev) => ev.policy_id),
            }
          : {}),
        ...(decision.policy_id ? { policy_id: decision.policy_id } : {}),
        ...(decision.source_clause
          ? { source_clause: decision.source_clause }
          : {}),
        ...(decision.denial_reason
          ? { denial_reason: decision.denial_reason }
          : {}),
        ...(reg
          ? {
              institution: {
                institution_id: reg.institution_id,
                institution_role: reg.institution_role,
              },
            }
          : {}),
      };

      if (decision.verdict === "Allow") {
        logger.log({
          turn_id: turnId,
          event_type: "op_invocation",
          persona_id: call.persona_id,
          payload: {
            op_id: op.op_id,
            op_kind: op.kind,
            via: this.deps.opExecutor ? "greenlight_gateway" : "ops_registry",
          },
        });
        // Write context rides with the invocation — the governed op writes
        // its own ledger entries inside the same policy-authorized call. [BR6.2]
        const writeCtx = {
          persona_id: call.persona_id,
          detected_intent: call.detected_intent ?? "",
          authorized_by: decision.evaluated
            .filter((e) => e.result === "pass")
            .map((e) => e.policy_id)
            .join(", "),
          ...(reg?.institution_id ? { institution: reg.institution_id } : {}),
        };
        op.params = { ...op.params, ...writeCtx };
        const receipt = this.deps.opExecutor
          ? await this.deps.opExecutor(op, decision)
          : OPS_REGISTRY[call.tool](op, decision);
        logger.log({
          turn_id: turnId,
          event_type: "op_outcome",
          persona_id: call.persona_id,
          op: {
            op_id: op.op_id,
            kind: op.kind,
            status: "executed",
            receipt_id: receipt.receipt_id,
          },
          payload: { summary: receipt.summary },
        });
        // Ledger write-back — the governed op wrote its entries inside the
        // invocation (gateway path); the local path records here. [BR6.2]
        await this.recordOpLedger(call, op.audit_trace_id, decision, reg, logger, turnId, receipt);
        result = {
          status: "executed",
          op_id: op.op_id,
          receipt,
          audit_trace_id: op.audit_trace_id,
          policy: evidence,
          ...(offers.length ? { offers } : {}),
        };
      } else if (decision.verdict === "Deny") {
        logger.log({
          turn_id: turnId,
          event_type: "op_outcome",
          persona_id: call.persona_id,
          op: { op_id: op.op_id, kind: op.kind, status: "blocked" },
          payload: { reason: decision.denial_reason },
        });
        // The denied attempt is op consumption too — write it to the
        // context ledger with policy provenance. [BR6.2]
        await this.recordPolicyDenial(call, op.audit_trace_id, decision, reg, logger, turnId);
        result = {
          status: "denied",
          op_id: op.op_id,
          reason: decision.denial_reason ?? "policy_denied",
          audit_trace_id: op.audit_trace_id,
          policy: evidence,
          // Denial story depends on WHY: health refusals offer the client a
          // choice (leave aside or insist → banker); financial/benefit
          // refusals go straight to the transbordo story.
          client_acknowledgement: denialAck(
            denialCategory(decision.policy_id),
            conciergeLanguage(persona?.preferences?.language),
          ),
        };
      } else {
        // Transbordo — graceful handoff with complete structured summary. [FR7]
        const summary = this.transbordo.buildSummary({
          persona,
          detectedIntent: call.detected_intent ?? call.tool,
          decision,
          metricsSnapshot: metrics,
          conversationSummary: `turn ${turnId}: ${call.detected_intent ?? call.tool}`,
          auditTraceId: op.audit_trace_id,
        });
        logger.log({
          turn_id: turnId,
          event_type: "transbordo",
          persona_id: call.persona_id,
          op: { op_id: op.op_id, kind: op.kind, status: "transbordo" },
          decision: {
            verdict: decision.verdict,
            ...(decision.policy_id ? { policy_id: decision.policy_id } : {}),
            ...(decision.source_clause
              ? { source_clause: decision.source_clause }
              : {}),
            ...(decision.denial_reason
              ? { denial_reason: decision.denial_reason }
              : {}),
          },
          payload: summary as unknown as Record<string, unknown>,
        });
        await this.recordPolicyDenial(call, op.audit_trace_id, decision, reg, logger, turnId);
        result = {
          status: "transbordo",
          op_id: op.op_id,
          summary,
          client_acknowledgement: this.transbordo.clientAcknowledgement(persona),
          audit_trace_id: op.audit_trace_id,
          policy: evidence,
        };
      }
      return { ...result, filler };
    } catch (err) {
      // FAIL-CLOSED [R-01, FR5.4]: ANY exception or timeout inside the governed
      // hop — semantic-layer read, gateway verify or op execution — auto-blocks
      // the op and degrades gracefully to Transbordo. Never propagates, never
      // resolves to Allow.
      const reason = `adapter_error: ${err instanceof Error ? err.message : String(err)}`;
      const decision: PolicyDecision = {
        verdict: "Transbordo",
        policy_id: "FAIL-CLOSED",
        denial_reason: reason,
        evaluated: [],
      };
      logger.logDecision(turnId, call.persona_id, decision, call.tool);
      // The persona may be unavailable when the semantic layer itself failed —
      // fall back to the persona_id (never the civil name) for the summary.
      const safePersona = persona ?? fallbackPersona(call.persona_id);
      const summary = this.transbordo.buildSummary({
        persona: safePersona,
        detectedIntent: call.detected_intent ?? call.tool,
        decision,
        metricsSnapshot: metrics,
        conversationSummary: `turn ${turnId}: ${call.detected_intent ?? call.tool} — governed hop error, degraded to transbordo`,
        auditTraceId: op.audit_trace_id,
      });
      logger.log({
        turn_id: turnId,
        event_type: "transbordo",
        persona_id: call.persona_id,
        op: { op_id: op.op_id, kind: op.kind, status: "transbordo" },
        decision: {
          verdict: decision.verdict,
          ...(decision.policy_id ? { policy_id: decision.policy_id } : {}),
          ...(decision.denial_reason
            ? { denial_reason: decision.denial_reason }
            : {}),
        },
        payload: summary as unknown as Record<string, unknown>,
      });
      result = {
        status: "transbordo",
        op_id: op.op_id,
        summary,
        client_acknowledgement: this.transbordo.clientAcknowledgement(safePersona),
        audit_trace_id: op.audit_trace_id,
        policy: { verdict: "Transbordo", policy_id: "FAIL-CLOSED", denial_reason: reason },
      };
      return { ...result, filler };
    } finally {
      this.filler.end();
    }
  }

  /**
   * Handle a hybrid multi-intent turn: dispatch each tool call in order and
   * collect results. [FR3.1]
   */
  async handleTurn(
    calls: ToolCall[],
    logger: AuditLogger,
    registo?: RegistoContext,
  ): Promise<(ToolResult & { filler?: string })[]> {
    const results: (ToolResult & { filler?: string })[] = [];
    for (const call of calls) {
      results.push(await this.handleToolCall(call, logger, registo));
    }
    return results;
  }

  /**
   * Operation write-back — every executed op is recorded in the client's
   * ledger (extrato), so governed metrics derived from balances stay true.
   * Entries carry a deterministic op_id `run-<auditTraceId>-<entryKind>` —
   * stable between retries, unique per ledger entry. Awaited by the governed
   * path; failures propagate. [BR6.2]
   */
  /** Denied/transbordo attempt → context ledger as a `policy_denial` entry —
   * the attempt is op consumption: who asked, under which registo, denied by
   * which rule. Awaited like the executed write-back. [BR6.2] */
  private async recordPolicyDenial(
    call: ToolCall,
    auditTraceId: string,
    decision: PolicyDecision,
    reg: RegistoContext | undefined,
    logger: AuditLogger,
    turnId: string,
  ): Promise<void> {
    const inst = reg?.institution_id;
    const opId = `run-${auditTraceId}-policy_denial-${call.tool}`;
    const detail =
      `${call.tool} ${decision.verdict} by ${decision.policy_id ?? "policy"}` +
      `${decision.source_clause ? ` (${decision.source_clause})` : ""}` +
      `${decision.denial_reason ? ` — ${decision.denial_reason}` : ""}` +
      `${inst ? ` — registo ${inst}` : ""}`;
    // Denied op never executed — the denial record itself is a governed
    // gateway write (ops___recordPolicyDenial under the policy engine). [BR6.2]
    if (this.deps.gateway.callGatewayOp) {
      try {
        await this.deps.gateway.callGatewayOp("recordPolicyDenial", {
          persona_id: call.persona_id,
          denial_op_id: opId,
          detail,
          ...(inst ? { institution: inst } : {}),
        });
        logger.log({
          turn_id: turnId,
          event_type: "context_access",
          persona_id: call.persona_id,
          payload: { resource: "ledger", target: "policy_denial", result: `written — ${opId}` },
        });
        return;
      } catch (err) {
        logger.log({
          turn_id: turnId,
          event_type: "context_access",
          persona_id: call.persona_id,
          payload: { resource: "ledger", target: "policy_denial", result: `write failed — ${err instanceof Error ? err.message : err}` },
        });
        return;
      }
    }
    if (!this.deps.semantic.recordLedgerEntry) return;
    await this.deps.semantic.recordLedgerEntry(call.persona_id, {
      kind: "policy_denial",
      op_id: opId,
      detail,
    });
    logger.log({
      turn_id: turnId,
      event_type: "context_access",
      persona_id: call.persona_id,
      payload: { resource: "ledger", target: "policy_denial", result: `written — ${opId}` },
    });
  }

  private async recordOpLedger(
    call: ToolCall,
    auditTraceId: string,
    decision: PolicyDecision,
    reg: RegistoContext | undefined,
    logger: AuditLogger,
    turnId: string,
    receipt?: OpReceipt,
  ): Promise<void> {
    // Gateway path — the op wrote its entries inside the governed invocation
    // and reports them on the receipt; the trail records what the op wrote.
    const written = (
      receipt as { ledger_entries_written?: { kind: string; op_id: string }[] } | undefined
    )?.ledger_entries_written;
    if (written?.length) {
      for (const w of written) {
        logger.log({
          turn_id: turnId,
          event_type: "context_access",
          persona_id: call.persona_id,
          payload: { resource: "ledger", target: w.kind, result: `written — ${w.op_id}` },
        });
      }
      return;
    }
    if (!this.deps.semantic.recordLedgerEntry) return;
    const amt =
      typeof call.args["amount_usd"] === "number"
        ? (call.args["amount_usd"] as number)
        : undefined;
    const rules = decision.evaluated
      .filter((e) => e.result === "pass")
      .map((e) => e.policy_id);
    const detail =
      `${call.tool} — ${call.detected_intent ?? ""}` +
      (rules.length ? ` — authorized by ${rules.join(", ")}` : "");
    const entry = (kind: string, withAmount = false) => ({
      kind,
      ...(withAmount && amt !== undefined ? { amount_usd: amt } : {}),
      op_id: `run-${auditTraceId}-${kind}`,
      detail,
      ...(reg?.institution_id ? { institution: reg.institution_id } : {}),
    });
    const entries: ReturnType<typeof entry>[] = [];
    switch (call.tool) {
      case "fxQuoteExecute":
        entries.push(entry("fx_debit", true));
        break;
      case "transferBooking":
        entries.push(entry("transfer_debit"));
        break;
      case "loungeBooking":
        entries.push(entry("benefit_lounge"));
        break;
      case "exclusiveReservation":
        entries.push(entry("exclusive_reservation"));
        if (amt) entries.push(entry("goodwill_debit", true));
        break;
      case "travelNotice":
        entries.push(entry("travel_notice"));
        break;
      case "travelInsurance":
        entries.push(entry("insurance_premium", true));
        break;
      case "cancelBooking": {
        // Void, not a debit — the cancellation record names which booking it
        // voids so the void is auditable against the original entry. [BR6.2]
        const ref =
          call.args["booking_ref"] ??
          call.args["ledger_op_id"] ??
          call.args["receipt_id"];
        entries.push({
          ...entry("booking_cancellation"),
          detail: `${detail}${ref ? ` — voids ${ref}` : ""}`,
        });
        break;
      }
    }
    for (const e of entries) {
      await this.deps.semantic.recordLedgerEntry(call.persona_id, e);
      logger.log({
        turn_id: turnId,
        event_type: "context_access",
        persona_id: call.persona_id,
        payload: { resource: "ledger", target: e.kind, result: `written — ${e.op_id}` },
      });
    }
  }

  /**
   * Proactive offer evaluation — money-can't-buy offer surfaces ONLY when the
   * governed metrics allow. Pure governed-metric consumption; the LLM never
   * decides eligibility. [FR3.2, NFR4]
   */
  async evaluateProactiveOffer(
    personaId: string,
    turnId: string,
    logger: AuditLogger,
  ): Promise<{ offer: string | null; eligible: boolean }> {
    const [metrics, persona] = await Promise.all([
      this.readMetrics(
        ["Cota_MoneyCantBuy_Disponivel", "Saldo_Goodwill_Anual"],
        personaId,
      ),
      this.deps.semantic.getPersona(personaId),
    ]);
    const quota = metrics["Cota_MoneyCantBuy_Disponivel"]!;
    const goodwill = metrics["Saldo_Goodwill_Anual"]!;
    logger.logMetric(turnId, personaId, "Cota_MoneyCantBuy_Disponivel", quota.value, quota.unit);
    logger.logMetric(turnId, personaId, "Saldo_Goodwill_Anual", goodwill.value, goodwill.unit);

    const eligible = quota.value > 0 && goodwill.value > 0;
    const offer = eligible
      ? proactiveOffer(
          quota.value,
          persona.affinities[0] ?? "exclusive experiences",
          conciergeLanguage(persona.preferences?.language),
        )
      : null;
    logger.log({
      turn_id: turnId,
      event_type: "proactive_offer",
      persona_id: personaId,
      payload: { eligible, offer },
    });
    return { offer, eligible };
  }

  /**
   * Read-only governed-context query — the brain's `semanticQuery` tool. [FR4]
   * Serves persona context + all governed metrics through the semantic layer
   * (never ad-hoc values) and logs the consumption for audit linkage. No
   * policy verify — it executes no operation. The returned client identity is
   * alias-respecting: the civil name is never included. [FR4.1, FR4.2, NFR5]
   */
  async queryGovernedContext(
    personaId: string,
    logger: AuditLogger,
    query?: string,
  ): Promise<Record<string, unknown>> {
    const turnId = this.nextTurnId();
    // One concurrent round — persona, graph traversal, graph search and the
    // batched metric statement are independent context reads; serialized
    // they would stack cold query startups past the turn watchdog.
    const [persona, edges, contextMatches, metricsRaw] = await Promise.all([
      this.deps.semantic.getPersona(personaId),
      this.deps.semantic.getEdges
        ? this.deps.semantic.getEdges(personaId)
        : Promise.resolve([]),
      query && this.deps.semantic.searchContext
        ? this.deps.semantic.searchContext(query)
        : Promise.resolve(
            [] as { nodeId: string; summary: string; nodeType?: string; score: number }[],
          ),
      this.readMetrics([...GOVERNED_METRICS], personaId),
    ]);
    logger.log({
      turn_id: turnId,
      event_type: "context_access",
      persona_id: personaId,
      payload: {
        resource: "persona",
        target: personaId,
        result: `${persona.requires_alias ? (persona.alias ?? "?") : persona.display_name} — ${persona.medical_alerts.length} medical alert(s), ${persona.itinerary?.length ?? 0} itinerary leg(s)`,
      },
    });
    // Context-graph traversal — the agent navigating the persona's
    // relationship edges (affinities, itinerary, privacy rules, metrics).
    if (this.deps.semantic.getEdges) {
      logger.log({
        turn_id: turnId,
        event_type: "context_access",
        persona_id: personaId,
        payload: {
          resource: "edges",
          target: personaId,
          result: `${edges.length} relationship row(s) traversed${edges.length ? ` — ${[...new Set(edges.map((e) => e.rel.split("#")[0]))].slice(0, 6).join(", ")}` : ""}`,
        },
      });
    }
    // Graph search — the context answers which entities/operations match the
    // brain's query (e.g. "flight options" → GovernedOperation FlightBooking →
    // ops___flightBooking). The context directs to the tool; the brain routes.
    if (query && this.deps.semantic.searchContext) {
      logger.log({
        turn_id: turnId,
        event_type: "context_access",
        persona_id: personaId,
        payload: {
          resource: "graph_search",
          target: query.slice(0, 80),
          result: `${contextMatches.length} entit(ies) — ${contextMatches.slice(0, 4).map((m) => m.nodeType || (m.nodeId.split("%")[0]?.slice(0, 40) ?? "")).join(", ")}`,
        },
      });
    }
    const metrics: Record<string, { value: number; unit: string; as_of: string }> = {};
    for (const name of GOVERNED_METRICS) {
      const m = metricsRaw[name]!;
      metrics[name] = { value: m.value, unit: m.unit, as_of: m.as_of };
      logger.logMetric(turnId, personaId, name, m.value, m.unit);
    }
    logger.log({
      turn_id: turnId,
      event_type: "semantic_query",
      persona_id: personaId,
      payload: { metrics: Object.keys(metrics) },
    });
    return {
      client_name: persona.requires_alias
        ? (persona.alias ?? persona.persona_id)
        : persona.display_name,
      requires_alias: persona.requires_alias,
      segment: persona.segment,
      affinities: persona.affinities,
      itinerary: persona.itinerary,
      medical_alerts: persona.medical_alerts,
      preferences: persona.preferences,
      // The registered travel companions — the brain reads these names to
      // CONFIRM who's traveling ("is that Isabela?") before a multi-traveler
      // flight/insurance call can complete the companion gate. Read-only
      // context, never injected into Cedar-checked op params.
      registered_companions: persona.companions ?? [],
      metrics,
      context_matches: contextMatches.map((m) => ({
        entity: m.nodeType || m.nodeId,
        summary: m.summary,
        score: m.score,
      })),
    };
  }

  /** Conversational disclosures — health conditions the client states in the
   * call become governed context: they merge into the persona's medical
   * alerts for every subsequent verify (RULE-MED-002, RULE-MED-001). [FR5.1] */
  private readonly disclosures = new Map<string, MedicalAlert[]>();

  addClientDisclosure(personaId: string, alert: MedicalAlert): void {
    const list = this.disclosures.get(personaId) ?? [];
    if (!list.some((a) => a.type === alert.type && a.description === alert.description)) {
      list.push(alert);
    }
    this.disclosures.set(personaId, list);
  }

  private disclosedAlerts(personaId: string): MedicalAlert[] {
    return this.disclosures.get(personaId) ?? [];
  }

  /** The persona's preferred interaction language — used to localize every
   * client-facing string the pipeline speaks. Falls back to English when the
   * profile can't be read (fail-closed stays safe: a wrong-language ack is
   * never a policy risk). */
  private async personaLang(personaId: string): Promise<ConciergeLanguage> {
    try {
      const persona = await this.deps.semantic.getPersona(personaId);
      return conciergeLanguage(persona?.preferences?.language);
    } catch {
      return "en";
    }
  }

  /** Names of the persona's registered companions — the candidates the
   * needs_info acknowledgement offers for confirmation ("is that Isabela?").
   * Empty when the read fails: an unnamed-candidates ack is still correct —
   * the gate never fails closed over a context read. */
  private async registeredCompanionNames(personaId: string): Promise<string[]> {
    try {
      const persona = await this.deps.semantic.getPersona(personaId);
      return (persona.companions ?? [])
        .map((c) => c.name)
        .filter((n): n is string => typeof n === "string" && n.trim().length > 0);
    } catch {
      return [];
    }
  }

  /** Batch metric read — one statement for the whole set when the layer
   * supports it (ExecuteSql aggregates across the connection's tables in a
   * single query); otherwise fans out to per-metric reads. */
  private async readMetrics(
    names: MetricName[],
    personaId: string,
    registo?: RegistoContext,
  ): Promise<Record<string, GovernedMetric>> {
    if (this.deps.semantic.getMetrics) {
      return this.deps.semantic.getMetrics(names, personaId, registo);
    }
    const out: Record<string, GovernedMetric> = {};
    for (const name of names) {
      out[name] = await this.deps.semantic.getMetric(name, personaId, registo);
    }
    return out;
  }

  /** Project the governed context into op params — Cedar evaluates only what
   * rides on the request (`context.input`), so every lastro a rule needs
   * travels with the call, resolved under the registo corrente.
   * (POL-FIN-001 §2.1/§3.1, POL-EXP-003 §2.1/§2.2, POL-PRIV-002 §3.1/§3.2) */
  async buildGovernedParams(
    kind: OperationKind,
    personaId: string,
    registo?: RegistoContext,
    logger?: AuditLogger,
  ): Promise<Record<string, unknown>> {
    const params: Record<string, unknown> = {};
    const scope = registo?.institution_id ? ` · registo ${registo.institution_id}` : "";
    const logRead = (target: string, result: string) =>
      logger?.log({
        turn_id: "governed-params",
        event_type: "context_access",
        persona_id: personaId,
        payload: { resource: "metric", target, result: `${result}${scope}` },
      });
    // One concurrent round of context reads — the batched metric statement
    // plus whichever persona read the op kind needs. Sequential per-metric
    // reads would stack cold query startups past the turn watchdog.
    const metricNames = metricsForOp(kind);
    const [partner, metrics, fxPersona] = await Promise.all([
      PARTNER_FACING_OPS.has(kind) ? this.buildPartnerParams(personaId) : undefined,
      metricNames.length > 0
        ? this.readMetrics(metricNames, personaId, registo)
        : undefined,
      kind === "fxQuoteExecute"
        ? this.deps.semantic.getPersona(personaId, registo)
        : undefined,
    ]);
    if (partner) {
      Object.assign(params, partner);
      logRead("persona.alias+medical_alerts", `alias=${params["alias"] ?? "?"} · alerts=${(params["medical_alerts"] as unknown[]).length} · declared=${params["medical_condition_declared"]}`);
    }
    const liquidity = metrics?.["Liquidez_Imediata_D0"];
    if (liquidity) {
      params["liquidity_limit"] = liquidity.value;
      logRead("Liquidez_Imediata_D0", `${liquidity.value} ${liquidity.unit}`);
    }
    if (fxPersona) {
      params["fx_authority_limit"] = fxPersona.fx_authority_limit_usd ?? 0;
      logRead("fx_authority_limit_usd", `${params["fx_authority_limit"]} USD`);
    }
    const quota = metrics?.["Cota_MoneyCantBuy_Disponivel"];
    const goodwill = metrics?.["Saldo_Goodwill_Anual"];
    if (quota && goodwill) {
      params["mcb_quota"] = quota.value;
      params["goodwill_balance"] = goodwill.value;
      logRead("Cota_MoneyCantBuy_Disponivel", `${quota.value} ${quota.unit}`);
      logRead("Saldo_Goodwill_Anual", `${goodwill.value} ${goodwill.unit}`);
    }
    return params;
  }

  /** Ensure partner-facing ops carry the alias + medical alerts before verify.
   * `medical_condition_declared` projects the alert list to a flag Cedar can
   * evaluate — RULE-MED-002 forbids the op while it's true. */
  async buildPartnerParams(personaId: string): Promise<{
    alias?: string;
    medical_alerts: unknown[];
    medical_condition_declared: boolean;
  }> {
    const persona = await this.deps.semantic.getPersona(personaId);
    const alerts = [...persona.medical_alerts, ...this.disclosedAlerts(personaId)];
    return {
      // No-alias personas omit the key entirely — the Cedar op schema rejects
      // a JSON null where it declares a string, and a failed schema check is
      // a tool error → fail-closed Transbordo. Absent ≠ null.
      ...(persona.alias ? { alias: persona.alias } : {}),
      medical_alerts: alerts,
      medical_condition_declared: alerts.some(
        (m) => (m as { type?: string }).type === "active_condition",
      ),
    };
  }
}

/** Slot groups the call is missing — a group is satisfied when ANY of its
 * param names is present (non-empty). Unknown ops have no gate. */
function missingSlots(
  tool: OperationKind,
  params: Record<string, unknown> | undefined,
): string[] {
  const p = params ?? {};
  const groups = REQUIRED_SLOTS[tool] ?? [];
  const missing: string[] = [];
  for (const group of groups) {
    if (!group.some((name) => present(p[name]))) missing.push(group[0]!);
  }
  return missing;
}

function present(v: unknown): boolean {
  if (v == null) return false;
  if (typeof v === "string") return v.trim().length > 0;
  if (typeof v === "number") return Number.isFinite(v);
  // An explicitly-supplied array is a stated fact — `companions: []` means
  // "traveling solo", a complete answer (not an absent slot).
  if (Array.isArray(v)) return true;
  return true;
}

/** Ops that book transport/coverage for people — multi-traveler calls must
 * name every companion (the companion gate). */
const COMPANION_GATED_OPS: ReadonlySet<OperationKind> = new Set([
  "flightBooking",
  "travelInsurance",
]);

/** A companion entry is identity-complete only when it names a person: a
 * `{name, relationship}` object with a non-empty name, or a bare non-empty
 * string carrying the name itself. A relationship alone is not a person. */
function companionEntryNamed(entry: unknown): boolean {
  if (typeof entry === "string") return entry.trim().length > 0;
  if (entry !== null && typeof entry === "object") {
    const name = (entry as { name?: unknown }).name;
    return typeof name === "string" && name.trim().length > 0;
  }
  return false;
}

/** Does the call still need traveler names?
 * - `companions` array present → every entry must name a person;
 *   `companions: []` is an explicit "traveling solo" — complete.
 * - `companions` present but not an array → a stated reference that isn't a
 *   named list ("my girlfriend") — must resolve to names.
 * - no `companions` → `travelers` > 1 is a headcount, not an identity. */
function needsCompanionNames(
  params: Record<string, unknown> | undefined,
): boolean {
  const p = params ?? {};
  const comp = p["companions"];
  if (comp != null) {
    if (!Array.isArray(comp)) return present(comp);
    return comp.some((e) => !companionEntryNamed(e));
  }
  const t = p["travelers"];
  return typeof t === "number" && Number.isFinite(t) && t > 1;
}

/** Speakable question the brain relays verbatim — names exactly which facts
 * are missing so the model asks instead of inventing. */
/** `partner` arg values that are deferrals, not names — the brain turned
 * "choose the most convenient" into a literal partner string. Stripped
 * before the governed hop so ops fall back to their governed default. */
const PARTNER_PLACEHOLDERS = new Set([
  "convenient",
  "most convenient",
  "the most convenient",
  "mais conveniente",
  "o mais conveniente",
  "best",
  "the best",
  "o melhor",
  "any",
  "any partner",
  "qualquer",
  "qualquer um",
  "whatever",
  "cheapest",
  "mais barato",
  "you choose",
  "your choice",
  "você escolhe",
  "sua escolha",
]);

export { GOVERNED_METRICS };
