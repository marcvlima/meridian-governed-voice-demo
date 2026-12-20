/**
 * Roteiro runner — the institution-service demo script, headless.
 *
 * Connects to the running demo server (npm run demo, default :8787) and fires
 * `run_roteiro`: the persona speaks the full ordered script for both registos
 * (bank + card company) through the real governed path. Prints the per-step
 * result and exits non-zero on any integration error or missing divergence.
 *
 * Usage:
 *   npx tsx scripts/roteiro.ts [--port 8787] [--registros P-001] [--voice]
 *
 * --registros names registo ids or client refs — "P-001" resolves to both of
 * that persona's institutions; an institution id (inst-meridian-bank,
 * inst-aurora-card) selects it directly.
 *
 * --voice runs the script through Voice Live: one session per persona — the
 * voice session is bound to one persona at connect and the roteiro iterates
 * her institution registos inside that session.
 */
import { WebSocket } from "ws";
import { InstitutionRegistry } from "../src/institutions/institutionRegistry.js";

const port = arg("--port") ?? process.env.DEMO_PORT ?? "8787";
const registros = (arg("--registros") ?? "P-001").split(",");
const voice = process.argv.includes("--voice");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/**
 * The session persona a registo name binds to — an institution id resolves
 * to its client_ref, a client_ref resolves to itself. Falls back to the raw
 * name when the registry is unreadable (the server surfaces the real error).
 */
function sessionPersona(name: string): string {
  try {
    const inst = new InstitutionRegistry()
      .list()
      .find((i) => i.institution_id === name || i.client_ref === name);
    return inst?.client_ref ?? name;
  } catch {
    return name;
  }
}

interface Step {
  step: string;
  status: string;
  detail?: string;
}
interface Registo {
  persona_id: string;
  institution_id: string;
  institution_role: string;
  steps: Step[];
}
interface RoteiroResult {
  registros: Registo[];
  errors: number;
  divergent: boolean;
  passed: boolean;
  aborted_at: string | null;
  duration_ms: number;
}

function printResult(r: RoteiroResult): void {
  for (const reg of r.registros) {
    console.log(
      `\nregisto ${reg.persona_id} · ${reg.institution_id} (${reg.institution_role})`,
    );
    for (const s of reg.steps) {
      console.log(`  ${s.status.padEnd(9)} ${s.step}${s.detail ? ` — ${s.detail}` : ""}`);
    }
  }
  console.log(
    `errors=${r.errors} divergent=${r.divergent}` +
      `${r.aborted_at ? ` aborted_at=${r.aborted_at}` : ""}` +
      ` duration_ms=${r.duration_ms} → ${r.passed ? "PASSED" : "FAILED"}`,
  );
}

/** One WS session, one roteiro run — `regList` is the registo names for this
 *  persona's run (institution ids or client refs; resolved server-side). */
function runSession(persona: string, regList: string[], timeoutMs: number): Promise<RoteiroResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/session`);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("timeout waiting roteiro_result"));
    }, timeoutMs);
    ws.on("open", () => {
      ws.send(JSON.stringify({ type: "connect", persona_id: persona }));
    });
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "connected") {
        if (voice && !msg.voice_available) {
          clearTimeout(timer);
          ws.close();
          reject(new Error("--voice requested but the session has no voice armed"));
          return;
        }
        ws.send(JSON.stringify({ type: "run_roteiro", registros: regList, voice }));
        return;
      }
      if (msg.type === "activity") {
        console.log(`  · ${msg.label}`);
        return;
      }
      if (msg.type === "transcript" && msg.speaker === "client") {
        console.log(`  "${msg.text}"`);
        return;
      }
      if (msg.type === "roteiro_result") {
        clearTimeout(timer);
        ws.close();
        resolve(msg.result as RoteiroResult);
      }
    });
    ws.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

const results: RoteiroResult[] = [];
if (voice) {
  // One voice session per persona — each run iterates that persona's
  // institution registos inside the session. [BR1.1]
  const personas = [...new Set(registros.map(sessionPersona))];
  for (const p of personas) {
    const regs = registros.filter((n) => sessionPersona(n) === p);
    results.push(await runSession(p, regs, 420_000));
  }
} else {
  results.push(await runSession(sessionPersona(registros[0]!), registros, 180_000));
}

const errors = results.reduce((n, r) => n + r.errors, 0);
const passed = results.every((r) => r.passed);
for (const r of results) printResult(r);
console.log(`\ntotal errors=${errors} → ${passed ? "PASSED" : "FAILED"}`);
process.exit(passed ? 0 : 1);
