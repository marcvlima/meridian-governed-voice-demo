/**
 * FR1 availability spike — validates, before any feature build, whether the
 * real cloud components are reachable from this machine/account:
 *
 *   1. AWS Context reachability            (AWS_CONTEXT_ENDPOINT)
 *   2. Greenlight/AgentCore verify call    (AWS_GREENLIGHT_ENDPOINT)
 *   3. Foundry BYOM quota/region           (AZURE_FOUNDRY_*)
 *   4. Azure Voice Live region             (AZURE_VOICE_LIVE_*)
 *
 * Prints a verdict matrix and recommends real adapters vs the FR1.1 local
 * contingency. Real verify calls are attempted ONLY here (and in adapter
 * tests against stubbed HTTP) — never by unit tests.
 *
 * Run: npm run spike
 */

import { GreenlightGatewayAdapter } from "../src/policy/greenlightGatewayAdapter.js";
import { loadPersona } from "../src/data/personaStore.js";
import { loadDotEnv } from "../src/orchestrator/demoServer.js";
import { fileURLToPath } from "node:url";
import type { Operation, PolicyContext } from "../src/policy/types.js";

loadDotEnv(fileURLToPath(new URL("..", import.meta.url)));

interface Check {
  name: string;
  env: string[];
  run: () => Promise<{ ok: boolean; detail: string }>;
}

async function httpProbe(url: string, timeoutMs = 5000): Promise<{ ok: boolean; detail: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    // Any HTTP answer means reachable — auth failures still prove network reach.
    return { ok: true, detail: `reachable (HTTP ${res.status})` };
  } catch (err) {
    const msg = err instanceof Error ? (err.name === "AbortError" ? "timeout" : err.message) : String(err);
    return { ok: false, detail: `unreachable: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}

const env = process.env;

const checks: Check[] = [
  {
    name: "AWS Context reachable",
    env: ["AWS_CONTEXT_ENDPOINT", "AWS_REGION"],
    run: async () => {
      const endpoint = env.AWS_CONTEXT_ENDPOINT;
      if (!endpoint) return { ok: false, detail: "AWS_CONTEXT_ENDPOINT not set" };
      return httpProbe(endpoint);
    },
  },
  {
    name: "Greenlight/AgentCore verify callable",
    env: ["AWS_GREENLIGHT_ENDPOINT", "AWS_REGION"],
    run: async () => {
      const endpoint = env.AWS_GREENLIGHT_ENDPOINT;
      if (!endpoint) return { ok: false, detail: "AWS_GREENLIGHT_ENDPOINT not set" };
      const adapter = new GreenlightGatewayAdapter({
        endpoint,
        region: env.AWS_REGION ?? env.AWS_GREENLIGHT_REGION ?? "",
        ...(env.AWS_GREENLIGHT_TOKEN ? { accessToken: env.AWS_GREENLIGHT_TOKEN } : {}),
      });
      const persona = loadPersona("P-001");
      const op: Operation = {
        op_id: "spike-op",
        kind: "travelNotice",
        persona_id: persona.persona_id,
        turn_id: "spike-turn",
        audit_trace_id: "spike",
        params: {},
      };
      const ctx: PolicyContext = {
        persona,
        metrics: {
          Cota_MoneyCantBuy_Disponivel: persona.metrics.Cota_MoneyCantBuy_Disponivel.value,
          Saldo_Goodwill_Anual: persona.metrics.Saldo_Goodwill_Anual.value,
          Liquidez_Imediata_D0: persona.metrics.Liquidez_Imediata_D0.value,
        },
      };
      const decision = await adapter.verify(op, ctx);
      // A Transbordo with FAIL-CLOSED policy means the endpoint errored/unreachable.
      const reachable = !(decision.policy_id === "FAIL-CLOSED");
      return {
        ok: reachable,
        detail: reachable ? `verify responded: ${decision.verdict}` : `fail-closed: ${decision.denial_reason}`,
      };
    },
  },
  {
    name: "Foundry BYOM quota/region (BYOM deployment)",
    env: ["AZURE_FOUNDRY_ENDPOINT", "AZURE_FOUNDRY_DEPLOYMENT", "AZURE_FOUNDRY_API_KEY"],
    run: async () => {
      const endpoint = env.AZURE_FOUNDRY_ENDPOINT;
      if (!endpoint) return { ok: false, detail: "AZURE_FOUNDRY_ENDPOINT not set" };
      if (!env.AZURE_FOUNDRY_DEPLOYMENT) return { ok: false, detail: "AZURE_FOUNDRY_DEPLOYMENT not set (expected your BYOM deployment name, e.g. example-byom-model)" };
      return httpProbe(endpoint);
    },
  },
  {
    name: "Azure Voice Live region available",
    env: ["AZURE_VOICE_LIVE_ENDPOINT", "AZURE_VOICE_LIVE_API_KEY", "AZURE_VOICE_LIVE_REGION"],
    run: async () => {
      const endpoint = env.AZURE_VOICE_LIVE_ENDPOINT;
      if (!endpoint) return { ok: false, detail: "AZURE_VOICE_LIVE_ENDPOINT not set" };
      if (!env.AZURE_VOICE_LIVE_REGION) return { ok: false, detail: "AZURE_VOICE_LIVE_REGION not set" };
      return httpProbe(endpoint.replace(/^wss:/, "https:"));
    },
  },
];

async function main(): Promise<void> {
  console.log("Meridian Line — FR1 availability spike\n");
  const results: { name: string; ok: boolean; detail: string; envMissing: string[] }[] = [];
  for (const check of checks) {
    const envMissing = check.env.filter((k) => !env[k]);
    let outcome = { ok: false, detail: "skipped" };
    try {
      outcome = await check.run();
    } catch (err) {
      outcome = { ok: false, detail: `error: ${err instanceof Error ? err.message : String(err)}` };
    }
    results.push({ name: check.name, ok: outcome.ok, detail: outcome.detail, envMissing });
  }

  console.log("Verdict matrix");
  console.log("─".repeat(78));
  for (const r of results) {
    console.log(`${r.ok ? "OK  " : "FAIL"}  ${r.name}`);
    console.log(`      ${r.detail}${r.envMissing.length ? `  [missing env: ${r.envMissing.join(", ")}]` : ""}`);
  }
  console.log("─".repeat(78));

  const awsOk = results[0]!.ok && results[1]!.ok;
  console.log(
    awsOk
      ? "\nRecommendation: real AWS adapters usable → POLICY_GATEWAY_IMPL=greenlight + AwsContextAdapter."
      : "\nRecommendation: FR1.1 contingency → POLICY_GATEWAY_IMPL=local (LocalPolicyEngine) + LocalSemanticLayer. Contract-identical swap when AWS access lands.",
  );
  if (!results[2]!.ok) console.log("Foundry BYOM: not confirmed — the brain seam stays config-only until quota/region verified.");
  if (!results[3]!.ok) console.log("Voice Live: not confirmed — demo panel drives the orchestrator directly meanwhile.");
}

void main();
