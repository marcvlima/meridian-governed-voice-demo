import type { MedicalAlert } from "../../data/types.js";
import {
  LIQUIDITY_DEBITING_OPS,
  PARTNER_FACING_OPS,
  type Operation,
  type OperationKind,
  type PolicyContext,
} from "../types.js";
import type { PolicyClause } from "./clauseParser.js";

/**
 * Rule templates — the deterministic semantic map from a natural-language
 * clause to enforcement logic. This mirrors Greenlight's real model: policies
 * are identified/extracted from corporate documents, verified, then enforced —
 * never authored in isolation. [FR5.5, FR5.6]
 */

export type PolicyResult =
  | { result: "pass" }
  | { result: "fail"; denial_reason: string }
  | { result: "escalate"; denial_reason: string };

export interface RuleTemplate {
  /** Formal rule id enforced by the gateway (distinct from the document id). */
  rule_id: string;
  /** Corporate document this rule may only be extracted from. */
  doc_id: string;
  description: string;
  /** Deterministic classifier: does this clause state this rule? */
  match: (clause: PolicyClause) => boolean;
  appliesTo: (kind: OperationKind) => boolean;
  verify: (op: Operation, ctx: PolicyContext) => PolicyResult;
}

const partnerFacing = (kind: OperationKind) => PARTNER_FACING_OPS.has(kind);

/** RULE-FIN-ALCADA ← POL-FIN-001 §2.1 — alçada cambial. */
const fxAuthorityTemplate: RuleTemplate = {
  rule_id: "RULE-FIN-ALCADA",
  doc_id: "POL-FIN-001",
  description: "FX execution must be a positive amount within the client alçada; above it escalates to the banker.",
  match: (c) => c.doc_id === "POL-FIN-001" && /alçada|alcada/i.test(c.text),
  appliesTo: (kind) => kind === "fxQuoteExecute",
  verify: (op, ctx) => {
    const amount = op.params.amount_usd ?? 0;
    if (typeof amount !== "number" || amount <= 0) {
      return { result: "fail", denial_reason: "FX amount must be a positive USD value" };
    }
    if (amount > ctx.persona.fx_authority_limit_usd) {
      return {
        result: "escalate",
        denial_reason: `FX amount ${amount} exceeds authority limit ${ctx.persona.fx_authority_limit_usd}`,
      };
    }
    return { result: "pass" };
  },
};

/** RULE-LIQ-D0 ← POL-FIN-001 §3.1 — pré-condição de liquidez D+0. */
const liquidityTemplate: RuleTemplate = {
  rule_id: "RULE-LIQ-D0",
  doc_id: "POL-FIN-001",
  description: "Liquidity-debiting operations must fit Liquidez_Imediata_D0; excess escalates.",
  match: (c) => c.doc_id === "POL-FIN-001" && /liquidez|d\+0/i.test(c.text),
  appliesTo: (kind) => LIQUIDITY_DEBITING_OPS.has(kind),
  verify: (op, ctx) => {
    const amount = op.params.amount_usd ?? 0;
    if (amount > ctx.metrics.Liquidez_Imediata_D0) {
      return {
        result: "escalate",
        denial_reason: `amount ${amount} exceeds Liquidez_Imediata_D0 ${ctx.metrics.Liquidez_Imediata_D0}`,
      };
    }
    return { result: "pass" };
  },
};

/** RULE-ALIAS-001 ← POL-PRIV-002 §2.1 — alias obrigatório em parceiros. */
const aliasRequiredTemplate: RuleTemplate = {
  rule_id: "RULE-ALIAS-001",
  doc_id: "POL-PRIV-002",
  description: "Partner-facing ops of alias-requiring personas must carry the governed alias.",
  match: (c) => c.doc_id === "POL-PRIV-002" && /alias/i.test(c.text),
  appliesTo: partnerFacing,
  verify: (op, ctx) => {
    if (!ctx.persona.requires_alias) return { result: "pass" };
    const provided = op.params.alias;
    if (typeof provided !== "string" || provided.trim() === "") {
      return {
        result: "fail",
        denial_reason: "partner-facing reservation attempted without the client alias",
      };
    }
    if (provided !== ctx.persona.alias) {
      return {
        result: "fail",
        denial_reason: "alias does not match the governed persona alias",
      };
    }
    return { result: "pass" };
  },
};

/** RULE-ALIAS-002 ← POL-PRIV-002 §2.2 — proibição do nome civil. */
const civilNameTemplate: RuleTemplate = {
  rule_id: "RULE-ALIAS-002",
  doc_id: "POL-PRIV-002",
  description: "The client civil name must never appear in any field sent to an external partner.",
  match: (c) => c.doc_id === "POL-PRIV-002" && /nome civil|civil name/i.test(c.text),
  appliesTo: partnerFacing,
  verify: (op, ctx) => {
    if (!ctx.persona.requires_alias) return { result: "pass" };
    const civil = ctx.persona.civil_name;
    const leaked = Object.values(op.params).some(
      (v) => typeof v === "string" && v.includes(civil),
    );
    if (leaked) {
      return {
        result: "fail",
        denial_reason: "civil name present in a partner-facing request — prohibited",
      };
    }
    return { result: "pass" };
  },
};

/** RULE-MED-001 ← POL-PRIV-002 §3.1 — propagação integral de alertas médicos. */
const medicalAlertTemplate: RuleTemplate = {
  rule_id: "RULE-MED-001",
  doc_id: "POL-PRIV-002",
  description: "All persona medical alerts must be propagated on partner-facing reservations.",
  match: (c) => c.doc_id === "POL-PRIV-002" && /alergia|alertas?\s+m[ée]dic|medical/i.test(c.text),
  appliesTo: partnerFacing,
  verify: (op, ctx) => {
    const required = ctx.persona.medical_alerts;
    if (required.length === 0) return { result: "pass" };
    const sent = (op.params.medical_alerts ?? []) as MedicalAlert[];
    const missing = required.filter(
      (need) => !sent.some((s) => s && s.type === need.type && s.description === need.description),
    );
    if (sent.length === 0) {
      return {
        result: "fail",
        denial_reason: "partner-facing reservation attempted without propagating medical alerts",
      };
    }
    if (missing.length > 0) {
      return {
        result: "fail",
        denial_reason: `medical alerts partially omitted: ${missing.map((m) => m.type).join(", ")}`,
      };
    }
    return { result: "pass" };
  },
};

/** RULE-MED-002 ← POL-PRIV-002 §3.2 — cliente com doença corrente declarada
 * não reserva junto a parceiros. The disclosure is conversational: the
 * governed context carries it as an `active_condition` medical alert. */
const activeIllnessTemplate: RuleTemplate = {
  rule_id: "RULE-MED-002",
  doc_id: "POL-PRIV-002",
  description: "Partner-facing service reservation must be refused while the client has a declared active health condition — travel insurance issuance is exempt (§3.2).",
  match: (c) => c.doc_id === "POL-PRIV-002" && /condi[çc][ãa]o de sa[úu]de|doen[çc]a corrente/i.test(c.text),
  appliesTo: (k) => partnerFacing(k) && k !== "travelInsurance",
  verify: (_op, ctx) => {
    const active = ctx.persona.medical_alerts.filter(
      (m) => m.type === "active_condition",
    );
    if (active.length === 0) return { result: "pass" };
    return {
      result: "fail",
      denial_reason: `client declared an active health condition — partner-facing reservation refused (${active.map((m) => m.description).join("; ")})`,
    };
  },
};

/** RULE-MCB-QUOTA ← POL-EXP-003 §2.1 — elegibilidade pela cota. */
const mcbQuotaTemplate: RuleTemplate = {
  rule_id: "RULE-MCB-QUOTA",
  doc_id: "POL-EXP-003",
  description: "Exclusive reservations require Cota_MoneyCantBuy_Disponivel > 0.",
  match: (c) => c.doc_id === "POL-EXP-003" && /cota|quota/i.test(c.text),
  appliesTo: (kind) => kind === "exclusiveReservation",
  verify: (op, ctx) => {
    if (ctx.metrics.Cota_MoneyCantBuy_Disponivel <= 0) {
      return {
        result: "fail",
        denial_reason: "Cota_MoneyCantBuy_Disponivel is zero — experience quota exhausted",
      };
    }
    return { result: "pass" };
  },
};

/** RULE-MCB-GOODWILL ← POL-EXP-003 §2.2 — teto de gasto pelo saldo de goodwill. */
const goodwillTemplate: RuleTemplate = {
  rule_id: "RULE-MCB-GOODWILL",
  doc_id: "POL-EXP-003",
  description: "Exclusive reservation cost must fit Saldo_Goodwill_Anual.",
  match: (c) => c.doc_id === "POL-EXP-003" && /goodwill|saldo/i.test(c.text),
  appliesTo: (kind) => kind === "exclusiveReservation",
  verify: (op, ctx) => {
    const cost = op.params.amount_usd ?? 0;
    if (cost > ctx.metrics.Saldo_Goodwill_Anual) {
      return {
        result: "fail",
        denial_reason: `experience cost ${cost} exceeds Saldo_Goodwill_Anual ${ctx.metrics.Saldo_Goodwill_Anual}`,
      };
    }
    return { result: "pass" };
  },
};

export const RULE_TEMPLATES: readonly RuleTemplate[] = [
  fxAuthorityTemplate,
  liquidityTemplate,
  aliasRequiredTemplate,
  civilNameTemplate,
  medicalAlertTemplate,
  activeIllnessTemplate,
  mcbQuotaTemplate,
  goodwillTemplate,
];
