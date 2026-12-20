#!/usr/bin/env node
/**
 * Meridian governed voice demo lifecycle runner.
 *
 * Safety contract:
 * - provision/teardown are dry-run unless --execute is explicit;
 * - mock mode is the only executable mode in this sanitized package;
 * - real cloud execution is refused by design in this distribution;
 * - destructive teardown requires --confirm DELETE_MERIDIAN_GOVERNED_VOICE_DEMO;
 * - .env is never read or written by this script.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const STATE_DIR = join(ROOT, ".meridian-demo");
const MANIFEST = join(STATE_DIR, "mock-provision-manifest.json");
const DEMO_ID = "meridian-governed-voice-demo";
const CONFIRM = "DELETE_MERIDIAN_GOVERNED_VOICE_DEMO";

const REQUIRED_TEMPLATE_KEYS = [
  "AZURE_VOICE_LIVE_ENDPOINT",
  "AZURE_VOICE_LIVE_API_KEY",
  "AWS_CONTEXT_ENDPOINT",
  "AWS_GREENLIGHT_ENDPOINT",
  "AWS_REGION",
  "AWS_ACCOUNT_ID",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
];

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = new Set();
  const values = new Map();
  for (const arg of rest) {
    if (arg.startsWith("--") && arg.includes("=")) {
      const [k, ...v] = arg.slice(2).split("=");
      values.set(k, v.join("="));
    } else if (arg.startsWith("--")) {
      flags.add(arg.slice(2));
    }
  }
  return { command, flags, values };
}

function fail(message, code = 1) {
  console.error(`[blocked] ${message}`);
  process.exitCode = code;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: opts.quiet ? "pipe" : "inherit",
    env: { ...process.env, ...(opts.env ?? {}) },
    encoding: "utf8",
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited ${r.status}`);
  }
  return r;
}

function printPlan(command, steps) {
  console.log(`[dry-run] ${command} would execute:`);
  for (const step of steps) console.log(`  - ${step}`);
  console.log("[dry-run] no cloud resource was created, changed, or destroyed");
}

function readEnvTemplate() {
  const file = join(ROOT, ".env.example");
  if (!existsSync(file)) throw new Error(".env.example is missing");
  const keys = new Set();
  const placeholders = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line || line.trim().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    keys.add(line.slice(0, eq).trim());
    if (/<[^>]+>/.test(line)) placeholders.push(line.slice(0, eq).trim());
  }
  return { keys, placeholders };
}

function commandExists(cmd, args = ["--version"]) {
  const r = spawnSync(cmd, args, { stdio: "pipe" });
  return !r.error && r.status === 0;
}

function requireNode() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) throw new Error(`Node.js >= 20 required; current ${process.versions.node}`);
  if (!commandExists("npm")) throw new Error("npm is required");
}

function writeMockManifest() {
  mkdirSync(STATE_DIR, { recursive: true });
  const now = new Date().toISOString();
  const resources = [
    { type: "mock-context-table", name: "meridian-personas" },
    { type: "mock-context-table", name: "meridian-context-edges" },
    { type: "mock-context-table", name: "meridian-accounts" },
    { type: "mock-context-table", name: "meridian-ledger" },
    { type: "mock-policy-gateway", name: "local-policy-engine" },
    { type: "mock-voice-client", name: "azure-voice-live-test-double" },
    { type: "mock-voice-client", name: "elevenlabs-test-double" },
  ];
  let createdAt = now;
  if (existsSync(MANIFEST)) {
    try {
      const prior = JSON.parse(readFileSync(MANIFEST, "utf8"));
      if (prior.created_at) createdAt = prior.created_at;
    } catch {
      // overwritten below with the canonical manifest
    }
  }
  const manifest = {
    manifest_version: 1,
    demo: DEMO_ID,
    mode: "mock",
    owner: "meridian-demo-provisioning",
    cloud_resources_created: false,
    resources,
    created_at: createdAt,
    updated_at: now,
  };
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function install(flags) {
  requireNode();
  const steps = ["npm ci", "npm --prefix demo-ui-v2 ci"];
  if (!flags.has("execute")) return printPlan("install", steps);
  for (const step of steps) {
    const [cmd, ...args] = step.split(" ");
    run(cmd, args);
  }
  console.log("[ok] install complete (idempotent npm ci in root and demo-ui-v2)");
}

async function configure() {
  requireNode();
  const { keys, placeholders } = readEnvTemplate();
  const missing = REQUIRED_TEMPLATE_KEYS.filter((k) => !keys.has(k));
  if (missing.length) throw new Error(`.env.example missing keys: ${missing.join(", ")}`);
  const missingPlaceholders = REQUIRED_TEMPLATE_KEYS.filter((k) => !placeholders.includes(k));
  if (missingPlaceholders.length) {
    throw new Error(`required keys lack obvious placeholders: ${missingPlaceholders.join(", ")}`);
  }
  const envExists = existsSync(join(ROOT, ".env"));
  console.log("[ok] .env.example covers Azure Voice Live, AWS Context/Greenlight, and ElevenLabs placeholders");
  console.log(`[ok] local .env ${envExists ? "present (not read; keep it uncommitted)" : "absent"}`);
  console.log("[ok] active validation mode: mock/dry-run; no real credential is required");
}

function requireMock(flags, command) {
  if (flags.has("mock")) return true;
  fail(`${command} execution requires --mock in this sanitized distribution; omit --execute for a dry-run`, 2);
  return false;
}

async function provision(flags) {
  const steps = [
    "validate provisioning logic with tests/provision.test.ts using injected fakes",
    "write .meridian-demo/mock-provision-manifest.json with deterministic mock resource identifiers",
    "never call AWS, Azure, or ElevenLabs in this executable mock path",
  ];
  if (flags.has("real")) {
    fail("real cloud provisioning is intentionally not executable from this sanitized distribution; use --execute --mock for local validation", 2);
    return;
  }
  if (!flags.has("execute")) return printPlan("provision", steps);
  if (!requireMock(flags, "provision")) return;
  requireNode();
  run("npx", ["vitest", "run", "tests/provision.test.ts"], { quiet: false });
  const manifest = writeMockManifest();
  console.log(`[ok] mock provision converged; manifest resources=${manifest.resources.length}; cloud_resources_created=false`);
  console.log("[ok] re-running is idempotent: the same manifest and deterministic resource identifiers are reused");
}

async function waitForHttp(url, timeoutMs = 12000) {
  const start = Date.now();
  let last = "not started";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become ready at ${url}: ${last}`);
}

async function runDemo(flags, values) {
  const port = valuesPort(values);
  const steps = [
    `build demo-ui-v2 when needed`,
    `start tsx src/orchestrator/demoServer.ts on DEMO_PORT=${port}`,
    `verify http://127.0.0.1:${port}/audit-trails when --once is used`,
  ];
  if (!flags.has("execute")) return printPlan("run", steps);
  if (!requireMock(flags, "run")) return;
  requireNode();
  if (!existsSync(join(ROOT, "demo-ui-v2", "dist", "index.html"))) {
    run("npm", ["--prefix", "demo-ui-v2", "run", "build"]);
  }
  const env = { ...process.env, DEMO_PORT: String(port) };
  if (flags.has("once")) {
    const child = spawn("npx", ["tsx", "src/orchestrator/demoServer.ts"], {
      cwd: ROOT,
      env,
      detached: true,
      stdio: "pipe",
    });
    try {
      await waitForHttp(`http://127.0.0.1:${port}/audit-trails`);
      console.log(`[ok] mock run smoke check passed on port ${port}; stopping server`);
    } finally {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* process already ended */ }
    }
    return;
  }
  console.log(`[run] starting demo server on port ${port}; Ctrl+C stops it`);
  run("npx", ["tsx", "src/orchestrator/demoServer.ts"], { env });
}

function valuesPort(values) {
  const raw = values.get("port");
  if (!raw) return 8787;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("--port must be an integer between 1024 and 65535");
  }
  return port;
}

async function evals(flags) {
  const steps = [
    "npm test (unit, integration, and adversarial suites)",
    "npx tsx scripts/eval.ts (fully offline golden dataset; generated eval artifacts stay ignored)",
  ];
  if (!flags.has("execute")) return printPlan("evals", steps);
  if (!requireMock(flags, "evals")) return;
  requireNode();
  run("npm", ["test"]);
  run("npx", ["tsx", "scripts/eval.ts"]);
  console.log("[ok] offline evals completed; generated raw artifacts are local-only and gitignored");
}

async function teardown(flags, values) {
  const steps = [
    "read .meridian-demo/mock-provision-manifest.json",
    "remove only that manifest/state directory created by this demo",
    "report success when the manifest is already absent (idempotent)",
    "refuse any real cloud deletion path in this sanitized distribution",
  ];
  if (flags.has("real")) {
    fail("real cloud teardown is intentionally not executable from this sanitized distribution; no cloud resources are created by mock provisioning", 2);
    return;
  }
  if (!flags.has("execute")) return printPlan("teardown", steps);
  if (!requireMock(flags, "teardown")) return;
  const confirmation = values.get("confirm") ?? "";
  if (confirmation !== CONFIRM) {
    fail(`teardown is destructive; repeat with --confirm=${CONFIRM}`, 2);
    return;
  }
  if (!existsSync(STATE_DIR)) {
    console.log("[ok] teardown already converged; demo state directory absent");
    return;
  }
  rmSync(STATE_DIR, { recursive: true, force: true });
  console.log("[ok] removed only .meridian-demo mock provisioning state; no cloud resource was touched");
}

function help() {
  console.log(`Usage: node lifecycle.mjs <command> [flags]

Commands:
  install     dependency installation plan; --execute runs npm ci steps
  configure   validate .env.example placeholders and local mode; never reads/writes .env
  provision   dry-run by default; --execute --mock validates mocks and writes mock manifest
  run         dry-run by default; --execute --mock --once smoke-starts and stops the local server
              optional: --port=8787 (1024-65535)
  evals       dry-run by default; --execute --mock runs offline suites
  teardown    dry-run by default; --execute --mock --confirm=${CONFIRM} removes mock state

Guardrails:
  provision and teardown never execute real cloud actions in this sanitized package.
  Use --dry-run explicitly for documentation/validation; omission is already dry-run.
`);
}

const { command, flags, values } = parse(process.argv.slice(2));
try {
  switch (command) {
    case "install": await install(flags); break;
    case "configure": await configure(flags); break;
    case "provision": await provision(flags); break;
    case "run": await runDemo(flags, values); break;
    case "evals": await evals(flags); break;
    case "teardown": await teardown(flags, values); break;
    case undefined:
    case "help":
    case "--help": help(); break;
    default:
      help();
      fail(`unknown command '${command}'`, 2);
  }
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
}
