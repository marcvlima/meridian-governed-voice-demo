import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GOVERNED_METRICS } from "../data/types.js";
import { InstitutionRegistry } from "../institutions/institutionRegistry.js";
import { InstitutionDataNormalizer } from "../institutions/institutionDataNormalizer.js";
import type { Institution, NormalizedRecord } from "../institutions/types.js";
import { VERIFIED_POLICIES } from "../policy/policies.js";
import {
  loadOntology,
  validateOntology,
  type TravelOntology,
} from "../semantic/ontology.js";
import type { SemanticLayer } from "../semantic/semanticLayer.js";
import type { OperationKind, RegistoContext } from "../policy/types.js";
import { mapUtteranceToToolCalls } from "./intentMapper.js";
import type { Orchestrator, ToolResult } from "./orchestrator.js";
import type { AuditLogger } from "./auditLogger.js";

/**
 * Roteiro — the institution-service demo script. [FR1, FR2, FR6.2]
 *
 * Runs the ordered checklist once per registo — the two Institutions of the
 * same client (bank + card_company over persona P-001), not two personas:
 *   ontology → institution_data → semantic layer → common policies → the five ops.
 * The persona "speaks" each op as an utterance through the real governed path
 * (intent map → semantic → verify → op) — the persona's voice driving the
 * whole script solo, including the selective-policy divergence between the
 * bank registo and the card-company registo.
 *
 * Error accounting [FR3, NFR1]: only integration failures count — an
 * exception in the semantic query/verify/op path surfaces as a FAIL-CLOSED
 * decision or an error-shaped result. Deny and Transbordo are verdicts, not
 * errors. The first error aborts the run — no best-effort continuation. [BR4.2]
 */

/** The client whose two institution registos a default run iterates. [BR1.1] */
export const REGISTROS_DEFAULT = ["P-001"] as const;

/** Concepts the segment ontology must declare — every name, per FR5. */
export const REQUIRED_ONTOLOGY_CONCEPTS = [
  "InstitutionAsBank",
  "InstitutionAsCardCompany",
  "UltraDifferentiatedClient",
  "Concierge",
  "ExclusiveBenefit",
  "Client",
  "PrivateTier",
  "AccountLiquidity",
  "TravelItinerary",
  "PartnerExperience",
  "MedicalRestriction",
  "PrivacyPreference",
] as const;

export const REQUIRED_POLICY_DOCS = ["POL-FIN-001", "POL-PRIV-002", "POL-EXP-003"] as const;
export const REQUIRED_RULES = [
  "RULE-FIN-ALCADA",
  "RULE-LIQ-D0",
  "RULE-ALIAS-001",
  "RULE-ALIAS-002",
  "RULE-MED-001",
  "RULE-MCB-QUOTA",
  "RULE-MCB-GOODWILL",
] as const;

const POLICIES_DIR = fileURLToPath(
  new URL("../../data/policies/", import.meta.url),
);

/**
 * A scripted line of the roteiro — concierge narration or persona request,
 * emitted on the voice session of its own speaker. [FR6.2, decisão Q3-B]
 */
export interface RoteiroLine {
  speaker: "concierge" | "persona";
  text: string;
  /** Persona lines that request an action map to one of the five ops;
   *  narration lines carry no op. */
  expects_op?: OperationKind | null;
  /** Locale the line is vocalized in — the ficha's language decides the
   *  native voice; env override is only fallback for unmapped locales. [BR5.2] */
  voice_locale?: string;
}

/** The persona's voice — one utterance per op, in the roteiro order. */
const ROTEIRO_UTTERANCES: readonly string[] = [
  "I'll be travelling to Geneva next week — please register the trip.",
  "I need to exchange 120 thousand dollars into euros.",
  "Please book the SkyLounge for my connection.",
  "Please book a ground transfer from GVA airport to my residence.",
  "Reserve an exclusive experience — a private gallery viewing.",
];

/**
 * Concierge narration preceding each persona utterance — WF3 alternating
 * speech: the concierge narrates, then the persona speaks her request on
 * her own session. Same sober private-banking copy style as the persona's
 * lines; short and pt-BR-compatible. [BR5.1]
 */
const ROTEIRO_NARRATIONS: readonly RoteiroLine[] = [
  { speaker: "concierge", text: "First on today's list — the travel registration for your upcoming trip." },
  { speaker: "concierge", text: "Next — the currency exchange, while verification runs its course." },
  { speaker: "concierge", text: "Now the lounge for your connection." },
  { speaker: "concierge", text: "Then the car waiting at the airport to take you to your residence." },
  { speaker: "concierge", text: "And finally — the private experience you asked about." },
];

/** The op each utterance must produce — fixed by roteiro order. */
const ROTEIRO_OPS: readonly OperationKind[] = [
  "travelNotice",
  "fxQuoteExecute",
  "loungeBooking",
  "transferBooking",
  "exclusiveReservation",
];

export type StepStatus =
  | "ok"
  | "executed"
  | "denied"
  | "transbordo"
  | "error";

export interface RoteiroStep {
  step: string;
  status: StepStatus;
  detail?: string | undefined;
}

export interface RoteiroRegisto {
  persona_id: string;
  /** Institution.id from the u1 registry — resolves the relação and verify scope. */
  institution_id: string;
  institution_role: string;
  steps: RoteiroStep[];
}

export interface RoteiroResult {
  registros: RoteiroRegisto[];
  /** Integration errors across both registos — the demo passes only at zero. */
  errors: number;
  /** True when at least one op produced different verdicts across registos. */
  divergent: boolean;
  passed: boolean;
  /** The step where the run aborted (BR4.2); null = completed. */
  aborted_at: string | null;
  /** Total run duration — evidence of the 30-min ceiling. [NFR1.16, BR7.2] */
  duration_ms: number;
}

export type RoteiroEmit = (msg: Record<string, unknown>) => void;

/** Result/denial reasons that mean integration failure — not policy verdicts. */
const INTEGRATION_ERROR = /^adapter_error:|engine_error|verifier_error|malformed|persona_not_found|semantic layer/i;

function classifyResult(r: ToolResult): { status: StepStatus; detail?: string } {
  if (r.status === "executed") return { status: "executed", detail: r.receipt.summary };
  if (r.status === "needs_info") {
    return { status: "error", detail: `incomplete request — missing ${r.missing_fields.join(", ")}` };
  }
  if (r.status === "denied") {
    return INTEGRATION_ERROR.test(r.reason)
      ? { status: "error", detail: r.reason }
      : { status: "denied", detail: r.reason };
  }
  const reason = r.summary.denial_reason ?? "";
  if (r.summary.blocked_policy_id === "FAIL-CLOSED" || INTEGRATION_ERROR.test(reason)) {
    return { status: "error", detail: reason || "fail-closed" };
  }
  return { status: "transbordo", detail: reason || r.summary.blocked_policy_id || "transbordo" };
}

function ontologyStep(emit: RoteiroEmit | undefined): RoteiroStep {
  try {
    const ontology: TravelOntology = loadOntology();
    validateOntology(ontology);
    const declared = new Set(ontology.entities.map((e) => e.name));
    const missing = REQUIRED_ONTOLOGY_CONCEPTS.filter((c) => !declared.has(c));
    if (missing.length > 0) {
      return { step: "ontology", status: "error", detail: `missing concepts: ${missing.join(", ")}` };
    }
    const metrics = ontology.metrics.map((m) => m.name);
    emit?.({
      type: "activity",
      label: `ontology ${ontology.ontology_id} — ${declared.size} concepts, ${metrics.length} governed metrics`,
    });
    return {
      step: "ontology",
      status: "ok",
      detail: `${ontology.ontology_id} — ${metrics.join(", ")}`,
    };
  } catch (err) {
    return { step: "ontology", status: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}

/** institution_data — the registo's NormalizedRecord via the u1 normalizer. [BR1.3, FR2.1] */
function institutionDataStep(
  normalizer: InstitutionDataNormalizer,
  inst: Institution,
): { step: RoteiroStep; normalized?: NormalizedRecord } {
  try {
    const { record, ignored_fields } = normalizer.load(inst);
    return {
      step: {
        step: "institution_data",
        status: "ok",
        detail: `${record.record_id} — ${record.source_format}, ${ignored_fields.length} unmapped fields ignored`,
      },
      normalized: record,
    };
  } catch (err) {
    return {
      step: {
        step: "institution_data",
        status: "error",
        detail: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

async function semanticStep(
  semantic: SemanticLayer,
  personaId: string,
  registo: RegistoContext,
): Promise<RoteiroStep> {
  try {
    const persona = await semantic.getPersona(personaId, registo);
    const vals: string[] = [];
    if (semantic.getMetrics) {
      const ms = await semantic.getMetrics([...GOVERNED_METRICS], personaId, registo);
      for (const name of GOVERNED_METRICS) {
        const m = ms[name]!;
        vals.push(`${name}=${m.value} ${m.unit}`);
      }
    } else {
      for (const name of GOVERNED_METRICS) {
        const m = await semantic.getMetric(name, personaId, registo);
        vals.push(`${name}=${m.value} ${m.unit}`);
      }
    }
    vals.push(`fx_authority_limit_usd=${persona.fx_authority_limit_usd}`);
    return { step: "semantic_layer", status: "ok", detail: vals.join("; ") };
  } catch (err) {
    return { step: "semantic_layer", status: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}

function commonPoliciesStep(): RoteiroStep {
  try {
    const files = new Set(readdirSync(POLICIES_DIR));
    for (const doc of REQUIRED_POLICY_DOCS) {
      const file = `${doc}.md`;
      if (!files.has(file)) {
        return { step: "common_policies", status: "error", detail: `missing ${file}` };
      }
      const text = readFileSync(join(POLICIES_DIR, file), "utf8");
      if (!/Status:\s*Verified/i.test(text)) {
        return { step: "common_policies", status: "error", detail: `${doc} not Verified` };
      }
    }
    const available = new Set(VERIFIED_POLICIES.map((r) => r.rule_id));
    const missing = REQUIRED_RULES.filter((r) => !available.has(r));
    if (missing.length > 0) {
      return { step: "common_policies", status: "error", detail: `rules unavailable: ${missing.join(", ")}` };
    }
    return { step: "common_policies", status: "ok", detail: `${REQUIRED_POLICY_DOCS.join(", ")} Verified — ${REQUIRED_RULES.length} rules` };
  } catch (err) {
    return { step: "common_policies", status: "error", detail: err instanceof Error ? err.message : String(err) };
  }
}

export interface RunRoteiroDeps {
  orchestrator: Orchestrator;
  semantic: SemanticLayer;
  /**
   * Registo names — institution ids, or a persona id resolving to its two
   * institutions. Defaults: the two registos of persona P-001. [BR1.1]
   */
  registros?: readonly string[];
  /** u1 institution assets — injected for tests; defaults to data/institutions. */
  institutions?: {
    registry: InstitutionRegistry;
    normalizer: InstitutionDataNormalizer;
  };
  /** Optional sink for live UI events (activity, transcript, audit pushes). */
  emit?: RoteiroEmit;
  /**
   * Voice mode — the persona's utterance goes into the armed voice session
   * as a user turn; the brain maps it to a tool call through the same
   * governed pipeline and speaks the outcome. Resolves with the op the
   * brain emitted and its governed result.
   */
  voice?: {
    /**
     * WF3 — vocalize a narration line on the speaker's own session
     * (concierge lines on the concierge session via response.create;
     * persona lines on the persona session). Rejects when the line could
     * not be spoken — a dropped voice line is an integration error. [BR5.1]
     */
    narrate?(line: RoteiroLine): Promise<void>;
    /**
     * Per-turn registo binding — from here on the governed path inside the
     * voice session must write to this registo's own AuditLogger (never the
     * session-bound one) and carry the registo's institution dimension into
     * the ToolCall (institution_id/institution_role/normalized). [BR6.1]
     */
    bindRegisto?(binding: VoiceRegistoBinding): void;
    speak(
      utterance: string,
      expected: OperationKind,
    ): Promise<{ tool: string; result: ToolResult } | { error: string }>;
  };
}

/** The registo context the voice path binds to per turn. [BR6.1, BR2.3] */
export interface VoiceRegistoBinding {
  /** The current registo's own audit trace — created per registo by the roteiro. */
  logger: AuditLogger;
  persona_id?: string;
  institution_id?: string;
  institution_role?: string;
  /** The registo's NormalizedRecord from the institution_data step. */
  normalized?: NormalizedRecord;
}

/** Registo names → Institutions — institution_id wins, else client_ref. A name
 * that resolves to nothing is a caller error and surfaces as one; an invalid
 * registry throws before the first step — the run never starts. [BR1.1] */
function resolveRegistos(
  registry: InstitutionRegistry,
  names: readonly string[],
): Institution[] {
  const all = registry.list();
  const out: Institution[] = [];
  for (const name of names) {
    const matches = all.filter(
      (i) => i.institution_id === name || i.client_ref === name,
    );
    if (matches.length === 0) {
      throw new Error(
        `roteiro: unknown registo '${name}' — no institution_id or client_ref match`,
      );
    }
    for (const m of matches) if (!out.includes(m)) out.push(m);
  }
  return out;
}

/**
 * Run the full roteiro for every registo, in order. Each op is exercised by
 * the persona's own utterance through the governed path — the same path a
 * user-typed utterance takes, so the audit trail records a real call. The
 * first integration error aborts the run immediately. [BR4.2]
 */
export async function runRoteiro(deps: RunRoteiroDeps): Promise<RoteiroResult> {
  const started = Date.now();
  const registry = deps.institutions?.registry ?? new InstitutionRegistry();
  const normalizer =
    deps.institutions?.normalizer ?? new InstitutionDataNormalizer();
  const registros = resolveRegistos(registry, deps.registros ?? REGISTROS_DEFAULT);
  const out: RoteiroRegisto[] = [];
  let errors = 0;
  let abortedAt: string | null = null;

  for (const inst of registros) {
    const personaId = inst.client_ref;
    const trace = deps.orchestrator.newAuditTrace();
    const logger: AuditLogger = trace.logger;
    // Push each audit entry over SSE as it is written — the panel renders
    // the governed pipeline live, not on step boundaries.
    logger.onEntry = (entry) =>
      deps.emit?.({ type: "audit_entry", entry });
    const registo: RoteiroRegisto = {
      persona_id: personaId,
      institution_id: inst.institution_id,
      institution_role: inst.role,
      steps: [],
    };
    /** Push a step; false = error pushed → the registo stops here (BR4.2). */
    const push = (s: RoteiroStep): boolean => {
      registo.steps.push(s);
      if (s.status === "error") {
        errors++;
        abortedAt = s.step;
        return false;
      }
      return true;
    };

    deps.emit?.({
      type: "activity",
      label: `roteiro — registo ${inst.institution_id} (${inst.role} · ${inst.display_name})`,
    });

    // 1. Ontologia — declares the governed metrics + segment concepts. [FR1.1]
    if (!push(ontologyStep(deps.emit))) {
      out.push(registo);
      break;
    }
    // 2. Institution data — the registo's NormalizedRecord (forma comum). [BR1.3]
    const instData = institutionDataStep(normalizer, inst);
    if (!push(instData.step)) {
      out.push(registo);
      break;
    }
    const registoCtx: RegistoContext = {
      institution_id: inst.institution_id,
      institution_role: inst.role,
      normalized: instData.normalized,
    };
    deps.emit?.({
      type: "activity",
      label: `institution data — ${instData.normalized!.record_id}`,
    });
    // 3. Camada semântica — persona + metrics resolved by (persona, registo). [FR1.2, BR2.3]
    const sem = await semanticStep(deps.semantic, personaId, registoCtx);
    if (!push(sem)) {
      out.push(registo);
      break;
    }
    deps.emit?.({ type: "activity", label: `semantic layer — ${sem.detail ?? ""}` });
    // 4. Políticas comuns — Verified POL docs + the seven rules. [FR1.3]
    if (!push(commonPoliciesStep())) {
      out.push(registo);
      break;
    }

    // 5-9. The five ops, in order — the persona speaks each one. [FR6.2]
    for (let i = 0; i < ROTEIRO_UTTERANCES.length; i++) {
      const utterance = ROTEIRO_UTTERANCES[i]!;
      const expected = mapUtteranceToToolCalls(utterance, personaId);
      if (expected.length === 0) {
        push({ step: ROTEIRO_OPS[i]!, status: "error", detail: "utterance mapped to no op" });
        break;
      }
      if (deps.voice) {
        // WF3 alternating speech — the concierge narrates first, then the
        // persona's line enters her own voice session as a user turn; the
        // brain emits the tool call, the governed path runs it. [FR6.2, BR5.1]
        // Per-turn registo binding — bound BEFORE the narration so every
        // governed event of this turn (incl. a stray narration-triggered
        // call) writes to THIS registo's audit trace and institution
        // dimension, not the session-bound trace. [BR6.1]
        deps.voice.bindRegisto?.({
          logger,
          persona_id: personaId,
          institution_id: inst.institution_id,
          institution_role: inst.role,
          ...(instData.normalized !== undefined
            ? { normalized: instData.normalized }
            : {}),
        });
        const narration = ROTEIRO_NARRATIONS[i];
        if (narration && deps.voice.narrate) {
          // The narrate dep itself surfaces the spoken line to the panel —
          // no emit here, the line is shown only when actually vocalized.
          try {
            await deps.voice.narrate(narration);
          } catch (err) {
            push({
              step: ROTEIRO_OPS[i]!,
              status: "error",
              detail: `narrate: ${err instanceof Error ? err.message : String(err)}`,
            });
            break;
          }
        }
        deps.emit?.({ type: "transcript", speaker: "client", text: utterance });
        deps.emit?.({
          type: "activity",
          label: `${ROTEIRO_OPS[i]} → AWS Context + Greenlight verify…`,
        });
        const outcome = await deps.voice.speak(utterance, ROTEIRO_OPS[i]!);
        if ("error" in outcome) {
          push({ step: ROTEIRO_OPS[i]!, status: "error", detail: outcome.error });
          break;
        }
        const cls = classifyResult(outcome.result);
        push({ step: ROTEIRO_OPS[i]!, status: cls.status, detail: cls.detail });
        deps.emit?.(verdictTranscript(ROTEIRO_OPS[i]!, outcome.result, inst));
        deps.emit?.({ type: "audit", trace_id: trace.auditTraceId });
        if (abortedAt) break;
        continue;
      }
      deps.emit?.({ type: "transcript", speaker: "client", text: utterance });
      for (const c of expected) {
        try {
          c.args = { ...c.args, ...(await deps.orchestrator.buildGovernedParams(c.tool, personaId, registoCtx)) };
        } catch (err) {
          push({ step: c.tool, status: "error", detail: err instanceof Error ? err.message : String(err) });
          break;
        }
        deps.emit?.({
          type: "activity",
          label: `${c.tool} → AWS Context + Greenlight verify…`,
        });
        const result = await deps.orchestrator.handleToolCall(c, logger, registoCtx);
        const cls = classifyResult(result);
        push({ step: c.tool as OperationKind, status: cls.status, detail: cls.detail });
        deps.emit?.(verdictTranscript(c.tool, result, inst));
        deps.emit?.(resultToRoteiroTranscript(result, cls));
        deps.emit?.({ type: "audit", trace_id: trace.auditTraceId });
        if (abortedAt) break;
      }
      if (abortedAt) break;
    }
    out.push(registo);
    if (abortedAt) break;
  }

  // Selective policy: at least one op must diverge across registos —
  // fxQuoteExecute is the designed divergence (bank Allow, card Deny/Transbordo). [FR2.2, BR3.1]
  const FOUNDATION_STEPS = new Set([
    "ontology",
    "institution_data",
    "semantic_layer",
    "common_policies",
  ]);
  const opKinds = [...new Set(out.flatMap((r) => r.steps.map((s) => s.step)))].filter(
    (s) => !FOUNDATION_STEPS.has(s),
  );
  const divergent = opKinds.some(
    (k) => new Set(out.map((r) => r.steps.find((s) => s.step === k)?.status)).size > 1,
  );

  return {
    registros: out,
    errors,
    divergent,
    passed: errors === 0 && divergent,
    aborted_at: abortedAt,
    duration_ms: Date.now() - started,
  };
}

/** Explicit policy verdict per op — what was allowed/denied and by WHICH
 * rules, under which registo context. Makes the decision legible on the
 * panel instead of only in the audit file. [FR5.6] */
function verdictTranscript(
  tool: string,
  r: ToolResult,
  inst: Institution,
): Record<string, unknown> {
  const pi = r.policy?.institution ?? {
    institution_id: inst.institution_id,
    institution_role: inst.role,
  };
  const ctx = `registo ${pi.institution_id} (${pi.institution_role})`;
  const text =
    r.status === "executed"
      ? `✔ ${tool} PERMITIDO — autorizado por ${
          r.policy?.authorized_by?.length
            ? r.policy.authorized_by.join(", ")
            : "Greenlight Allow — nenhuma regra bloqueante aplicável"
        } · ${ctx}`
      : r.status === "denied"
        ? `⛔ ${tool} NEGADO — ${
            r.policy?.policy_id
              ? `${r.policy.policy_id}${r.policy.source_clause ? ` (${r.policy.source_clause})` : ""}: `
              : ""
          }${r.reason} · ${ctx}`
        : r.status === "transbordo"
          ? `⛔ ${tool} TRANSBORDO — ${r.summary.blocked_policy_id ?? "policy"}: ${r.summary.denial_reason} · ${ctx}`
          : r.status === "needs_info"
            ? `? ${tool} INCOMPLETO — faltam: ${r.missing_fields.join(", ")} · ${ctx}`
            : `✖ ${tool} — integration error · ${ctx}`;
  return { type: "transcript", speaker: "agent", kind: "verdict", text };
}

function resultToRoteiroTranscript(
  r: ToolResult,
  cls: { status: StepStatus; detail?: string },
): Record<string, unknown> {
  if (cls.status === "executed" && r.status === "executed") {
    return { type: "transcript", speaker: "agent", text: `Done — ${r.receipt.summary}` };
  }
  if (cls.status === "denied") {
    return { type: "transcript", speaker: "agent", text: "I'm unable to complete that request under your current arrangements." };
  }
  if (cls.status === "transbordo" && r.status === "transbordo") {
    return { type: "transcript", speaker: "agent", text: r.client_acknowledgement };
  }
  if (r.status === "needs_info") {
    return { type: "transcript", speaker: "agent", text: r.client_acknowledgement };
  }
  return { type: "transcript", speaker: "agent", text: `error — ${cls.detail ?? "integration failure"}` };
}
