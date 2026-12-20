/**
 * Data model — Meridian Line PoC.
 * All data is fictitious; personas live in data/personas/*.json. [FR9]
 */

/** A governed metric as exposed by the semantic layer (AWS Context). [FR4, FR4.1] */
export interface GovernedMetric {
  value: number;
  unit: string;
  as_of: string; // ISO-8601
}

/** The governed metric names consumed for eligibility/proactivity/liquidity. [FR4.1] */
export const GOVERNED_METRICS = [
  "Cota_MoneyCantBuy_Disponivel",
  "Saldo_Goodwill_Anual",
  "Liquidez_Imediata_D0",
] as const;

export type GovernedMetricName = (typeof GOVERNED_METRICS)[number];

/**
 * Derived metrics — computed live by the context layer as correlations across
 * tables (personas × ledger × accounts), never stored on the persona record.
 * Served by the real AWS Context layer; the local fixture layer cannot derive
 * them (no ledger source) and throws.
 */
export const DERIVED_METRICS = [
  "Alcada_FX_Restante_YTD",
  "Viagens_Ativas_Sem_Cobertura",
  "Peso_Liquidez_Imediata_Pct",
] as const;

export type DerivedMetricName = (typeof DERIVED_METRICS)[number];
export type MetricName = GovernedMetricName | DerivedMetricName;

export interface MedicalAlert {
  type: string;
  severity: "severe" | "moderate" | "mild";
  description: string;
}

export interface ItineraryEntry {
  entry_id: string;
  date: string;
  city: string;
  purpose: string;
  bookings: string[];
}

export interface PersonaProfile {
  persona_id: string;
  /** Name used in-client; never the civil name when requires_alias is set. */
  display_name: string;
  /** Civil name — MUST NEVER reach partner-facing ops or transbordo payloads when requires_alias. [invariant] */
  civil_name: string;
  /** Alias used on external partner reservations; null when not required. */
  alias: string | null;
  requires_alias: boolean;
  segment: string;
  /** Client nationality — distinct from the preferred interaction language. */
  nationality?: string;
  medical_alerts: MedicalAlert[];
  preferences: {
    /** Preferred interaction language — the concierge greets and responds in it. */
    language: string;
    tone: string;
    dietary: string[];
    seating: string;
    contact_channel: string;
  };
  affinities: string[];
  itinerary: ItineraryEntry[];
  /**
   * Registered people the client travels with (e.g. a girlfriend). Names must
   * be CONFIRMED per booking — a headcount or a bare relationship reference
   * ("my girlfriend") is not an identity, so the concierge gate holds
   * multi-traveler flight/insurance calls until each traveler is named.
   * Optional: personas without it behave exactly as before.
   */
  companions?: { name: string; relationship: string }[];
  metrics: Record<GovernedMetricName, GovernedMetric>;
  /** FX/financial authority ceiling (alçada) in USD — enforced deterministically by the policy gateway. */
  fx_authority_limit_usd: number;
  /** Which institution role this record (registo) acts as — the demo's two registos: "bank" and "card_company". [FR2] */
  institution_role?: "bank" | "card_company";
  /** Annual quotas backing the derived governed metrics (MCB quota, goodwill budget). */
  private_tier?: { tier_id: string; annual_mcb_quota: number; goodwill_budget_annual_usd: number };
  /** Long-term memory — things the client said on recent calls (learned context). */
  memory?: { ts: string; note: string }[];
}

const REQUIRED_PERSONA_FIELDS: (keyof PersonaProfile)[] = [
  "persona_id",
  "display_name",
  "civil_name",
  "alias",
  "requires_alias",
  "segment",
  "medical_alerts",
  "preferences",
  "affinities",
  "itinerary",
  "metrics",
  "fx_authority_limit_usd",
];

/** Structural validation for a persona fixture — throws on any missing/invalid field. */
export function assertPersonaProfile(raw: unknown): asserts raw is PersonaProfile {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("persona is not an object");
  }
  const p = raw as Record<string, unknown>;
  for (const field of REQUIRED_PERSONA_FIELDS) {
    if (!(field in p)) throw new Error(`persona missing field: ${field}`);
  }
  const metrics = p["metrics"] as Record<string, unknown>;
  for (const name of GOVERNED_METRICS) {
    const m = metrics[name] as GovernedMetric | undefined;
    if (!m || typeof m.value !== "number" || typeof m.unit !== "string") {
      throw new Error(`persona missing/invalid governed metric: ${name}`);
    }
  }
  if (typeof p["fx_authority_limit_usd"] !== "number") {
    throw new Error("persona fx_authority_limit_usd must be a number");
  }
}
