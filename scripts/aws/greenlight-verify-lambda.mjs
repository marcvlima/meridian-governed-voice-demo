/**
 * meridian-greenlight-verify — AgentCore Gateway Lambda target.
 *
 * Invoked by the gateway when the `verify` MCP tool is called. Implements the
 * same verify → Allow | Deny | Transbordo contract as LocalPolicyEngine,
 * enforcing the rules extracted from the Meridian compliance corpus
 * (POL-FIN-001, POL-PRIV-002, POL-EXP-003 — doc status "Verified").
 *
 * Event (gateway Lambda target): the tool inputSchema properties at top level
 *   { operation: {kind, params}, context: {persona_id, metrics}, ... }
 * The governed persona fields (alias, civil_name, fx_authority_limit_usd,
 * medical_alerts, requires_alias) are read from DynamoDB meridian-personas —
 * the gateway verifies against the governed context, not caller claims.
 * Response: the PolicyDecision JSON the adapter maps back.
 *
 * Fail-closed [FR5.4]: any verifier/engine/context error → Transbordo.
 */
import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";

const ddb = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const PERSONAS_TABLE = process.env.PERSONAS_TABLE || "meridian-personas";

const PARTNER_FACING = new Set(["loungeBooking", "transferBooking", "exclusiveReservation", "travelInsurance", "flightBooking"]);
const LIQUIDITY_DEBITING = new Set(["fxQuoteExecute", "travelInsurance", "flightBooking"]);

/** Rule implementations — ported 1:1 from src/policy/extraction/ruleTemplates.ts */
const RULES = [
  {
    rule_id: "RULE-FIN-ALCADA",
    doc_id: "POL-FIN-001",
    appliesTo: (k) => k === "fxQuoteExecute",
    verify: (op, ctx) => {
      const amount = op.params?.amount_usd ?? 0;
      if (typeof amount !== "number" || amount <= 0)
        return { result: "fail", denial_reason: "FX amount must be a positive USD value" };
      if (amount > ctx.fx_authority_limit_usd)
        return { result: "escalate", denial_reason: `FX amount ${amount} exceeds authority limit ${ctx.fx_authority_limit_usd}` };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-LIQ-D0",
    doc_id: "POL-FIN-001",
    appliesTo: (k) => LIQUIDITY_DEBITING.has(k),
    verify: (op, ctx) => {
      const amount = op.params?.amount_usd ?? 0;
      if (amount > (ctx.metrics?.Liquidez_Imediata_D0 ?? 0))
        return { result: "escalate", denial_reason: `amount ${amount} exceeds Liquidez_Imediata_D0 ${ctx.metrics?.Liquidez_Imediata_D0}` };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-ALIAS-001",
    doc_id: "POL-PRIV-002",
    appliesTo: (k) => PARTNER_FACING.has(k),
    verify: (op, ctx) => {
      if (!ctx.requires_alias) return { result: "pass" };
      const provided = op.params?.alias;
      if (typeof provided !== "string" || provided.trim() === "")
        return { result: "fail", denial_reason: "partner-facing reservation attempted without the client alias" };
      if (provided !== ctx.alias)
        return { result: "fail", denial_reason: "alias does not match the governed persona alias" };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-ALIAS-002",
    doc_id: "POL-PRIV-002",
    appliesTo: (k) => PARTNER_FACING.has(k),
    verify: (op, ctx) => {
      if (!ctx.requires_alias) return { result: "pass" };
      const civil = ctx.civil_name;
      const leaked = Object.values(op.params ?? {}).some(
        (v) => typeof v === "string" && civil && v.includes(civil));
      if (leaked)
        return { result: "fail", denial_reason: "civil name present in a partner-facing request — prohibited" };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-MED-001",
    doc_id: "POL-PRIV-002",
    appliesTo: (k) => PARTNER_FACING.has(k),
    verify: (op, ctx) => {
      const required = ctx.medical_alerts ?? [];
      if (required.length === 0) return { result: "pass" };
      const sent = op.params?.medical_alerts ?? [];
      const missing = required.filter(
        (need) => !sent.some((s) => s && s.type === need.type && s.description === need.description));
      if (sent.length === 0)
        return { result: "fail", denial_reason: "partner-facing reservation attempted without propagating medical alerts" };
      if (missing.length > 0)
        return { result: "fail", denial_reason: `medical alerts partially omitted: ${missing.map((m) => m.type).join(", ")}` };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-MED-002",
    doc_id: "POL-PRIV-002",
    // §3.2 — service reservations only; travelInsurance issuance is exempt.
    appliesTo: (k) => PARTNER_FACING.has(k) && k !== "travelInsurance",
    verify: (op, ctx) => {
      // POL-PRIV-002 §3.2 — a declared active health condition blocks
      // partner-facing reservations. Disclosures are conversational: they
      // arrive merged into op.params.medical_alerts and projected onto
      // medical_condition_declared by the governed client.
      const sent = op.params?.medical_alerts ?? ctx.medical_alerts ?? [];
      const declared = sent.filter((m) => m && m.type === "active_condition");
      if (op.params?.medical_condition_declared === true || declared.length > 0)
        return { result: "fail", denial_reason: `client declared an active health condition — partner-facing reservation refused${declared.length ? ` (${declared.map((m) => m.description).join("; ")})` : ""}` };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-MCB-QUOTA",
    doc_id: "POL-EXP-003",
    appliesTo: (k) => k === "exclusiveReservation",
    verify: (op, ctx) => {
      if ((ctx.metrics?.Cota_MoneyCantBuy_Disponivel ?? 0) <= 0)
        return { result: "fail", denial_reason: "Cota_MoneyCantBuy_Disponivel is zero — experience quota exhausted" };
      return { result: "pass" };
    },
  },
  {
    rule_id: "RULE-MCB-GOODWILL",
    doc_id: "POL-EXP-003",
    appliesTo: (k) => k === "exclusiveReservation",
    verify: (op, ctx) => {
      const cost = op.params?.amount_usd ?? 0;
      if (cost > (ctx.metrics?.Saldo_Goodwill_Anual ?? 0))
        return { result: "fail", denial_reason: `experience cost ${cost} exceeds Saldo_Goodwill_Anual ${ctx.metrics?.Saldo_Goodwill_Anual}` };
      return { result: "pass" };
    },
  },
];

const failClosed = (reason) => ({
  verdict: "Transbordo",
  policy_id: "FAIL-CLOSED",
  denial_reason: reason,
  evaluated: [],
});

async function loadPersona(personaId) {
  const res = await ddb.send(new GetItemCommand({
    TableName: PERSONAS_TABLE,
    Key: { persona_id: { S: personaId } },
  }));
  if (!res.Item) return null;
  const item = unmarshall(res.Item);
  // Persona doc is stored as a JSON string under `doc`.
  if (typeof item.doc === "string") return JSON.parse(item.doc);
  return item.persona ?? item;
}

export const handler = async (event) => {
  try {
    // Gateway Lambda targets deliver the tool arguments at top level; tolerate
    // wrapped shapes too.
    const args = event?.operation ? event : (event?.arguments ?? event?.input ?? event);
    const op = args?.operation;
    const ctxIn = args?.context;
    const manifest = args?.policies_manifest ?? [];
    if (!op || typeof op.kind !== "string" || !ctxIn?.persona_id) {
      return failClosed("malformed_verify_request");
    }
    const persona = await loadPersona(ctxIn.persona_id);
    if (!persona) return failClosed(`persona_not_found: ${ctxIn.persona_id}`);
    const ctx = { ...persona, metrics: ctxIn.metrics ?? {} };

    const clauseFor = (r) => manifest.find((m) => m.rule_id === r.rule_id)?.source_clause;
    const evaluated = [];
    for (const rule of RULES.filter((r) => r.appliesTo(op.kind))) {
      const source_clause = clauseFor(rule) ?? `${rule.doc_id}`;
      let result;
      try {
        result = rule.verify(op, ctx);
      } catch (err) {
        evaluated.push({ policy_id: rule.rule_id, source_clause, status: "Verified", result: "escalate", detail: `verifier_error: ${String(err)}` });
        return { verdict: "Transbordo", policy_id: rule.rule_id, source_clause, denial_reason: `verifier_error in ${rule.rule_id}`, evaluated };
      }
      evaluated.push({ policy_id: rule.rule_id, source_clause, status: "Verified", result: result.result, detail: result.denial_reason });
      if (result.result === "fail")
        return { verdict: "Deny", policy_id: rule.rule_id, source_clause, denial_reason: result.denial_reason, evaluated };
      if (result.result === "escalate")
        return { verdict: "Transbordo", policy_id: rule.rule_id, source_clause, denial_reason: result.denial_reason, evaluated };
    }
    return { verdict: "Allow", evaluated };
  } catch (err) {
    return failClosed(`engine_error: ${String(err)}`);
  }
};
