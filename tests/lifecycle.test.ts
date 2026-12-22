import { spawn } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createDemoServer } from "../src/orchestrator/demoServer.js";
import { tmpAuditDir } from "./helpers.js";

/** Lifecycle runner: doctor, setup guards and the port preflight. */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RUNNER = join(ROOT, ".apm/skills/meridian-demo-provisioning/scripts/lifecycle.mjs");

// Asynchronous on purpose: the occupying server below must keep answering.
function lifecycle(args: string[], cwd = ROOT): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, ...args], { cwd });
    let out = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (out += String(chunk)));
    child.on("close", (code) => resolve({ code, out }));
  });
}

let occupant: Server;
let busyPort: number;
let requests = 0;

beforeAll(async () => {
  occupant = createServer((_req, res) => {
    requests++;
    res.end("[]");
  });
  await new Promise<void>((r) => occupant.listen(0, r));
  busyPort = (occupant.address() as { port: number }).port;
});

afterAll(() => {
  occupant.close();
});

describe("run port preflight", () => {
  it("fails on a busy port without touching the process that holds it", async () => {
    const r = await lifecycle(["run", "--execute", "--mock", "--once", `--port=${busyPort}`]);
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(
      new RegExp(`port ${busyPort} is already in use by another process; retry with --port=\\d+`),
    );
    expect(r.out).not.toContain("smoke check passed");
    expect(occupant.listening).toBe(true);
    expect(requests).toBe(0);
  });
});

describe("doctor", () => {
  it("detects a process listening on 0.0.0.0", async () => {
    const holder = createServer();
    await new Promise<void>((r) => holder.listen(0, "0.0.0.0", r));
    const { port } = holder.address() as AddressInfo;
    try {
      const r = await lifecycle(["doctor", `--port=${port}`]);
      expect(r.out).toContain(`[blocked] port ${port} is already in use`);
    } finally {
      holder.close();
    }
  });

  it("blocks on a busy port that was asked for", async () => {
    const r = await lifecycle(["doctor", `--port=${busyPort}`]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`[blocked] port ${busyPort} is already in use`);
  });

  it("treats missing dependencies as a warning and never reads .env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-doctor-"));
    try {
      mkdirSync(join(dir, "demo-ui-v2"));
      for (const file of ["package.json", "demo-ui-v2/package.json", ".env.example"]) {
        copyFileSync(join(ROOT, file), join(dir, file));
      }
      // A directory named .env: any attempt to read it would throw.
      mkdirSync(join(dir, ".env"));
      const r = await lifecycle(["doctor"], dir);
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/\[warn\] root dependencies not installed .*fix: npm ci/);
      expect(r.out).toContain("[warn] .env present (not read)");

      writeFileSync(join(dir, ".env.example"), "AWS_REGION=somewhere\n");
      const broken = await lifecycle(["doctor"], dir);
      expect(broken.code).not.toBe(0);
      expect(broken.out).toContain("[blocked] .env.example missing keys");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("setup", () => {
  it("is a dry-run unless --execute is given", async () => {
    const r = await lifecycle(["setup"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("[dry-run] setup would execute");
  });

  it("refuses to execute without --mock", async () => {
    const r = await lifecycle(["setup", "--execute"]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("requires --mock");
  });

  it("picks another port when the default one is busy", async () => {
    // Hold 8787 ourselves; if something else already does, it is busy either way.
    const holder = createServer();
    await new Promise<void>((r) => {
      holder.once("error", () => r());
      holder.listen(8787, () => r());
    });
    try {
      const r = await lifecycle(["setup"]);
      expect(r.out).toMatch(/default port 8787 is already in use .* using port (?!8787)\d+ instead/);
    } finally {
      if (holder.listening) holder.close();
    }
  });
});

describe("mock mode isolation", () => {
  it("binds loopback only when DEMO_HOST says so", async () => {
    const server = createDemoServer({
      port: 0,
      env: { DEMO_HOST: "127.0.0.1" },
      auditDir: tmpAuditDir(),
    });
    await server.ready;
    expect((server.http.address() as AddressInfo).address).toBe("127.0.0.1");
    await server.close();
  });

  it("lists every provider variable that src/ reads", () => {
    const listed = readFileSync(RUNNER, "utf8").split("const PROVIDER_VARS = [")[1]!.split("];")[0]!;
    const sources = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => readFileSync(join(ROOT, "src", file), "utf8"))
      .join("\n");
    const read = [...sources.matchAll(/env(?:\.|\[")((?:AZURE|AWS|ELEVENLABS|GREENLIGHT)_\w+)/g)];
    expect(read.length).toBeGreaterThan(20);
    expect(read.map((m) => m[1]!).filter((name) => !listed.includes(`"${name}"`))).toEqual([]);
  });

  it("never reaches providers configured in .env or the shell", async () => {
    let connections = 0;
    const trap = createTcpServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((r) => trap.listen(0, "127.0.0.1", r));
    const target = `127.0.0.1:${(trap.address() as AddressInfo).port}`;

    const probe = createTcpServer();
    await new Promise<void>((r) => probe.listen(0, r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));

    // A throwaway copy of the server, with a prebuilt UI stub so nothing is built.
    const dir = mkdtempSync(join(tmpdir(), "meridian-mock-"));
    for (const item of ["src", "data", ".apm", "package.json", "tsconfig.json"]) {
      cpSync(join(ROOT, item), join(dir, item), { recursive: true });
    }
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    mkdirSync(join(dir, "demo-ui-v2", "dist"), { recursive: true });
    writeFileSync(join(dir, "demo-ui-v2", "dist", "index.html"), "stub");
    writeFileSync(
      join(dir, ".env"),
      [
        `AZURE_OPENAI_REALTIME_ENDPOINT=ws://${target}`,
        "AZURE_OPENAI_API_KEY=fake",
        `AWS_GREENLIGHT_ENDPOINT=http://${target}/mcp`,
        "POLICY_GATEWAY_IMPL=greenlight",
        "SEMANTIC_LAYER_IMPL=aws-context",
      ].join("\n"),
    );

    const runner = spawn(
      process.execPath,
      [RUNNER, "run", "--execute", "--mock", `--port=${port}`],
      {
        cwd: dir,
        env: {
          ...process.env,
          AZURE_VOICE_LIVE_ENDPOINT: `ws://${target}/voice-live/realtime`,
          AZURE_VOICE_LIVE_API_KEY: "fake",
          AZURE_VOICE_LIVE_VOICE: "fake",
          AWS_AGENT_CONTEXT_ID: "fake",
          AWS_ACCESS_KEY_ID: "fake",
          AWS_SECRET_ACCESS_KEY: "fake",
        },
      },
    );
    const exit = new Promise((r) => runner.once("exit", r));
    let out = "";
    runner.stdout.on("data", (chunk) => (out += String(chunk)));
    runner.stderr.on("data", (chunk) => (out += String(chunk)));
    try {
      await expect.poll(() => out, { timeout: 10_000 }).toContain("Voice: text-only");
      expect(out).toContain("[ok] mock mode: provider settings from .env and the shell are ignored");

      const messages: Record<string, unknown>[] = [];
      const socket = new WebSocket(`ws://127.0.0.1:${port}/session`);
      socket.on("message", (data) => messages.push(JSON.parse(String(data))));
      await new Promise((r) => socket.once("open", r));
      socket.send(JSON.stringify({ type: "connect", persona_id: "P-001" }));
      await expect.poll(() => messages.find((m) => m["type"] === "connected")).toBeDefined();
      expect(messages.find((m) => m["type"] === "connected")!["voice_available"]).toBe(false);
      socket.send(JSON.stringify({ type: "utterance", persona_id: "P-001", text: "Exchange 400 to EUR" }));
      await expect.poll(() => messages.find((m) => m["kind"] === "verdict")).toBeDefined();
      socket.send(JSON.stringify({ type: "end" }));
      socket.close();
      expect(connections).toBe(0);
    } finally {
      runner.kill("SIGTERM");
      await exit;
      trap.close();
      rmSync(dir, { recursive: true, force: true });
    }
    // The server child went down with the runner.
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  }, 20_000);
});
