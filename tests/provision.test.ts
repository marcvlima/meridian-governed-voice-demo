import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runProvision, type ProvisionConfig } from "../src/provision/provisionContext.js";
import { publishAssets } from "../src/provision/contextPublisher.js";
import { classifyRule, generateCedarPolicies, type AwsCliRunner } from "../src/provision/greenlightProvisioner.js";
import { extractedRules } from "../src/policy/extraction/extractPolicies.js";
import type { PolicyGateway } from "../src/policy/types.js";
import type { ContextAsset, ContextTable } from "../src/provision/types.js";

const ok = () => new Response("{}", { status: 200 });
const noopRunner: AwsCliRunner = () => "{}";
const genRunner: AwsCliRunner = () =>
  JSON.stringify({
    policyGenerationId: "g",
    policyGenerationAssets: [{ policyGenerationAssetId: "a1" }],
    policyId: "p",
  });
const allowGateway: PolicyGateway = {
  verify: async () => ({ verdict: "Allow", evaluated: [] }),
};

function baseConfig(overrides: Partial<ProvisionConfig> = {}): ProvisionConfig {
  return {
    context: {
      endpoint: "http://ctx.test",
      region: "us-east-1",
      accessToken: "t",
      fetchImpl: (async () => ok()) as typeof fetch,
      runner: noopRunner,
    },
    greenlight: {
      engineId: "e",
      gatewayArn: "arn",
      runner: genRunner,
      verify: allowGateway,
    },
    ledgerSeed: { op_id: "provision-test" },
    out: () => {},
    ...overrides,
  };
}

function captureFetch(impl: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return impl(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function captureRunner(impl: (args: string[]) => string = () => "{}") {
  const calls: string[][] = [];
  const runner = (args: string[]) => {
    calls.push(args);
    return impl(args);
  };
  return { runner, calls };
}

describe("greenlightProvisioner — Cedar emission [BR3.2, BR3.3]", () => {
  const rules = extractedRules();

  it("classifies structural vs data-dependent rules", () => {
    expect(classifyRule("RULE-ALIAS-001")).toBe("structural");
    expect(classifyRule("RULE-MED-001")).toBe("structural");
    expect(classifyRule("RULE-FIN-ALCADA")).toBe("data-dependent");
    expect(classifyRule("RULE-MCB-QUOTA")).toBe("data-dependent");
  });

  it("rejects an unclassified rule id [BR3.2]", () => {
    expect(() => classifyRule("RULE-UNKNOWN")).toThrow(/rule_unclassified/);
  });

  it("emits Cedar only for structural rules — data-dependent stay in verify", () => {
    const policies = generateCedarPolicies(rules);
    const ids = policies.map((p) => p.rule_ref);
    expect(ids).toContain("RULE-ALIAS-001");
    expect(ids).toContain("RULE-ALIAS-002");
    expect(ids).toContain("RULE-MED-001");
    expect(ids).not.toContain("RULE-FIN-ALCADA");
    expect(ids).not.toContain("RULE-LIQ-D0");
  });

  it("every emitted policy carries an explicit permit baseline [BR3.3]", () => {
    for (const p of generateCedarPolicies(rules)) {
      expect(p.cedar_text).toContain("permit(");
      expect(p.policy_id).toBe(`cedar-${p.rule_ref.toLowerCase()}`);
      expect(p.source_doc).toMatch(/^POL-/);
    }
  });

  it("optional attributes are guarded with `has` [BR3.3, C3]", () => {
    for (const p of generateCedarPolicies(rules)) {
      const guardRe = /context\.input\.(alias|medical_alerts|civil_name)/g;
      for (const m of p.cedar_text.matchAll(guardRe)) {
        const line = p.cedar_text
          .split("\n")
          .find((l) => l.includes(m[0]))!;
        expect(line).toMatch(/has /);
      }
    }
  });
});

describe("contextPublisher — real write path [C2, BR2.1, NFR2.1]", () => {
  const asset = (
    kind: ContextAsset["kind"],
    payload: Record<string, unknown>,
    table: ContextTable | null = "meridian-personas",
  ): ContextAsset => ({
    asset_id: `a-${kind}`,
    kind,
    table_ref: table,
    source_ref: "t",
    payload,
  });

  const cfg = (runner: AwsCliRunner = noopRunner, fetchImpl?: typeof fetch) => ({
    endpoint: "http://ctx",
    region: "us-east-1",
    runner,
    ...(fetchImpl ? { fetchImpl } : {}),
    sleep: async () => {},
  });

  it("writes persona items to meridian-personas as {persona_id, doc}", async () => {
    const { runner, calls } = captureRunner();
    await publishAssets([asset("persona", { persona_id: "P-1", display_name: "A" })], cfg(runner));
    const [cmd, , , table, , item] = calls[0]!;
    expect(cmd).toBe("dynamodb");
    expect(table).toBe("meridian-personas");
    const parsed = JSON.parse(item!);
    expect(parsed.persona_id.S).toBe("P-1");
    expect(JSON.parse(parsed.doc.S).display_name).toBe("A");
  });

  it("writes each edge row as {src, rel_target, label}", async () => {
    const { runner, calls } = captureRunner();
    const edges = [{ from: "inst-a", rel: "SERVES", to: "P-001" }];
    await publishAssets(
      [asset("edge", { src: "inst-a", edges }, "meridian-context-edges")],
      cfg(runner),
    );
    expect(calls).toHaveLength(1);
    const parsed = JSON.parse(calls[0]![5]!);
    expect(calls[0]![3]).toBe("meridian-context-edges");
    expect(parsed).toEqual({
      src: { S: "inst-a" },
      rel_target: { S: "SERVES#P-001" },
      label: { S: "P-001" },
    });
  });

  it("writes accounts keyed by {persona_id, account_id} with N balance", async () => {
    const { runner, calls } = captureRunner();
    await publishAssets(
      [asset("account", { persona_id: "P-1", account_id: "ACC-1", balance_usd: 42, settlement: "D+0", institution_ref: "inst-a" }, "meridian-accounts")],
      cfg(runner),
    );
    const parsed = JSON.parse(calls[0]![5]!);
    expect(parsed.account_id.S).toBe("ACC-1");
    expect(parsed.balance_usd.N).toBe("42");
    expect(parsed.settlement.S).toBe("D+0");
  });

  it("POSTs the ledger seed to /ledger — the one write route the API serves", async () => {
    const { fetchImpl, calls } = captureFetch(() => ok());
    await publishAssets(
      [asset("ledger_entry", { persona_id: "P", kind: "context_seed", op_id: "x" }, "meridian-ledger")],
      cfg(noopRunner, fetchImpl),
    );
    expect(calls[0]!.url).toBe("http://ctx/ledger");
    expect(calls[0]!.init?.method).toBe("POST");
  });

  it("skips table-less kinds (metric_declaration)", async () => {
    const { runner, calls } = captureRunner();
    const counts = await publishAssets(
      [asset("metric_declaration", { metric_id: "m" }, null)],
      cfg(runner),
    );
    expect(calls).toHaveLength(0);
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });

  it("retries a transient write failure then succeeds", async () => {
    let n = 0;
    const { runner, calls } = captureRunner(() => {
      n++;
      if (n < 2) throw new Error("throttled");
      return "{}";
    });
    await publishAssets([asset("persona", { persona_id: "P-1" })], cfg(runner));
    expect(calls).toHaveLength(2);
  });

  it("exhausted retries abort with endpoint_write_failed [BR2.2]", async () => {
    const { runner } = captureRunner(() => {
      throw new Error("throttled");
    });
    await expect(
      publishAssets([asset("persona", { persona_id: "P-1" })], cfg(runner)),
    ).rejects.toThrow(/endpoint_write_failed.*meridian-personas/);
  });

  it("live counts expose the published-vs-pending partial [NFR2.3]", async () => {
    const counts = {
      "meridian-personas": 0,
      "meridian-context-edges": 0,
      "meridian-accounts": 0,
      "meridian-ledger": 0,
    } as Record<ContextTable, number>;
    let n = 0;
    const { runner } = captureRunner(() => {
      n++;
      if (n > 1) throw new Error("down");
      return "{}";
    });
    await expect(
      publishAssets(
        [
          asset("persona", { persona_id: "P-1" }),
          asset("account", { persona_id: "P-1", account_id: "A", balance_usd: 1, settlement: "D+0", institution_ref: "i" }, "meridian-accounts"),
        ],
        cfg(runner),
        counts,
      ),
    ).rejects.toThrow(/endpoint_write_failed/);
    expect(counts["meridian-personas"]).toBe(1);
    expect(counts["meridian-accounts"]).toBe(0);
  });
});

describe("runProvision — WF1→WF4 E2E (stubbed endpoints) [FR1.1, FR4.1, NFR2]", () => {
  it("publishes all four tables and reports counts", async () => {
    const { fetchImpl, calls } = captureFetch(() => ok());
    const s = await runProvision(
      baseConfig({
        context: { endpoint: "http://ctx.test", region: "us-east-1", fetchImpl, runner: noopRunner },
      }),
    );
    expect(s.tables["meridian-personas"]).toBe(1);
    expect(s.tables["meridian-accounts"]).toBeGreaterThanOrEqual(2);
    expect(s.tables["meridian-context-edges"]).toBeGreaterThanOrEqual(1);
    expect(s.tables["meridian-ledger"]).toBe(1);
    expect(s.cedar_generated).toBeGreaterThan(0);
    expect(s.fields_ignored).toBeGreaterThan(0);
    expect(Object.keys(s.assets_by_source).length).toBeGreaterThan(2);
    expect(s.duration_ms).toBeGreaterThanOrEqual(0);
    expect(calls[calls.length - 1]!.url).toContain("/ledger");
  });

  it("records the proof-verify verdict via the injected gateway [NFR2.4]", async () => {
    const gw: PolicyGateway = {
      verify: async () => ({ verdict: "Allow", evaluated: [] }),
    };
    const s = await runProvision(
      baseConfig({
        greenlight: { engineId: "e", gatewayArn: "arn", runner: () => JSON.stringify({ policyGenerationId: "g", policyGenerationAssets: [], policyId: "p" }), verify: gw },
      }),
    );
    expect(s.verify_verdict).toBe("Allow");
  });

  it("an invalid verify verdict fails the run — greenlight_inconclusive [NFR2.4]", async () => {
    const gw: PolicyGateway = {
      verify: async () => ({ verdict: "Bogus" as never, evaluated: [] }),
    };
    await expect(
      runProvision(
        baseConfig({
          greenlight: { engineId: "e", gatewayArn: "arn", runner: () => JSON.stringify({ policyGenerationId: "g", policyGenerationAssets: [], policyId: "p" }), verify: gw },
        }),
      ),
    ).rejects.toThrow(/greenlight_inconclusive/);
  });

  it("greenlight config absent + no explicit skip → credentials_missing [NFR2.4]", async () => {
    await expect(runProvision(baseConfig({ greenlight: {} }))).rejects.toThrow(
      /credentials_missing.*greenlight/,
    );
  });

  it("a failed write aborts the whole run — all-or-nothing [BR2.2]", async () => {
    const { runner } = captureRunner(() => {
      throw new Error("down");
    });
    await expect(
      runProvision(
        baseConfig({
          context: { endpoint: "http://ctx", region: "r", fetchImpl: (async () => ok()) as typeof fetch, runner },
          sleep: async () => {},
        }),
      ),
    ).rejects.toThrow(/endpoint_write_failed/);
  });

  it("refused clauses counted + excluded from the Cedar load [BR3.1]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-corpus-"));
    writeFileSync(
      join(dir, "POL-TST-999.md"),
      "# POL-TST-999 — Draft doc\nStatus: Draft.\n## §1.1 Alçada cambial\nAmounts above the alçada escalate.\n",
    );
    // A Verified doc with only informative clauses yields no rules — it is the
    // single document sent to generation while the draft is refused.
    writeFileSync(
      join(dir, "POL-TST-998.md"),
      "# POL-TST-998 — Notes\nStatus: Verified.\n## §1.1 Objeto [informativa]\nScope only.\n",
    );
    const genCalls: string[][] = [];
    const s = await runProvision(
      baseConfig({
        corpusDir: dir,
        greenlight: {
          engineId: "e",
          gatewayArn: "arn",
          verify: allowGateway,
          runner: (args) => {
            genCalls.push(args);
            return JSON.stringify({
              policyGenerationId: "g",
              policyGenerationAssets: [],
              policyId: "p",
            });
          },
        },
      }),
    );
    expect(s.clauses_refused).toBeGreaterThanOrEqual(1);
    expect(s.clauses_refused_docs).toContain("POL-TST-999");
    const genDocs = genCalls
      .filter((a) => a.includes("start-policy-generation"))
      .map((a) => a[a.indexOf("--name") + 1]);
    expect(genDocs).toEqual(["gen_POL_TST_998"]); // sanitized: engine name accepts [A-Za-z0-9_]* only
  });

  it("a corpus with no Verified docs aborts the Cedar load [BR3.1]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-corpus-"));
    writeFileSync(
      join(dir, "POL-TST-999.md"),
      "# POL-TST-999 — Draft doc\nStatus: Draft.\n## §1.1 Alçada cambial\nAmounts above the alçada escalate.\n",
    );
    await expect(runProvision(baseConfig({ corpusDir: dir }))).rejects.toThrow(
      /corpus_doc_invalid.*Verified/,
    );
  });
});
