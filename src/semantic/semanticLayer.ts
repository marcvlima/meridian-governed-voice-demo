import type {
  GovernedMetric,
  GovernedMetricName,
  MetricName,
  PersonaProfile,
} from "../data/types.js";
import type { RegistoContext } from "../policy/types.js";
import type { TravelOntology } from "./ontology.js";

export type { RegistoContext };

/**
 * SemanticLayer — the governed semantic layer (AWS Context). [FR4]
 *
 * Every eligibility, proactivity and liquidity decision MUST consume governed
 * metrics through this interface — zero ad-hoc inference by the LLM. [FR4.1, NFR4]
 */
export interface SemanticLayer {
  /**
   * Read a single governed metric for a persona. Throws if the metric is not
   * governed/known. When `registo` is given, the metric resolves keyed by
   * (persona, registo) — from the registo's NormalizedRecord, never a second
   * persona-keyed query. [BR2.3]
   */
  getMetric(
    name: MetricName,
    personaId: string,
    registo?: RegistoContext,
  ): Promise<GovernedMetric>;
  /**
   * Batch read of governed metrics — the layer may resolve the whole set in
   * ONE underlying read (ExecuteSql joins/aggregates across the connection's
   * tables in a single statement, so N metrics cost one round trip rather
   * than N cold query startups). [FR4.1]
   * Optional: layers without a batch path are fanned out per metric by the
   * caller. Returns a map keyed by metric name.
   */
  getMetrics?(
    names: MetricName[],
    personaId: string,
    registo?: RegistoContext,
  ): Promise<Record<string, GovernedMetric>>;
  /**
   * Read persona context: alias requirement, medical alerts, preferences,
   * itinerary. [FR4.2] When `registo` is given, the profile's
   * `fx_authority_limit_usd` resolves from the registo's normalized
   * common_payload — the per-institution alçada (BR3.1).
   */
  getPersona(personaId: string, registo?: RegistoContext): Promise<PersonaProfile>;
  /**
   * Context-graph traversal — relationship rows anchored at the persona
   * (affinities, itinerary, privacy rules, governed metric edges). Optional:
   * layers without an edge store skip it silently.
   */
  getEdges?(personaId: string): Promise<{ rel: string; label: string }[]>;
  /**
   * Graph search — SearchAgentContext over the Agent Context. The context
   * itself answers "which entities/operations match this query" — including
   * the GovernedOperation nodes that name the gateway tool for an intent.
   * Optional: layers without a graph backend return nothing.
   */
  searchContext?(
    query: string,
  ): Promise<{ nodeId: string; summary: string; nodeType?: string; score: number }[]>;
  /**
   * Long-term memory — append a client-stated note learned during the call.
   * Optional: layers without a writable backend skip it silently.
   */
  recordClientMemory?(personaId: string, note: string): Promise<void>;
  /**
   * Operation write-back — record an executed op in the client ledger so
   * derived metrics (liquidity, goodwill, quotas) reflect real state.
   * Optional: layers without a writable backend skip it silently.
   */
  recordLedgerEntry?(
    personaId: string,
    entry: {
      kind: string;
      amount_usd?: number;
      op_id: string;
      detail?: string;
      /** Registo under which the op ran — the debit is scoped to that
       * institution's accounts, never another registo's funds. */
      institution?: string;
    },
  ): Promise<void>;
  /**
   * Active partner offers for (institution, operation) — the next-best-offer
   * read. An optional slot surfaces to the client ONLY when the context says
   * an offer stands behind it; otherwise it defaults silently. Read-only,
   * never gated — offers ride the executed result, not the verify. [FR3.2]
   * Optional: layers without an offer store return nothing.
   */
  getOffers?(
    opKind: string,
    registo?: RegistoContext,
  ): Promise<ContextOffer[]>;
}

/** A live partner offer behind an optional op slot. */
export interface ContextOffer {
  offer_id: string;
  /** The optional slot this offer answers (cabin_class, vehicle_tier, ...) */
  slot: string;
  label_en: string;
  label_pt: string;
}

/**
 * The registo's fx authority (alçada) — resolves from its NormalizedRecord
 * `common_payload.fx_authority_limit_usd` (additive u1 field: declared on the
 * bank registo, absent on the card). Undefined when the field is absent or
 * not a number — an absent field means the registo grants no fx authority. [BR3.1]
 */
export function registoFxAuthority(registo: RegistoContext): number | undefined {
  const payload = (
    registo.normalized as { common_payload?: Record<string, unknown> } | undefined
  )?.common_payload;
  const v = payload?.["fx_authority_limit_usd"];
  return typeof v === "number" ? v : undefined;
}

/**
 * Derive a governed metric from the registo's NormalizedRecord — the
 * institution dimension of (persona, registo) resolution comes from the
 * common_payload loaded in institution_data, not a second metric query. [BR2.3]
 * Missing source fields resolve to 0: an unattested capacity is unavailable.
 */
export function deriveMetricFromNormalized(
  name: GovernedMetricName,
  normalized: unknown,
  unit: string,
): GovernedMetric {
  const rec = normalized as {
    common_payload?: {
      accounts?: { balance_usd?: unknown; settlement?: unknown }[] | unknown;
      tier?: { annual_mcb_quota?: unknown; goodwill_budget_annual_usd?: unknown } | null;
    };
    extracted_at?: unknown;
  } | undefined;
  const payload = rec?.common_payload;
  const as_of = typeof rec?.extracted_at === "string" ? rec.extracted_at : "";
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  if (name === "Liquidez_Imediata_D0") {
    const accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
    return {
      value: accounts.reduce(
        (s, a) => s + (a?.settlement === "D+0" ? num(a.balance_usd) : 0),
        0,
      ),
      unit,
      as_of,
    };
  }
  if (name === "Cota_MoneyCantBuy_Disponivel") {
    return { value: num(payload?.tier?.annual_mcb_quota), unit, as_of };
  }
  return { value: num(payload?.tier?.goodwill_budget_annual_usd), unit, as_of };
}

/** Narrow config seam for the real AWS Context adapter (managed service). */
export interface AwsContextConfig {
  /** Agent Context id — env: AWS_AGENT_CONTEXT_ID (e.g. ac-xxxx). */
  agentContextId: string;
  /** GLUE_DATA_CATALOG connection id/ARN linked to the context — env: AWS_CONTEXT_CONNECTION_ID. */
  connectionId: string;
  /** AWS region — env: AWS_REGION / AWS_CONTEXT_REGION. */
  region: string;
  /** AWS account id — builds the Glue table ARNs — env: AWS_ACCOUNT_ID. */
  accountId: string;
  /** Glue database the connection scopes — env: AWS_CONTEXT_GLUE_DB (default "meridian_context"). */
  glueDatabase?: string;
  /** Request timeout in ms (default 5000). */
  timeoutMs?: number;
  /**
   * Injectable AWS Context client for tests — a narrow seam matching the
   * SDK surface we consume (ExecuteSql). Defaults to @aws-sdk/client-context.
   */
  client?: AwsContextClientLike;
  /**
   * Declarative ontology — a loaded TravelOntology or a path to its JSON
   * document. Defaults to data/ontology/meridian-travel-ontology.json;
   * invalid → construction fails fast.
   */
  ontology?: TravelOntology | string;
}

/**
 * Narrow seam over @aws-sdk/client-context — only what the adapter consumes.
 * The real SDK client satisfies this structurally; tests inject a stub.
 */
export interface AwsContextClientLike {
  executeSql(input: {
    agentContextId: string;
    connectionId: string;
    query: {
      sql: {
        statement: string;
        tables: { glueTableArn: string }[];
      };
    };
  }): Promise<{
    columnMetadata?: { name?: string }[];
    rows?: { values?: Record<string, unknown>[] }[];
  }>;
  /** Optional — SearchAgentContext over the agent context graph. */
  searchAgentContext?(input: {
    agentContextId: string;
    query: string;
    searchType: "KEYWORD" | "SEMANTIC" | "AUTO";
    maxResults?: number;
    compact?: boolean;
  }): Promise<{
    items?: {
      nodeId?: string;
      summary?: string;
      score?: number;
      properties?: Record<string, unknown>;
    }[];
  }>;
  /** Optional — feedback loop: submit session traces for analysis. */
  putTrace?(input: {
    sessionId?: string;
    clientToken?: string;
    format: "OTEL" | "ANTHROPIC" | "BEDROCK_CONVERSE" | "KIRO";
    traceDocuments: Uint8Array[];
    agentContextArns: string[];
    traceMetadata?: Record<string, string> | undefined;
    accessControlConfig?: {
      accessControlList?: { access: "ALLOW" | "DENY"; principalId: string; principalType?: "USER" | "GROUP" }[];
    };
  }): Promise<{ sessionId?: string }>;
}
