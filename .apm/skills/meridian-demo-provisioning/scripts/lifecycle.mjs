#!/usr/bin/env node
/**
 * Meridian governed voice demo lifecycle runner.
 *
 * Safety contract:
 * - provision/teardown are dry-run unless --execute is explicit;
 * - mock mode is the only executable mode in this sanitized package;
 * - mock child processes get every provider variable blanked, so neither the
 *   shell nor .env can reach a real service, and the server binds loopback only;
 * - real cloud execution is refused by design in this distribution;
 * - destructive teardown requires --confirm DELETE_MERIDIAN_GOVERNED_VOICE_DEMO;
 * - .env is never read or written by this script.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

const ROOT = process.cwd();
const STATE_DIR = join(ROOT, ".meridian-demo");
const MANIFEST = join(STATE_DIR, "mock-provision-manifest.json");
const DEMO_ID = "meridian-governed-voice-demo";
const CONFIRM = "DELETE_MERIDIAN_GOVERNED_VOICE_DEMO";
const DEFAULT_PORT = 8787;

// Every provider variable the code under src/ reads (a test keeps this complete).
// "" counts as unset there, and demoServer's .env loader skips keys that exist.
const PROVIDER_VARS = [
  "AZURE_VOICE_LIVE_ENDPOINT",
  "AZURE_VOICE_LIVE_API_KEY",
  "AZURE_VOICE_LIVE_TOKEN",
  "AZURE_VOICE_LIVE_REGION",
  "AZURE_VOICE_LIVE_VOICE",
  "AZURE_VOICE_LIVE_PERSONA_VOICE",
  "AZURE_VOICE_LIVE_MODEL",
  "AZURE_VOICE_LIVE_PREFER_LOCALES",
  "AZURE_VOICE_LIVE_BYOM_PROFILE",
  "AZURE_OPENAI_REALTIME_ENDPOINT",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_REALTIME_DEPLOYMENT",
  "AZURE_OPENAI_REALTIME_VOICE",
  "AZURE_FOUNDRY_ENDPOINT",
  "AZURE_FOUNDRY_DEPLOYMENT",
  "AZURE_FOUNDRY_API_KEY",
  "ELEVENLABS_API_KEY",
  "ELEVENLABS_VOICE_ID",
  "ELEVENLABS_MODEL_ID",
  "ELEVENLABS_OUTPUT_FORMAT",
  "ELEVENLABS_BASE_URL",
  "AWS_CONTEXT_ENDPOINT",
  "AWS_CONTEXT_TOKEN",
  "AWS_CONTEXT_REGION",
  "AWS_CONTEXT_CONNECTION_ID",
  "AWS_CONTEXT_GLUE_DB",
  "AWS_AGENT_CONTEXT_ID",
  "AWS_GREENLIGHT_ENDPOINT",
  "AWS_GREENLIGHT_TOKEN",
  "AWS_GREENLIGHT_REGION",
  "GREENLIGHT_ENGINE_ID",
  "GREENLIGHT_GATEWAY_ARN",
  "AWS_REGION",
  "AWS_ACCOUNT_ID",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_PROFILE",
];
const MOCK_NOTICE = "[ok] mock mode: provider settings from .env and the shell are ignored";
const SERVER_ARGS = ["--import", "tsx", "src/orchestrator/demoServer.ts"];

function mockEnv(extra = {}) {
  return {
    ...process.env,
    ...Object.fromEntries(PROVIDER_VARS.map((name) => [name, ""])),
    POLICY_GATEWAY_IMPL: "local",
    SEMANTIC_LAYER_IMPL: "local",
    ...extra,
  };
}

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

// npm and npx are .cmd files on Windows and need a shell there. Every argument
// passed through here is a fixed literal.
function spawnTool(cmd, args, options) {
  if (process.platform !== "win32") return spawnSync(cmd, args, options);
  return spawnSync([cmd, ...args].join(" "), { ...options, shell: true });
}

function run(cmd, args, opts = {}) {
  const r = spawnTool(cmd, args, {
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
  const r = spawnTool(cmd, args, { stdio: "pipe" });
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

function validateEnvTemplate() {
  const { keys, placeholders } = readEnvTemplate();
  const missing = REQUIRED_TEMPLATE_KEYS.filter((k) => !keys.has(k));
  if (missing.length) throw new Error(`.env.example missing keys: ${missing.join(", ")}`);
  const missingPlaceholders = REQUIRED_TEMPLATE_KEYS.filter((k) => !placeholders.includes(k));
  if (missingPlaceholders.length) {
    throw new Error(`required keys lack obvious placeholders: ${missingPlaceholders.join(", ")}`);
  }
}

async function configure() {
  requireNode();
  validateEnvTemplate();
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
  console.log(MOCK_NOTICE);
  run("npx", ["vitest", "run", "tests/provision.test.ts"], { env: mockEnv() });
  const manifest = writeMockManifest();
  console.log(`[ok] mock provision converged; manifest resources=${manifest.resources.length}; cloud_resources_created=false`);
  console.log("[ok] re-running is idempotent: the same manifest and deterministic resource identifiers are reused");
}

function canBind(port, host) {
  return new Promise((resolve) => {
    const server = createServer();
    // An address family this machine does not have is not an occupied port.
    server.once("error", (err) => resolve(err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT"));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

// Only binds and releases: never connects to, signals or stops another process.
async function isPortFree(port) {
  for (const host of [undefined, "0.0.0.0", "127.0.0.1"]) {
    if (!(await canBind(port, host))) return false;
  }
  return true;
}

async function findFreePort(after) {
  for (let port = after + 1; port <= Math.min(after + 100, 65535); port++) {
    if (await isPortFree(port)) return port;
  }
  for (let port = 1024; port < 1124; port++) {
    if (await isPortFree(port)) return port;
  }
  throw new Error("no free port found; pass --port=<free port>");
}

async function portBusyMessage(port) {
  return `port ${port} is already in use by another process; retry with --port=${await findFreePort(port)}`;
}

// The port was free before the spawn; the answer only counts once our child has
// announced that it is listening and is still alive after responding.
async function smokeCheck(child, port, timeoutMs = 20000) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const url = `http://127.0.0.1:${port}/audit-trails`;
  const start = Date.now();
  let last = "not listening yet";
  while (Date.now() - start < timeoutMs) {
    if (exited()) {
      throw new Error(`demo server exited before the smoke check passed on port ${port}: ${stderr.trim().slice(-800)}`);
    }
    if (stdout.includes(`http://localhost:${port}`)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (res.ok && !exited()) return;
        last = `HTTP ${res.status}`;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`server did not become ready at ${url}: ${last}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  const force = setTimeout(() => child.kill("SIGKILL"), 5000);
  await closed;
  clearTimeout(force);
}

async function runDemo(flags, values) {
  const port = valuesPort(values);
  const steps = [
    `check that port ${port} is free`,
    `build demo-ui-v2 when needed`,
    `start src/orchestrator/demoServer.ts (tsx) on DEMO_PORT=${port}`,
    `verify http://127.0.0.1:${port}/audit-trails when --once is used`,
  ];
  if (!flags.has("execute")) return printPlan("run", steps);
  if (!requireMock(flags, "run")) return;
  requireNode();
  if (!(await isPortFree(port))) return fail(await portBusyMessage(port));
  if (!existsSync(join(ROOT, "demo-ui-v2", "dist", "index.html"))) {
    run("npm", ["--prefix", "demo-ui-v2", "run", "build"]);
  }
  console.log(MOCK_NOTICE);
  const env = mockEnv({ DEMO_PORT: String(port), DEMO_HOST: "127.0.0.1" });
  if (flags.has("once")) {
    // A single node process (no npx wrapper), so "child alive" means "server alive".
    const child = spawn(process.execPath, SERVER_ARGS, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await smokeCheck(child, port);
      console.log(`[ok] mock run smoke check passed on port ${port}; stopping server`);
    } finally {
      await stopChild(child);
    }
    return;
  }
  console.log(`[run] starting demo server on port ${port}; open http://localhost:${port}; Ctrl+C stops it`);
  await serve(env);
}

// Runs the server in the foreground and passes termination on, so no child is left behind.
async function serve(env) {
  const child = spawn(process.execPath, SERVER_ARGS, { cwd: ROOT, env, stdio: "inherit" });
  let stopping = false;
  const forward = (signal) => {
    stopping = true;
    child.kill(signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, forward);
  const [code, signal] = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (...result) => resolve(result));
  });
  for (const name of signals) process.off(name, forward);
  if (!stopping && code !== 0) throw new Error(`demo server exited ${code ?? signal}`);
}

function valuesPort(values) {
  const raw = values.get("port");
  if (!raw) return DEFAULT_PORT;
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
  console.log(MOCK_NOTICE);
  run("npm", ["test"], { env: mockEnv() });
  run("npx", ["tsx", "scripts/eval.ts"], { env: mockEnv() });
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

function missingDependencies(dir) {
  const pkg = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(
    (name) => !existsSync(join(ROOT, dir, "node_modules", name, "package.json")),
  );
}

/** Read-only: prints one line per check and returns the number of blockers. */
async function doctorChecks(port, portRequested) {
  let blockers = 0;
  const report = (level, message) => {
    if (level === "blocked") blockers++;
    console.log(`[${level}] ${message}`);
  };

  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20) report("blocked", `Node.js ${process.versions.node}; fix: install Node.js 20 or newer`);
  else if (major === 20 && minor < 19) {
    report("warn", `Node.js ${process.versions.node}; the UI build needs 20.19 or newer; fix: upgrade Node.js`);
  } else report("ok", `Node.js ${process.versions.node}`);

  if (commandExists("npm")) report("ok", "npm available");
  else report("blocked", "npm not found; fix: install npm (it ships with Node.js)");

  for (const [dir, label, fix] of [
    [".", "root", "npm ci"],
    ["demo-ui-v2", "demo-ui-v2", "npm --prefix demo-ui-v2 ci"],
  ]) {
    try {
      const missing = missingDependencies(dir);
      if (missing.length) report("warn", `${label} dependencies not installed (${missing.length} missing); fix: ${fix}`);
      else report("ok", `${label} dependencies installed`);
    } catch {
      report("blocked", `cannot read ${join(dir, "package.json")}; fix: run from the root of a complete clone`);
    }
  }

  try {
    validateEnvTemplate();
    report("ok", ".env.example is valid");
  } catch (err) {
    report("blocked", `${err instanceof Error ? err.message : String(err)}; fix: git restore .env.example`);
  }

  if (existsSync(join(ROOT, ".env"))) {
    report("warn", ".env present (not read); setup and start:mock ignore its provider settings, but `npm run demo` loads it and can reach real services");
  } else report("ok", ".env absent (mock mode needs none)");

  if (await isPortFree(port)) report("ok", `port ${port} is free`);
  else {
    // Busy by default is avoidable with --port; a busy port the user asked for is not.
    report(portRequested ? "blocked" : "warn", `${await portBusyMessage(port)}`);
  }
  return blockers;
}

async function doctor(values) {
  const blockers = await doctorChecks(valuesPort(values), values.has("port"));
  if (blockers) fail(`doctor found ${blockers} blocker(s); apply the fixes above`);
}

async function setup(flags, values) {
  const requested = values.has("port");
  let port = valuesPort(values);
  if (!requested && !(await isPortFree(port))) {
    const free = await findFreePort(port);
    console.log(`[warn] default port ${port} is already in use by another process; using port ${free} instead`);
    port = free;
  }
  const portValues = new Map([["port", String(port)]]);
  const stages = [
    ["doctor", () => doctor(portValues)],
    ["install", () => install(flags)],
    ["configure", () => configure()],
    ["provision (mock)", () => provision(flags)],
    ["evals", () => evals(flags)],
    ["smoke check (run --once)", () => runDemo(new Set([...flags, "once"]), portValues)],
  ];
  if (!flags.has("execute")) {
    return printPlan("setup", stages.map(([name]) => name).concat(`use port ${port}`));
  }
  if (!requireMock(flags, "setup")) return;
  if (flags.has("real")) return fail("real cloud setup is intentionally not available; use --execute --mock", 2);
  for (const [name, stage] of stages) {
    console.log(`\n[setup] ${name}`);
    try {
      await stage();
    } catch (err) {
      return fail(`setup stopped at step '${name}': ${err instanceof Error ? err.message : String(err)}`);
    }
    if (process.exitCode) return fail(`setup stopped at step '${name}'`, process.exitCode);
  }
  const suffix = port === DEFAULT_PORT ? "" : ` -- --port=${port}`;
  console.log("\n[ok] setup complete: doctor, install, configure, mock provision, evals and smoke check passed");
  console.log(`[next] npm run start:mock${suffix}   then open http://localhost:${port}`);
}

function help() {
  console.log(`Usage: node lifecycle.mjs <command> [flags]

Commands:
  doctor      read-only environment check; optional: --port=8787
  setup       dry-run by default; --execute --mock goes from fresh clone to verified demo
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
    case "doctor": await doctor(values); break;
    case "setup": await setup(flags, values); break;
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
