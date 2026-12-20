import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPersona } from "../data/personaStore.js";
import {
  GOVERNED_METRICS,
  type GovernedMetricName,
} from "../data/types.js";
import { InstitutionDataNormalizer } from "../institutions/institutionDataNormalizer.js";
import { InstitutionRegistry } from "../institutions/institutionRegistry.js";
import type { NormalizedRecord } from "../institutions/types.js";
import { DEFAULT_CORPUS_DIR } from "../policy/extraction/clauseParser.js";
import { extractPolicies } from "../policy/extraction/extractPolicies.js";
import { GreenlightGatewayAdapter } from "../policy/greenlightGatewayAdapter.js";
import type {
  Operation,
  PolicyContext,
  PolicyGateway,
} from "../policy/types.js";
import {
  DEFAULT_ONTOLOGY_PATH,
  loadOntology,
  OntologyError,
  type TravelOntology,
} from "../semantic/ontology.js";
import { buildAssets } from "./contextAssetBuilder.js";
import { publishAssets } from "./contextPublisher.js";
import { ProvisionError } from "./errors.js";
import {
  generateCedarPolicies,
  provisionPolicies,
  type AwsCliRunner,
} from "./greenlightProvisioner.js";
import type { ContextTable, ProvisionSummary } from "./types.js";

/**
 * provisionContext — the `npm run provision` entrypoint: WF1 (registry) → WF2
 * (normalize extracts) → WF3 (build + publish assets, Cedar, Greenlight
 * load) → WF4 (metric-source check inside buildAssets + smoke verify).
 * Every failure propagates as a ProvisionError; the command prints the named
 * error and exits non-zero. [FR1.1, FR4.1, FR5, NFR1.12–1.15, NFR2.4]
 */
export interface ProvisionConfig {
  institutionsDir?: string;
  personasDir?: string;
  ontologyPath?: string;
  corpusDir?: string;
  context: {
    endpoint: string;
    region: string;
    accessToken?: string;
    fetchImpl?: typeof fetch;
    /** Injectable `aws` CLI runner for DynamoDB writes (tests). */
    runner?: AwsCliRunner;
  };
  /** Greenlight is REQUIRED — Cedar load + proof verify gate success (NFR2.4). */
  greenlight?: {
    engineId?: string;
    gatewayArn?: string;
    runner?: AwsCliRunner;
    verify?: PolicyGateway;
  };
  ledgerSeed?: { op_id: string; detail?: string };
  sleep?: (ms: number) => Promise<void>;
  out?: (line: string) => void;
}

const DOC_ID_RE = /^#\s+(POL-[A-Z]+-\d+)\b/m;

/** Corpus *.md documents → {doc_id, content}; doc_id from the header line. */
function readCorpusDocuments(
  corpusDir: string,
): { doc_id: string; content: string }[] {
  return readdirSync(corpusDir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const path = join(corpusDir, file);
      const content = readFileSync(path, "utf8");
      const doc_id = content.match(DOC_ID_RE)?.[1];
      if (!doc_id) {
        throw new ProvisionError(
          "corpus_doc_invalid",
          path,
          "missing '# POL-XXX-NNN' id header",
        );
      }
      return { doc_id, content };
    });
}

export async function runProvision(
  config: ProvisionConfig,
): Promise<ProvisionSummary> {
  const started = Date.now();
  const out = config.out ?? console.log;

  // WF1 — the two institution registos, one per papel. [BR1.2, BR1.5]
  const institutions = new InstitutionRegistry(
    config.institutionsDir,
    config.personasDir,
  ).list();
  out(`[registry] ${institutions.length} institution registos loaded`);

  // WF2 — normalize each extract into the common record shape. [BR1.1, BR1.3]
  const normalizer = new InstitutionDataNormalizer(config.institutionsDir);
  const records: NormalizedRecord[] = [];
  let fieldsIgnored = 0;
  for (const institution of institutions) {
    const { record, ignored_fields } = normalizer.load(institution);
    // The extract's client_ref must reconcile with the registo's — silent
    // cross-persona wiring is a fail-closed error. [BR1.4]
    if (record.client_ref !== institution.client_ref) {
      throw new ProvisionError(
        "client_ref_diverged",
        institution.institution_id,
        `extract resolves '${record.client_ref}' but the registo declares '${institution.client_ref}'`,
      );
    }
    records.push(record);
    fieldsIgnored += ignored_fields.length;
  }
  out(`[normalize] ${records.length} records; ${fieldsIgnored} fields ignored`);

  // Ontology — validated before any publish. [BR4.2, BR5.1]
  let ontology: TravelOntology;
  try {
    ontology = loadOntology(config.ontologyPath);
  } catch (err) {
    if (err instanceof OntologyError) {
      throw new ProvisionError(
        "ontology_invalid",
        config.ontologyPath ?? DEFAULT_ONTOLOGY_PATH,
        err.message,
      );
    }
    throw err;
  }
  out(`[ontology] ${ontology.ontology_id} validated`);

  // Policy extraction — only Verified docs yield rules. [BR3.1, BR3.4]
  const extraction = extractPolicies(config.corpusDir);
  const enforcedDocs = new Set(
    extraction.documents.filter((d) => d.enforced).map((d) => d.doc_id),
  );
  const refusedClauses = extraction.clauses.filter(
    (c) => c.normative && !enforcedDocs.has(c.doc_id),
  );
  const clausesRefused = refusedClauses.length;
  const refusedDocs = [...new Set(refusedClauses.map((c) => c.doc_id))];
  out(
    `[policies] ${extraction.rules.length} rules extracted; ${clausesRefused} clauses refused${refusedDocs.length ? ` (${refusedDocs.join(", ")})` : ""}`,
  );

  // Cedar for structural rules; data-dependent stay in verify. [BR3.2, BR3.3]
  const cedar = generateCedarPolicies(extraction.rules);
  out(`[cedar] ${cedar.length} policies generated`);

  // WF3 — compose + publish the context assets. [BR1.4, BR2.1, BR2.2]
  const persona = loadPersona(records[0]!.client_ref, config.personasDir);
  const assets = buildAssets({
    persona,
    records,
    institutions,
    ontology,
    ledgerSeed: config.ledgerSeed ?? { op_id: "provision-seed" },
  });
  // Live counts — on abort the partial report reads them. [NFR2.3]
  const tables: Record<ContextTable, number> = {
    "meridian-personas": 0,
    "meridian-context-edges": 0,
    "meridian-accounts": 0,
    "meridian-ledger": 0,
  };
  const expected: Record<ContextTable, number> = {
    "meridian-personas": 0,
    "meridian-context-edges": 0,
    "meridian-accounts": 0,
    "meridian-ledger": 0,
  };
  for (const asset of assets) {
    if (asset.table_ref) {
      expected[asset.table_ref] +=
        asset.kind === "edge" ? (asset.payload["edges"] as unknown[]).length : 1;
    }
  }
  try {
    await publishAssets(
      assets,
      {
        endpoint: config.context.endpoint,
        region: config.context.region,
        ...(config.context.accessToken
          ? { accessToken: config.context.accessToken }
          : {}),
        ...(config.context.fetchImpl
          ? { fetchImpl: config.context.fetchImpl }
          : {}),
        ...(config.context.runner ? { runner: config.context.runner } : {}),
        ...(config.sleep ? { sleep: config.sleep } : {}),
      },
      tables,
    );
  } catch (err) {
    const pending = Object.fromEntries(
      (Object.keys(expected) as ContextTable[]).map((t) => [
        t,
        expected[t]! - tables[t]!,
      ]),
    );
    out(`[partial] published=${JSON.stringify(tables)} pending=${JSON.stringify(pending)}`);
    throw err;
  }
  out(`[publish] ${assets.length} assets → ${JSON.stringify(tables)}`);

  // Greenlight policy load — document-driven Cedar generation on the real
  // engine; only Verified docs are sent (BR3.1). Required: a run without the
  // Cedar load or the proof verify never declares success (NFR1.14, NFR2.4).
  let cedarLoaded = 0;
  let verifyVerdict: string | null = null;
  if (!config.greenlight?.engineId || !config.greenlight.gatewayArn) {
    throw new ProvisionError(
      "credentials_missing",
      "greenlight",
      "GREENLIGHT_ENGINE_ID/GREENLIGHT_GATEWAY_ARN required for the Cedar load",
    );
  }
  const documents = readCorpusDocuments(
    config.corpusDir ?? DEFAULT_CORPUS_DIR,
  ).filter((d) => enforcedDocs.has(d.doc_id));
  if (documents.length === 0) {
    throw new ProvisionError(
      "corpus_doc_invalid",
      config.corpusDir ?? DEFAULT_CORPUS_DIR,
      "no Verified corpus documents — nothing enforceable to load",
    );
  }
  const ids = await provisionPolicies({
    engineId: config.greenlight.engineId,
    gatewayArn: config.greenlight.gatewayArn,
    documents,
    ...(config.greenlight.runner ? { runner: config.greenlight.runner } : {}),
  });
  cedarLoaded = ids.length;
  out(`[greenlight] ${ids.length} policies loaded`);

  // Verify de prova — the smoke op must be explicitly Allowed: Transbordo is
  // the adapter's fail-closed answer to ANY gateway failure, so accepting it
  // would bless a dead Greenlight. [NFR2.4]
  if (!config.greenlight.verify) {
    throw new ProvisionError(
      "credentials_missing",
      "greenlight",
      "a verify gateway is required for the proof verify (NFR2.4)",
    );
  }
  const op: Operation = {
    op_id: "provision-smoke",
    kind: "travelNotice",
    persona_id: persona.persona_id,
    turn_id: "provision",
    audit_trace_id: "provision",
    params: {},
  };
  const metrics = Object.fromEntries(
    GOVERNED_METRICS.map((name) => [name, persona.metrics[name].value]),
  ) as Record<GovernedMetricName, number>;
  const ctx: PolicyContext = { persona, metrics };
  const decision = await config.greenlight.verify.verify(op, ctx);
  if (decision.verdict !== "Allow") {
    throw new ProvisionError(
      "greenlight_inconclusive",
      "greenlight",
      `smoke verify returned '${String(decision.verdict)}' — proof requires Allow`,
    );
  }
  verifyVerdict = decision.verdict;
  out(`[verify] smoke op verdict: ${verifyVerdict}`);

  const assetsBySource: Record<string, number> = {};
  for (const asset of assets) {
    assetsBySource[asset.source_ref] =
      (assetsBySource[asset.source_ref] ?? 0) + 1;
  }

  return {
    tables,
    assets_by_source: assetsBySource,
    cedar_generated: cedar.length,
    cedar_loaded: cedarLoaded,
    clauses_refused: clausesRefused,
    clauses_refused_docs: refusedDocs,
    fields_ignored: fieldsIgnored,
    verify_verdict: verifyVerdict,
    duration_ms: Date.now() - started,
  };
}

/** Structured report of one provision run. [NFR1.12, NFR1.15] */
export function printSummary(
  summary: ProvisionSummary,
  out: (line: string) => void = console.log,
): void {
  out("== provision summary ==");
  out("tables:");
  for (const [table, count] of Object.entries(summary.tables)) {
    out(`  ${table}: ${count}`);
  }
  out(`cedar: ${summary.cedar_generated} generated / ${summary.cedar_loaded} loaded`);
  out(`clauses_refused: ${summary.clauses_refused}${summary.clauses_refused_docs.length ? ` (${summary.clauses_refused_docs.join(", ")})` : ""}`);
  out(`fields_ignored: ${summary.fields_ignored}`);
  out("assets_by_source:");
  for (const [source, count] of Object.entries(summary.assets_by_source)) {
    out(`  ${source}: ${count}`);
  }
  out(`verify_verdict: ${summary.verify_verdict ?? "n/a"}`);
  out(`duration_ms: ${summary.duration_ms}`);
}

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);

if (isMain) {
  const endpoint = process.env["AWS_CONTEXT_ENDPOINT"];
  const region = process.env["AWS_REGION"];
  if (!endpoint || !region) {
    console.error(
      "[credentials_missing] AWS_CONTEXT_ENDPOINT/AWS_REGION required",
    );
    process.exitCode = 1;
  } else {
    const greenlightEndpoint = process.env["AWS_GREENLIGHT_ENDPOINT"];
    const engineId = process.env["GREENLIGHT_ENGINE_ID"];
    const gatewayArn = process.env["GREENLIGHT_GATEWAY_ARN"];
    const token = process.env["AWS_CONTEXT_TOKEN"];
    runProvision({
      context: {
        endpoint,
        region,
        ...(token ? { accessToken: token } : {}),
      },
      greenlight: {
        ...(engineId ? { engineId } : {}),
        ...(gatewayArn ? { gatewayArn } : {}),
        ...(greenlightEndpoint
          ? {
              verify: new GreenlightGatewayAdapter({
                endpoint: greenlightEndpoint,
                region,
              }),
            }
          : {}),
      },
    })
      .then((summary) => printSummary(summary))
      .catch((err: unknown) => {
        if (err instanceof ProvisionError) {
          console.error(`[${err.errorId}] ${err.resource}: ${err.message}`);
          console.error(
            `[partial] run aborted — already-published assets remain; re-run converges (BR2.1)`,
          );
        } else {
          console.error(
            `[provision_failed] ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        process.exitCode = 1;
      });
  }
}
