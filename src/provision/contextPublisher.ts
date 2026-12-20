import { execFileSync } from "node:child_process";
import { ProvisionError } from "./errors.js";
import type { AwsCliRunner } from "./greenlightProvisioner.js";
import type { ContextAsset, ContextTable } from "./types.js";

/**
 * ContextPublisher — writes each ContextAsset to its real AWS Context sink
 * (contract C2). The `meridian-context-api` Lambda is read-only except
 * `POST /ledger` and `POST /profiles/{id}/memory` (see
 * scripts/aws/context-lambda.mjs), so table seeding writes DynamoDB items
 * directly via `aws dynamodb put-item` — the same mechanism
 * scripts/azure/extract-crm-to-context.py uses. The ledger seed goes through
 * the API GW POST route so entry_id/timestamp stay server-side. [C2]
 *
 * put-item upserts by key, keeping re-runs idempotent [BR2.1]; a write that
 * exhausts its retries aborts the run — all-or-nothing per execution
 * [BR2.2, NFR2.1]. Pass `counts` to read the published-vs-pending partial on
 * abort [NFR2.3]. Kinds with table_ref null resolve outside DynamoDB.
 */
export interface PublisherConfig {
  /** meridian-context-api base URL — env: AWS_CONTEXT_ENDPOINT (ledger POST only). */
  endpoint: string;
  /** AWS region — sent as x-aws-region on the POST and --region on the CLI. */
  region: string;
  /** Optional bearer token — env: AWS_CONTEXT_TOKEN. */
  accessToken?: string;
  /** Injectable fetch for stubbed-HTTP tests (ledger POST). */
  fetchImpl?: typeof fetch;
  /** Injectable `aws` CLI runner for DynamoDB writes; defaults to execFileSync. */
  runner?: AwsCliRunner;
  /** Injectable sleep for tests; defaults to setTimeout-backed delay. */
  sleep?: (ms: number) => Promise<void>;
  /** Write attempts before giving up (default 3). */
  maxAttempts?: number;
}

type DdbValue = { S: string } | { N: string };
type DdbItem = Record<string, DdbValue>;

const S = (v: string): DdbValue => ({ S: v });
const N = (v: number): DdbValue => ({ N: String(v) });

/** The real DynamoDB item for a publishable asset; null = not a table write. */
function itemsFor(asset: ContextAsset): { table: ContextTable; items: DdbItem[] } | null {
  const p = asset.payload;
  switch (asset.kind) {
    case "persona":
      return {
        table: "meridian-personas",
        items: [
          {
            persona_id: S(String(p["persona_id"])),
            doc: S(JSON.stringify(p)),
          },
        ],
      };
    case "edge": {
      const edges = (p["edges"] ?? []) as { from: string; rel: string; to: string }[];
      // Row convention of the existing seed (extract-crm-to-context.py):
      // rel_target = "REL#target", label = the human-readable target.
      return {
        table: "meridian-context-edges",
        items: edges.map((e) => ({
          src: S(e.from),
          rel_target: S(`${e.rel}#${e.to}`),
          label: S(e.to),
        })),
      };
    }
    case "account":
      return {
        table: "meridian-accounts",
        items: [
          {
            persona_id: S(String(p["persona_id"])),
            account_id: S(String(p["account_id"])),
            balance_usd: N(Number(p["balance_usd"])),
            settlement: S(String(p["settlement"])),
            label: S(String(p["institution_ref"])),
          },
        ],
      };
    default:
      return null; // ledger_entry goes via POST /ledger; null-table kinds skip
  }
}

const defaultRunner: AwsCliRunner = (args) =>
  execFileSync("aws", args, { encoding: "utf8" });

export async function publishAssets(
  assets: ContextAsset[],
  config: PublisherConfig,
  /** Live-mutated per-table published counts — read it after a throw for the
   * published-vs-pending partial report. [NFR2.3] */
  counts?: Record<ContextTable, number>,
): Promise<Record<ContextTable, number>> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const runner = config.runner ?? defaultRunner;
  const sleep =
    config.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxAttempts = config.maxAttempts ?? 3;
  const out: Record<ContextTable, number> =
    counts ??
    {
      "meridian-personas": 0,
      "meridian-context-edges": 0,
      "meridian-accounts": 0,
      "meridian-ledger": 0,
    };

  /** One write — idempotent writes retry ≤maxAttempts with backoff + jitter;
   * non-idempotent ones (POST /ledger) get a single attempt: a retried POST
   * could double-write an entry. */
  async function writeOnce(
    table: ContextTable,
    label: string,
    attempt: () => Promise<void>,
    retries: number = maxAttempts,
  ): Promise<void> {
    let lastFailure = "unknown";
    for (let n = 1; n <= retries; n++) {
      try {
        await attempt();
        return;
      } catch (err) {
        lastFailure = err instanceof Error ? err.message : String(err);
      }
      if (n < retries) {
        await sleep(100 * 2 ** (n - 1) + Math.random() * 50);
      }
    }
    // [BR2.2] Any exhausted write aborts the run with a named error.
    throw new ProvisionError(
      "endpoint_write_failed",
      table,
      `${lastFailure} writing ${label}`,
    );
  }

  async function putItem(table: ContextTable, item: DdbItem, label: string) {
    await writeOnce(table, label, async () => {
      runner([
        "dynamodb",
        "put-item",
        "--table-name",
        table,
        "--item",
        JSON.stringify(item),
        "--region",
        config.region,
      ]);
    });
    out[table] += 1;
  }

  for (const asset of assets) {
    if (asset.kind === "ledger_entry") {
      // POST /ledger — the one write route the context API serves. [C2]
      const url = `${config.endpoint}/ledger`;
      await writeOnce("meridian-ledger", asset.asset_id, async () => {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-aws-region": config.region,
            ...(config.accessToken
              ? { authorization: `Bearer ${config.accessToken}` }
              : {}),
          },
          body: JSON.stringify(asset.payload),
        });
        if (!res.ok) throw new Error(`http_${res.status}`);
      }, 1); // single attempt — POST /ledger is not idempotent
      out["meridian-ledger"] += 1;
      continue;
    }

    const mapped = itemsFor(asset);
    if (!mapped) continue; // metric_declaration/policy — resolved elsewhere
    for (const item of mapped.items) {
      await putItem(mapped.table, item, asset.asset_id);
    }
  }

  return out;
}
