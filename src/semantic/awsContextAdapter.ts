import type {
  GovernedMetric,
  GovernedMetricName,
  MetricName,
  PersonaProfile,
} from "../data/types.js";
import { assertPersonaProfile } from "../data/types.js";
import {
  loadOntology,
  resolveMetric,
  validateOntology,
  type TravelOntology,
} from "./ontology.js";
import {
  type AwsContextClientLike,
  type AwsContextConfig,
  type ContextOffer,
  type SemanticLayer,
} from "./semanticLayer.js";
import type { RegistoContext } from "../policy/types.js";
import { isTransientHttpError, withRetry } from "../shared/withRetry.js";

/**
 * AwsContextAdapter — the REAL AWS Context managed service as the governed
 * semantic layer (the single source of truth for context reads). [FR4]
 *
 * Every read is an `ExecuteSql` call against the service's
 * `context.<region>.api.aws` endpoint — SQL over the Glue tables inside the
 * `meridian_context` database (the Agent Context's GLUE_DATA_CATALOG
 * connection). Metrics are DERIVED live as joins/correlations across
 * personas × accounts × ledger — nothing is a stored answer. [FR4.1, NFR4]
 *
 * Writes NEVER pass through this adapter: AWS Context is read-only over its
 * sources. Operation write-back and policy-denial/memory writes run as
 * governed ops on the AgentCore Gateway (ops___* tools under Cedar) — the
 * write ops update the same JSONL source the context reads.
 *
 * Registo-scoped resolution: when `registo` is present, account metrics
 * filter `label = institution_id` and ledger consumption filters
 * `institution = institution_id`; the alçada resolves from the registo's own
 * `accounts.fx_authority_limit_usd` column — absent means the institution
 * grants no fx authority. [BR2.3, BR3.1]
 */
export class AwsContextAdapter implements SemanticLayer {
  private readonly ontology: TravelOntology;
  private client: AwsContextClientLike | undefined;

  constructor(private readonly config: AwsContextConfig) {
    // Fail-fast: an invalid ontology means no governed metric can be trusted.
    this.ontology =
      typeof config.ontology === "string"
        ? loadOntology(config.ontology)
        : (config.ontology ?? loadOntology());
    validateOntology(this.ontology);
  }

  private table(name: string): string {
    return `arn:aws:glue:${this.config.region}:${this.config.accountId}` +
      `:table/${this.config.glueDatabase ?? "meridian_context"}/${name}`;
  }

  private async getClient(): Promise<AwsContextClientLike> {
    if (this.config.client) return this.config.client;
    if (!this.client) {
      // Lazy import so unit tests never load the SDK graph.
      const { ContextClient, ExecuteSqlCommand, PutTraceCommand, SearchAgentContextCommand } = await import(
        "@aws-sdk/client-context"
      );
      const real = new ContextClient({ region: this.config.region });
      this.client = {
        executeSql: (input) =>
          real.send(new ExecuteSqlCommand(input)) as never,
        putTrace: (input) =>
          real.send(new PutTraceCommand(input)) as never,
        searchAgentContext: (input) =>
          real.send(new SearchAgentContextCommand(input)) as never,
      };
    }
    return this.client;
  }

  private static cell(v: Record<string, unknown> | undefined): unknown {
    if (!v) return undefined;
    for (const k of [
      "stringValue",
      "longValue",
      "integerValue",
      "doubleValue",
      "booleanValue",
    ]) {
      if (v[k] !== undefined) return v[k];
    }
    return Object.values(v)[0];
  }

  /** One read-only SELECT over the connection's Glue tables. */
  private async sql(
    statement: string,
    tables: string[],
  ): Promise<Record<string, unknown>[]> {
    const client = await this.getClient();
    const run = () =>
      client.executeSql({
        agentContextId: this.config.agentContextId,
        connectionId: this.config.connectionId,
        query: {
          sql: {
            statement,
            tables: tables.map((glueTableArn) => ({ glueTableArn })),
          },
        },
      });
    const r = await withRetry(run, {
      shouldRetry: (e) =>
        isTransientHttpError(e) ||
        /Throttl|InternalServer|ServiceUnavailable/i.test(
          e instanceof Error ? e.name + e.message : String(e),
        ),
    });
    const cols = (r.columnMetadata ?? []).map((c) => c.name ?? "");
    return (r.rows ?? []).map((row) =>
      Object.fromEntries(
        cols.map((name, i) => [name, AwsContextAdapter.cell(row.values?.[i])]),
      ),
    );
  }

  private static num(v: unknown): number {
    return typeof v === "number" ? v : Number(v ?? 0);
  }

  private static esc(s: string): string {
    return s.replace(/'/g, "''");
  }

  /**
   * Governed metrics as SQL — every one a correlation across columns/tables,
   * computed at read time against the context's source data. The `value`
   * column name is the contract.
   */
  private metricSql(name: MetricName, personaId: string, inst?: string): { stmt: string; tables: string[] } {
    const P = AwsContextAdapter.esc(personaId);
    const A = this.table("meridian_accounts");
    const R = this.table("meridian_personas");
    const L = this.table("meridian_ledger");
    const instAcc = inst ? ` AND a."label"='${AwsContextAdapter.esc(inst)}'` : "";
    const instLed = inst ? ` AND l."institution"='${AwsContextAdapter.esc(inst)}'` : "";
    switch (name) {
      case "Liquidez_Imediata_D0":
        return {
          stmt: `SELECT COALESCE(SUM(a."balance_usd"),0) AS "value" FROM "${A}" a` +
            ` WHERE a."persona_id"='${P}' AND a."settlement"='D+0'${instAcc}`,
          tables: [A],
        };
      case "Saldo_Goodwill_Anual":
        return {
          stmt: `SELECT p."goodwill_budget_annual_usd" - COALESCE(SUM(l."amount_usd"),0) AS "value"` +
            ` FROM "${R}" p LEFT JOIN "${L}" l ON l."persona_id"=p."persona_id"` +
            ` AND l."kind"='goodwill_debit'${instLed}` +
            ` WHERE p."persona_id"='${P}' GROUP BY p."goodwill_budget_annual_usd"`,
          tables: [R, L],
        };
      case "Cota_MoneyCantBuy_Disponivel":
        return {
          stmt: `SELECT p."annual_mcb_quota" - COUNT(l."entry_id") AS "value"` +
            ` FROM "${R}" p LEFT JOIN "${L}" l ON l."persona_id"=p."persona_id"` +
            ` AND l."kind"='exclusive_reservation'${instLed}` +
            ` WHERE p."persona_id"='${P}' GROUP BY p."annual_mcb_quota"`,
          tables: [R, L],
        };
      case "Alcada_FX_Restante_YTD":
        // Registo-scoped: the institution's own alçada column minus the fx it
        // spent under that registo. Unscoped: persona ceiling minus all fx.
        return inst
          ? {
              stmt: `SELECT COALESCE(MAX(a."fx_authority_limit_usd"),0) - COALESCE(SUM(l."amount_usd"),0) AS "value"` +
                ` FROM "${A}" a LEFT JOIN "${L}" l ON l."persona_id"=a."persona_id"` +
                ` AND l."kind"='fx_debit'${instLed}` +
                ` WHERE a."persona_id"='${P}'${instAcc}`,
              tables: [A, L],
            }
          : {
              stmt: `SELECT p."fx_authority_limit_usd" - COALESCE(SUM(l."amount_usd"),0) AS "value"` +
                ` FROM "${R}" p LEFT JOIN "${L}" l ON l."persona_id"=p."persona_id" AND l."kind"='fx_debit'` +
                ` WHERE p."persona_id"='${P}' GROUP BY p."fx_authority_limit_usd"`,
              tables: [R, L],
            };
      case "Viagens_Ativas_Sem_Cobertura":
        return {
          stmt: `SELECT p."future_trip_count" - COUNT(l."entry_id") AS "value"` +
            ` FROM "${R}" p LEFT JOIN "${L}" l ON l."persona_id"=p."persona_id"` +
            ` AND l."kind"='travel_insurance'${instLed}` +
            ` WHERE p."persona_id"='${P}' GROUP BY p."future_trip_count"`,
          tables: [R, L],
        };
      case "Peso_Liquidez_Imediata_Pct":
        return {
          stmt: `SELECT CASE WHEN COALESCE(SUM(a."balance_usd"),0)=0 THEN 0` +
            ` ELSE 100.0 * SUM(CASE WHEN a."settlement"='D+0' THEN a."balance_usd" ELSE 0 END)` +
            ` / SUM(a."balance_usd") END AS "value"` +
            ` FROM "${A}" a WHERE a."persona_id"='${P}'${instAcc}`,
          tables: [A],
        };
      default:
        throw new Error(`semantic layer: '${name}' is not a governed metric`);
    }
  }

  /** Units for the derived metrics — computed-only, not ontology entities. */
  private static readonly DERIVED_UNITS: Record<string, string> = {
    Alcada_FX_Restante_YTD: "USD",
    Viagens_Ativas_Sem_Cobertura: "trips",
    Peso_Liquidez_Imediata_Pct: "%",
  };

  async getMetric(
    name: MetricName,
    personaId: string,
    registo?: RegistoContext,
  ): Promise<GovernedMetric> {
    return (await this.getMetrics([name], personaId, registo))[name]!;
  }

  /**
   * Batch governed metrics in ONE ExecuteSql statement — each metric rides
   * as a scalar subquery column, and the engine joins/aggregates across the
   * connection's tables (up to 10 per statement) in a single round trip.
   * This is the documented query pattern for structured sources; per-metric
   * statements would pay a cold query startup each and can exceed the
   * production turn watchdog on partner-facing calls. [FR4.1]
   */
  async getMetrics(
    names: MetricName[],
    personaId: string,
    registo?: RegistoContext,
  ): Promise<Record<string, GovernedMetric>> {
    const inst = registo?.institution_id;
    const uniq = [...new Set(names)];
    // An op that needs no metrics must not emit a statement — `SELECT ` with
    // zero columns and an empty table list is rejected at the gateway.
    if (!uniq.length) return {};
    const parts = uniq.map((name) => {
      const { stmt, tables } = this.metricSql(name, personaId, inst);
      return { name, expr: `(${stmt}) AS "${name}"`, tables };
    });
    const stmt = `SELECT ${parts.map((p) => p.expr).join(", ")}`;
    const tables = [...new Set(parts.flatMap((p) => p.tables))];
    const rows = await this.sql(stmt, tables);
    const as_of = new Date().toISOString();
    const out: Record<string, GovernedMetric> = {};
    for (const name of uniq) {
      // Canonical metrics resolve unit/entity through the ontology; derived
      // metrics carry their unit here. Either way the SERVICE computes the
      // value — the metric is a derivation, never a stored answer.
      const unit =
        AwsContextAdapter.DERIVED_UNITS[name] ??
        resolveMetric(this.ontology, name as GovernedMetricName).unit;
      out[name] = {
        value: AwsContextAdapter.num(rows[0]?.[name]),
        unit,
        as_of,
      };
    }
    return out;
  }

  async getPersona(personaId: string, registo?: RegistoContext): Promise<PersonaProfile> {
    const R = this.table("meridian_personas");
    const rows = await this.sql(
      `SELECT p."doc" FROM "${R}" p WHERE p."persona_id"='${AwsContextAdapter.esc(personaId)}'`,
      [R],
    );
    const doc = rows[0]?.["doc"];
    if (typeof doc !== "string") {
      throw new Error(`semantic layer: unknown persona ${personaId}`);
    }
    const raw: unknown = JSON.parse(doc);
    assertPersonaProfile(raw);
    if (registo) {
      // Registo-scoped alçada — the institution's own column on the accounts
      // table; absent means the registo grants no fx authority. [BR3.1]
      const A = this.table("meridian_accounts");
      const ax = await this.sql(
        `SELECT COALESCE(MAX(a."fx_authority_limit_usd"),0) AS "fx" FROM "${A}" a` +
          ` WHERE a."persona_id"='${AwsContextAdapter.esc(personaId)}'` +
          ` AND a."label"='${AwsContextAdapter.esc(registo.institution_id)}'`,
        [A],
      );
      return { ...raw, fx_authority_limit_usd: AwsContextAdapter.num(ax[0]?.["fx"]) };
    }
    return raw;
  }

  /** Context-graph traversal — the persona's anchored relationship rows. */
  async getEdges(personaId: string): Promise<{ rel: string; label: string }[]> {
    const E = this.table("meridian_context_edges");
    const rows = await this.sql(
      `SELECT e."rel_target", e."label" FROM "${E}" e` +
        ` WHERE e."src"='${AwsContextAdapter.esc(personaId)}'`,
      [E],
    );
    return rows.map((r) => {
      const relTarget = String(r["rel_target"] ?? "");
      const rel = relTarget.includes("#")
        ? relTarget.slice(0, relTarget.indexOf("#"))
        : relTarget;
      return { rel, label: String(r["label"] ?? "") };
    });
  }

  /**
   * Active partner offers for (institution, operation) — the next-best-offer
   * read. One SELECT over the offers table; rows scoped by institution so a
   * registo sees only its own institution's live offers. [FR3.2]
   */
  async getOffers(opKind: string, registo?: RegistoContext): Promise<ContextOffer[]> {
    const O = this.table("meridian_offers");
    const inst = registo?.institution_id;
    const rows = await this.sql(
      `SELECT o."offer_id", o."slot", o."offer_label_en", o."offer_label_pt"` +
        ` FROM "${O}" o` +
        ` WHERE o."operation"='${AwsContextAdapter.esc(opKind)}'` +
        ` AND o."offer_ativa"=true` +
        (inst ? ` AND o."institution"='${AwsContextAdapter.esc(inst)}'` : ""),
      [O],
    );
    return rows.map((r) => ({
      offer_id: String(r["offer_id"] ?? ""),
      slot: String(r["slot"] ?? ""),
      label_en: String(r["offer_label_en"] ?? ""),
      label_pt: String(r["offer_label_pt"] ?? ""),
    }));
  }

  /**
   * Graph search — the context itself answers which entities match a query.
   * This is how an intent like "flight options" finds the GovernedOperation
   * node that names the gateway tool (ops___flightBooking): the context
   * directs to the operation instead of the brain guessing. [FR4.3]
   */
  async searchContext(
    query: string,
  ): Promise<{ nodeId: string; summary: string; nodeType?: string; score: number }[]> {
    const client = await this.getClient();
    if (!client.searchAgentContext) return [];
    const r = await withRetry(
      () =>
        client.searchAgentContext!({
          agentContextId: this.config.agentContextId,
          query,
          searchType: "AUTO",
          maxResults: 8,
          compact: false,
        }),
      {
        shouldRetry: (e) =>
          isTransientHttpError(e) ||
          /Throttl|InternalServer|ServiceUnavailable/i.test(
            e instanceof Error ? e.name + e.message : String(e),
          ),
      },
    );
    return (r.items ?? [])
      .filter((i) => i.nodeId)
      .map((i) => ({
        nodeId: i.nodeId!,
        summary: i.summary ?? "",
        nodeType: String(i.properties?.["nodeType"] ?? ""),
        score: i.score ?? 0,
      }));
  }

  /**
   * Feedback loop — submit the finished session's trace so trace analysis
   * can extract learnings. Called when a call/session ends (the API contract:
   * "when an agent finishes a task or session worth learning from"), never
   * per operation. The audit trail maps to BEDROCK_CONVERSE — one document
   * per message: client utterances are user turns; agent replies and every
   * governed event (context reads, policy decisions, op invocations,
   * outcomes) fold into assistant turns. [FR8.1]
   */
  async submitSessionTrace(input: {
    sessionId: string;
    entries: {
      event_type: string;
      payload?: Record<string, unknown>;
      metric?: { name: string; value: number; unit: string };
      decision?: { verdict: string; policy_id?: string; source_clause?: string; denial_reason?: string };
      op?: { op_id: string; kind: string; status: string; receipt_id?: string };
    }[];
    metadata?: Record<string, string>;
  }): Promise<string | undefined> {
    const client = await this.getClient();
    if (!client.putTrace) return undefined;
    const docs: Uint8Array[] = [];
    const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    for (const e of input.entries) {
      if (e.event_type === "transcript") {
        const speaker = String(e.payload?.["speaker"] ?? "");
        const text = String(e.payload?.["text"] ?? "");
        if (!text) continue;
        docs.push(enc({ role: speaker === "client" ? "user" : "assistant", content: text }));
        continue;
      }
      // Governed events are the agent's own execution trace — assistant-side.
      const parts: string[] = [`[${e.event_type}]`];
      if (e.metric) parts.push(`metric ${e.metric.name}=${e.metric.value}${e.metric.unit}`);
      if (e.decision)
        parts.push(
          `${e.decision.verdict}${e.decision.policy_id ? ` ${e.decision.policy_id}` : ""}` +
            `${e.decision.source_clause ? ` (${e.decision.source_clause})` : ""}` +
            `${e.decision.denial_reason ? ` — ${e.decision.denial_reason}` : ""}`,
        );
      if (e.op) parts.push(`${e.op.kind} → ${e.op.status}${e.op.receipt_id ? ` ${e.op.receipt_id}` : ""}`);
      const detail = e.payload?.["text"] ?? e.payload?.["detail"] ?? e.payload?.["query"];
      if (detail) parts.push(String(detail));
      if (parts.length > 1) docs.push(enc({ role: "assistant", content: parts.join(" ") }));
    }
    if (docs.length === 0) return undefined;
    const arn =
      `arn:aws:context:${this.config.region}:${this.config.accountId}` +
      `:agent-context/${this.config.agentContextId}`;
    const res = await client.putTrace({
      sessionId: input.sessionId,
      format: "BEDROCK_CONVERSE",
      traceDocuments: docs.slice(0, 100),
      agentContextArns: [arn],
      traceMetadata: input.metadata,
      // No end-user identity propagation in the demo — name readers per API
      // contract (absent ACL + no end user → ValidationException).
      accessControlConfig: {
        accessControlList: [{ access: "ALLOW", principalId: "*" }],
      },
    });
    return res.sessionId;
  }
}
