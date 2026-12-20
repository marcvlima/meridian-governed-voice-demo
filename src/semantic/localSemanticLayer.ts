import { loadPersonas } from "../data/personaStore.js";
import type {
  GovernedMetric,
  MetricName,
  PersonaProfile,
} from "../data/types.js";
import { GOVERNED_METRICS } from "../data/types.js";
import {
  loadOntology,
  resolveMetric,
  validateOntology,
  type TravelOntology,
} from "./ontology.js";
import {
  deriveMetricFromNormalized,
  registoFxAuthority,
  type ContextOffer,
  type SemanticLayer,
} from "./semanticLayer.js";
import type { RegistoContext } from "../policy/types.js";

/**
 * Fixture offers — the same rows the meridian_offers source carries, so the
 * local layer demonstrates the offer channel identically to the live one.
 * Scoped by institution like the real table.
 */
const LOCAL_OFFERS: (ContextOffer & { operation: string; institution: string })[] = [
  {
    offer_id: "OFR-CABIN-GRU-GIG",
    institution: "inst-meridian-bank",
    operation: "flightBooking",
    slot: "cabin_class",
    label_en: "Business cabin open on the São Paulo–Rio de Janeiro route this month",
    label_pt: "Cabine executiva disponível na rota São Paulo–Rio de Janeiro este mês",
  },
  {
    offer_id: "OFR-VCLASS-GVA",
    institution: "inst-meridian-bank",
    operation: "transferBooking",
    slot: "vehicle_tier",
    label_en: "Mercedes V-Class upgrade available in Geneva at goodwill rate",
    label_pt: "Upgrade para Mercedes V-Class disponível em Genebra a tarifa de goodwill",
  },
  {
    offer_id: "OFR-INS-PREMIUM",
    institution: "inst-aurora-card",
    operation: "travelInsurance",
    slot: "coverage_tier",
    label_en: "Premium coverage tier at preferred partner rate",
    label_pt: "Cobertura premium a tarifa preferencial do parceiro",
  },
];

/**
 * LocalSemanticLayer — dev/test implementation serving the same governed
 * metrics and persona context from data/personas/*.json. Contract-identical to
 * AwsContextAdapter so the swap is config-only. [FR4, FR4.1, FR4.2]
 *
 * Persona metric lookups resolve through the declarative ontology
 * (data/ontology/meridian-travel-ontology.json): the metric must be declared
 * and its resolution path walkable from the Client anchor. An invalid
 * ontology fails fast at construction — never serves ad-hoc answers.
 */
export class LocalSemanticLayer implements SemanticLayer {
  private readonly personas: Map<string, PersonaProfile>;
  private readonly ontology: TravelOntology;

  constructor(personas?: PersonaProfile[], ontology?: TravelOntology | string) {
    this.ontology =
      typeof ontology === "string"
        ? loadOntology(ontology)
        : (ontology ?? loadOntology());
    // Injected ontology objects are validated too — fail-fast is not bypassable.
    validateOntology(this.ontology);
    const list = personas ?? loadPersonas();
    this.personas = new Map(list.map((p) => [p.persona_id, p]));
  }

  async getPersona(personaId: string, registo?: RegistoContext): Promise<PersonaProfile> {
    const persona = this.personas.get(personaId);
    if (!persona) throw new Error(`semantic layer: unknown persona ${personaId}`);
    // A registo scopes the alçada to its own normalized common_payload — an
    // absent fx_authority_limit_usd means the institution grants none. [BR3.1]
    if (registo) {
      return {
        ...persona,
        fx_authority_limit_usd: registoFxAuthority(registo) ?? 0,
      };
    }
    return persona;
  }

  async getMetric(
    name: MetricName,
    personaId: string,
    registo?: RegistoContext,
  ): Promise<GovernedMetric> {
    if (!(GOVERNED_METRICS as readonly string[]).includes(name)) {
      // Defensive: only governed metric names may be queried — no ad-hoc
      // keys. Derived (correlated) metrics need the ledger source that only
      // the real AWS Context layer has — the local fixtures cannot compute
      // them and refuse rather than invent a value.
      throw new Error(`semantic layer: '${name}' is not a governed metric`);
    }
    // Resolve through the ontology's entity/relationship model (Client anchor
    // → owning entity) before serving the persona's governed value.
    const metric = resolveMetric(this.ontology, name as never);
    // Keyed by (persona, registo): the registo's NormalizedRecord is the
    // source — never the persona fixture alone. [BR2.3]
    if (registo) {
      return deriveMetricFromNormalized(
        name as never,
        registo.normalized,
        metric.unit,
      );
    }
    const persona = await this.getPersona(personaId);
    return persona.metrics[name as keyof typeof persona.metrics];
  }

  /** Fixture offer read — same (operation, institution) scoping as the table. */
  async getOffers(opKind: string, registo?: RegistoContext): Promise<ContextOffer[]> {
    return LOCAL_OFFERS.filter(
      (o) =>
        o.operation === opKind &&
        (!registo?.institution_id || o.institution === registo.institution_id),
    ).map(({ offer_id, slot, label_en, label_pt }) => ({
      offer_id,
      slot,
      label_en,
      label_pt,
    }));
  }
}
