import type { PersonaProfile } from "../data/types.js";
import type { CommonEdge, CommonTier, Institution, NormalizedRecord } from "../institutions/types.js";
import type { TravelOntology } from "../semantic/ontology.js";
import { ProvisionError } from "./errors.js";
import type { ContextAsset } from "./types.js";

/**
 * ContextAssetBuilder — composes the publishable ContextAsset set from the
 * normalized institution records, the authoritative persona profile and the
 * declarative ontology. [FR2.1, FR4.1]
 *
 * BR1.4 convergence: every record's client_ref MUST equal persona.persona_id;
 * the persona profile is authoritative for profile fields — extracts never
 * override them. BR4.3: every governed metric must have its resolution source
 * provisioned (D+0 accounts for liquidity, the merged tier for quota/goodwill)
 * or the build aborts — a metric without lastro never goes live.
 */
export function buildAssets(input: {
  persona: PersonaProfile;
  records: NormalizedRecord[];
  /** Registo set — maps each record's institution_ref to its papel. */
  institutions?: Institution[];
  ontology: TravelOntology;
  ledgerSeed: { op_id: string; detail?: string };
}): ContextAsset[] {
  const { persona, records, ontology, ledgerSeed } = input;

  // [BR1.4] Both registos must converge on the same persona.
  for (const record of records) {
    if (record.client_ref !== persona.persona_id) {
      throw new ProvisionError(
        "client_ref_diverged",
        "contextAssetBuilder",
        `record ${record.record_id} client_ref '${record.client_ref}' diverges from persona '${persona.persona_id}'`,
      );
    }
  }

  const assets: ContextAsset[] = [];

  // The bank registo carries the authoritative private tier — resolved by
  // papel via the registo set, never by name. Fallback: the first record's
  // tier. [BR1.4]
  const roleOf = new Map(
    (input.institutions ?? []).map((i) => [i.institution_id, i.role]),
  );
  const bankRecord = records.find(
    (r) => roleOf.get(r.institution_ref) === "bank",
  );
  const mergedTier: CommonTier | undefined =
    bankRecord?.common_payload.tier ??
    records[0]?.common_payload.tier ??
    undefined;

  // Persona asset — the profile is authoritative; extracts only contribute
  // the tier the profile does not already carry. [BR1.4]
  assets.push({
    asset_id: `persona:${persona.persona_id}`,
    kind: "persona",
    table_ref: "meridian-personas",
    source_ref: `personaStore:${persona.persona_id}`,
    payload: {
      ...persona,
      private_tier: mergedTier ?? persona.private_tier,
    } as Record<string, unknown>,
  });

  // Account assets — one per account per record; a key collision across
  // registos is an error, never a silent overwrite. [C2: meridian-accounts]
  const seenAccounts = new Set<string>();
  for (const record of records) {
    for (const account of record.common_payload.accounts) {
      if (seenAccounts.has(account.account_id)) {
        throw new ProvisionError(
          "account_collision",
          account.account_id,
          `account_id declared by more than one registo (incl. ${record.record_id})`,
        );
      }
      seenAccounts.add(account.account_id);
      assets.push({
        asset_id: `account:${account.account_id}`,
        kind: "account",
        table_ref: "meridian-accounts",
        source_ref: `record:${record.record_id}`,
        payload: {
          account_id: account.account_id,
          persona_id: persona.persona_id,
          institution_ref: record.institution_ref,
          balance_usd: account.balance_usd,
          settlement: account.settlement,
        },
      });
    }
  }

  // Edge assets — grouped by `from`; a group mixing records keeps the first
  // contributing record_id as provenance. [C2: meridian-context-edges]
  const edgeGroups = new Map<string, { edges: CommonEdge[]; record_id: string }>();
  for (const record of records) {
    for (const edge of record.common_payload.edges) {
      const group = edgeGroups.get(edge.from);
      if (group) {
        group.edges.push(edge);
      } else {
        edgeGroups.set(edge.from, {
          edges: [{ from: edge.from, rel: edge.rel, to: edge.to }],
          record_id: record.record_id,
        });
      }
    }
  }
  for (const [from, group] of edgeGroups) {
    assets.push({
      asset_id: `edge:${from}`,
      kind: "edge",
      table_ref: "meridian-context-edges",
      source_ref: `record:${group.record_id}`,
      payload: { src: from, edges: group.edges },
    });
  }

  // Ledger seed — the exact contract write shape; entry_id/timestamp are
  // server-side. [BR4.1, C2: meridian-ledger]
  assets.push({
    asset_id: `ledger:seed:${persona.persona_id}`,
    kind: "ledger_entry",
    table_ref: "meridian-ledger",
    source_ref: `provision:${persona.persona_id}`,
    payload: {
      persona_id: persona.persona_id,
      kind: "context_seed",
      op_id: ledgerSeed.op_id,
      detail: ledgerSeed.detail ?? "initial context provisioning",
    },
  });

  // Metric declarations — resolved outside DynamoDB, table_ref null.
  for (const m of ontology.metrics) {
    assets.push({
      asset_id: `metric:${m.name}`,
      kind: "metric_declaration",
      table_ref: null,
      source_ref: `ontology:${ontology.ontology_id}`,
      payload: {
        metric_id: m.name,
        entity: m.entity,
        unit: m.unit,
        resolution_path: m.resolution_path,
        derivation: m.derivation,
      },
    });
  }

  // [BR4.3] Every governed metric's resolution source must be provisioned
  // before the assets go out — a metric without lastro aborts the build.
  const hasD0Account = records.some((r) =>
    r.common_payload.accounts.some((a) => a.settlement === "D+0"),
  );
  for (const m of ontology.metrics) {
    if (m.name === "Liquidez_Imediata_D0" && !hasD0Account) {
      throw new ProvisionError(
        "metric_source_missing",
        m.name,
        'no account with settlement "D+0" across the normalized records',
      );
    }
    if (
      (m.name === "Saldo_Goodwill_Anual" ||
        m.name === "Cota_MoneyCantBuy_Disponivel") &&
      !mergedTier
    ) {
      throw new ProvisionError(
        "metric_source_missing",
        m.name,
        "no private_tier merged from the institution records",
      );
    }
  }

  return assets;
}
