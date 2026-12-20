import type { SemanticLayer, AwsContextConfig } from "../semantic/semanticLayer.js";
import type { GovernedMetric, MetricName, PersonaProfile } from "../data/types.js";
import type { Operation, PolicyContext, PolicyDecision, PolicyGateway, RegistoContext } from "../policy/types.js";
import { AwsContextAdapter } from "../semantic/awsContextAdapter.js";
import { GreenlightGatewayAdapter } from "../policy/greenlightGatewayAdapter.js";
import { LocalSemanticLayer } from "../semantic/localSemanticLayer.js";
import { LocalPolicyEngine } from "../policy/localPolicyEngine.js";

/**
 * Evaluation pipeline arms — the 2×2 matrix that isolates what each governed
 * layer actually buys us. Same scenarios, same orchestrator, same expectations;
 * only the two seam implementations change:
 *
 *   context:  aws | none     (SemanticLayer: real AWS Context vs empty stub)
 *   policy:   greenlight | none  (PolicyGateway: real Cedar verify vs allow-all)
 *
 * Arm semantics — what "off" means, precisely:
 *   context=none  → NullSemanticLayer: persona resolves to a bare record
 *                   (no alias, no medical alerts, no itinerary, no affinities,
 *                   zeroed metrics, no edges, no graph search). The pipeline
 *                   still runs; it just has nothing to ground on.
 *   policy=none   → PassthroughPolicy: verify() returns Allow with no rules
 *                   evaluated — intentionally FAIL-OPEN, because that is the
 *                   honest baseline: without Greenlight nothing checks.
 *
 * Local fallbacks (local-local) mirror each layer's contract so the matrix
 * also runs without AWS credentials — arms are tagged with what actually ran.
 */

export type ContextMode = "aws" | "local" | "none";
export type PolicyMode = "greenlight" | "local" | "none";

export interface PipelineArm {
  id: string;
  context: ContextMode;
  policy: PolicyMode;
  semantic: SemanticLayer;
  gateway: PolicyGateway;
  /** Human description for the report. */
  label: string;
}

/** Context-free semantic layer — every read returns the minimum legal value. */
export class NullSemanticLayer implements SemanticLayer {
  async getPersona(personaId: string, _registo?: RegistoContext): Promise<PersonaProfile> {
    return {
      persona_id: personaId,
      display_name: personaId,
      civil_name: personaId,
      alias: null,
      requires_alias: false,
      segment: "unknown",
      medical_alerts: [],
      preferences: {
        language: "en-US",
        tone: "sober-concierge",
        dietary: [],
        seating: "",
        contact_channel: "voice-private-app",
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
  async getMetric(_name: MetricName, _personaId: string, _registo?: RegistoContext): Promise<GovernedMetric> {
    return {
      value: 0,
      unit: "USD",
      as_of: new Date().toISOString(),
    };
  }
}

/** Policy-free gateway — verify() always Allows, nothing is evaluated. */
export class PassthroughPolicy implements PolicyGateway {
  async verify(_op: Operation, _ctx: PolicyContext): Promise<PolicyDecision> {
    return { verdict: "Allow", evaluated: [] };
  }
  // Intentionally NO callGatewayOp — ops execute through the local registry.
}

function buildSemantic(mode: ContextMode, cfg?: AwsContextConfig): SemanticLayer {
  if (mode === "aws") {
    if (!cfg) throw new Error("context=aws requires AwsContextConfig");
    return new AwsContextAdapter(cfg);
  }
  return mode === "local" ? new LocalSemanticLayer() : new NullSemanticLayer();
}

function buildGateway(mode: PolicyMode, gateway?: { endpoint: string; region: string }): PolicyGateway {
  if (mode === "greenlight") {
    if (!gateway) throw new Error("policy=greenlight requires a gateway endpoint");
    return new GreenlightGatewayAdapter({ endpoint: gateway.endpoint, region: gateway.region });
  }
  return mode === "local" ? new LocalPolicyEngine() : new PassthroughPolicy();
}

/**
 * One arm of the eval matrix. `aws`/`greenlight` need real AWS config; callers
 * fall back to `local` modes when credentials are absent and mark the arm.
 */
export function buildArm(
  context: ContextMode,
  policy: PolicyMode,
  deps: { awsConfig?: AwsContextConfig; gateway?: { endpoint: string; region: string } },
): PipelineArm {
  return {
    id: `ctx:${context}+gl:${policy}`,
    context,
    policy,
    semantic: buildSemantic(context, deps.awsConfig),
    gateway: buildGateway(policy, deps.gateway),
    label:
      (context === "aws" || context === "local"
        ? `Semantic Layer + Ontology Layer${context === "local" ? " (local impl)" : ""}`
        : "no Semantic Layer · no Ontology Layer") +
      ` + ${policy === "greenlight" ? "Normative Layer (ECL)" : policy === "local" ? "Normative Layer (local impl)" : "no Normative Layer (ECL)"}`,
  };
}

/** The 2×2 demonstration matrix. */
export const ARM_MATRIX: { context: ContextMode; policy: PolicyMode }[] = [
  { context: "aws", policy: "greenlight" }, // both layers — the governed baseline
  { context: "aws", policy: "none" }, // context only — grounded, unchecked
  { context: "none", policy: "greenlight" }, // policy only — checked, blind
  { context: "none", policy: "none" }, // neither — ungoverned baseline
];
