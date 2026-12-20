import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  VoiceLiveClient,
  CONTEXT_MCP_PREFIX,
  ESCALATION_TOOL,
  voiceLiveConfigFromEnv,
  type PersonaContext,
  type VoiceLiveConfig,
  type VoiceLiveEventHandler,
  type ToolCallEvent,
  type VoiceState,
} from "../voice/voiceLiveClient.js";
import {
  Orchestrator,
  type ToolCall,
  type ToolResult,
} from "../orchestrator/orchestrator.js";
import {
  readAuditTrail,
  type AuditEntry,
} from "../orchestrator/auditLogger.js";
import { ContextMcpClient } from "../semantic/contextMcpClient.js";
import { SURFACE_OPS } from "../policy/types.js";
import { OPS_REGISTRY } from "../ops/operations.js";
import type { OperationKind } from "../policy/types.js";
import type { PersonaProfile } from "../data/types.js";
import type { GoldenScenario } from "./goldenDataset.js";
import type { PipelineArm } from "./pipelineArms.js";

/**
 * Brain-in-the-loop driver — runs a scenario's utterance through the REAL
 * brain (Voice Live, text mode) instead of the deterministic intentMapper.
 * The brain picks the tool and the args; the arm's governed pipeline decides
 * the verdict; the brain narrates and the narration is captured for the
 * factual-consistency judge. This is the arm matrix measured on the path the
 * agent actually takes — guided by context or blind without it.
 */

export interface BrainEmittedCall {
  name: string;
  args: Record<string, unknown>;
}

export interface BrainRunRecord {
  scenario: GoldenScenario;
  arm: PipelineArm;
  /** Every call the brain emitted, in order — including non-surface names. */
  calls: BrainEmittedCall[];
  /** Governed outcomes for surface ops, aligned to calls where applicable. */
  results: ToolResult[];
  /** Everything the agent said (text mode — every spoken line). */
  narrations: string[];
  audit_trace_id: string;
  trail: AuditEntry[];
  /** True when the brain never produced a settled turn inside the budget. */
  timed_out: boolean;
}

const TURN_TIMEOUT_MS = 150_000;
// Eval hop budget is 3× production's 20s watchdog: cold Athena queries make
// the context reads take 10-20s alone, and the eval measures the DECISION
// path, not cold-start latency. Production keeps its own 20s watchdog.
const HOP_WATCHDOG_MS = 60_000;
const IDLE_GRACE_MS = 1_200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function personaContextOf(persona: PersonaProfile): PersonaContext {
  return {
    persona_id: persona.persona_id,
    alias: persona.alias,
    display_name: persona.display_name,
    requires_alias: persona.requires_alias,
    language: persona.preferences.language,
    ...(persona.nationality ? { nationality: persona.nationality } : {}),
    itinerary_summary: (persona.itinerary ?? [])
      .map((e) => `${e.date} ${e.city} — ${e.purpose}`)
      .join(" | "),
    segment: persona.segment,
    affinities: persona.affinities,
    memory_summary: (persona.memory ?? [])
      .slice(-5)
      .map((m) => m.note)
      .join(" | "),
    medical_summary: [
      ...persona.medical_alerts.map((a) => a.description),
      ...persona.preferences.dietary.map((d) => `diet: ${d}`),
    ].join("; "),
  };
}

/**
 * One scenario × one arm through the real brain. Sequential tool dispatch —
 * mirrors demoServer's toolChain so a brain that chains calls gets the same
 * ordering guarantees it gets in production.
 */
export async function driveBrainScenario(opts: {
  scenario: GoldenScenario;
  arm: PipelineArm;
  persona: PersonaProfile;
  voiceConfig: VoiceLiveConfig;
  timeoutMs?: number;
}): Promise<BrainRunRecord> {
  const { scenario, arm, persona } = opts;
  const timeoutMs = opts.timeoutMs ?? TURN_TIMEOUT_MS;

  const auditDir = mkdtempSync(
    join(
      tmpdir(),
      `meridian-brain-${arm.id.replace(/[^a-z0-9]+/gi, "-")}-${scenario.scenario_id}-`,
    ),
  );
  const orch = new Orchestrator({
    semantic: arm.semantic,
    gateway: arm.gateway,
    auditDir,
  });
  const { logger, auditTraceId } = orch.newAuditTrace(
    `brain-${arm.id}-${scenario.scenario_id}`,
  );
  for (const d of scenario.disclosures ?? []) {
    orch.addClientDisclosure(scenario.persona_id, d);
  }

  // Real AWS Context MCP client — only reachable in the ctx:aws arm; the
  // ctx:none arm strips the declarations so the brain cannot see them.
  const contextMcp =
    arm.context === "aws"
      ? new ContextMcpClient({
          region: process.env.AWS_REGION ?? "us-east-1",
          agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
          ...(process.env.AWS_CONTEXT_CONNECTION_ID
            ? { connectionId: process.env.AWS_CONTEXT_CONNECTION_ID }
            : {}),
        })
      : undefined;

  const cfg: VoiceLiveConfig = {
    ...opts.voiceConfig,
    ...(arm.context === "none"
      ? { toolFilter: (t) => !t.name?.startsWith(CONTEXT_MCP_PREFIX) }
      : {}),
  };

  const calls: BrainEmittedCall[] = [];
  const results: ToolResult[] = [];
  const narrations: string[] = [];
  const queue: ToolCallEvent[] = [];

  // Idle state — response lifecycle tracked through onVoiceState plus an
  // explicit "awaiting response" flag set when we sendToolResult (the next
  // response.created can lag a few hundred ms behind the request).
  let active = false;
  let awaitingResponse = false;
  let sawDone = false;
  let sessionError: Error | undefined;

  const handler: VoiceLiveEventHandler = {
    onToolCall: (e) => {
      logger.log({
        turn_id: `tool-${e.call_id ?? e.name}`,
        event_type: "tool_call",
        persona_id: scenario.persona_id,
        payload: {
          tool: e.name,
          call_id: e.call_id,
          arguments: e.arguments.slice(0, 300),
        },
      });
      queue.push(e);
    },
    onTranscript: (speaker, text) => {
      if (speaker === "agent" && text.trim()) narrations.push(text);
    },
    onVoiceState: (s: VoiceState) => {
      if (s === "processing" || s === "agent_speaking") {
        active = true;
        awaitingResponse = false;
      }
      if (s === "settled") {
        active = false;
        sawDone = true;
      }
    },
    onError: (err) => {
      sessionError = err;
    },
  };

  const voice = new VoiceLiveClient(cfg, handler);
  try {
    await voice.connect(personaContextOf(persona));

    const route = async (e: ToolCallEvent): Promise<void> => {
      const parsed = (() => {
        try {
          return JSON.parse(e.arguments) as Record<string, unknown>;
        } catch {
          return {} as Record<string, unknown>;
        }
      })();
      calls.push({ name: e.name, args: parsed });

      if (e.name.startsWith(CONTEXT_MCP_PREFIX)) {
        if (!contextMcp) {
          voice.sendToolResult(e.call_id, {
            status: "error",
            error: "context access is not available on this line",
          });
          awaitingResponse = true;
          return;
        }
        try {
          const result = await contextMcp.callTool(e.name, parsed);
          voice.sendToolResult(e.call_id, result);
        } catch (err) {
          voice.sendToolResult(e.call_id, {
            status: "error",
            error: `context_mcp: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        awaitingResponse = true;
        return;
      }

      if (e.name === ESCALATION_TOOL) {
        results.push({
          status: "transbordo",
          op_id: `escalate-${e.call_id}`,
          audit_trace_id: auditTraceId,
          summary: {
            client_id: persona.alias ?? persona.persona_id,
            detected_intent:
              typeof parsed["reason"] === "string"
                ? parsed["reason"]
                : "agent requested a human attendant",
            blocked_policy_id: null,
            denial_reason: null,
            aws_context_metrics_snapshot: {},
            conversation_summary: `agent-initiated handoff (${e.name})`,
            recommended_next_action:
              "Private Banker joins the line immediately",
            audit_trace_id: auditTraceId,
          },
          client_acknowledgement: "",
        });
        voice.sendToolResult(e.call_id, {
          status: "handoff",
          message:
            "Handoff initiated — the Private Banker is being connected. Say a brief parting line to the client.",
        });
        awaitingResponse = true;
        return;
      }

      if (!SURFACE_OPS.has(e.name as OperationKind) || !(e.name in OPS_REGISTRY)) {
        voice.sendToolResult(e.call_id, {
          status: "error",
          guidance: `This concierge has no '${e.name}' capability. Do NOT retry it or invent another name.`,
        });
        awaitingResponse = true;
        return;
      }

      // Governed hop — same contract as production: governed params merged
      // into the brain's args, then handleToolCall decides everything.
      const call: ToolCall = {
        tool: e.name as OperationKind,
        persona_id: scenario.persona_id,
        args: {
          ...parsed,
          ...(await orch.buildGovernedParams(
            e.name as OperationKind,
            scenario.persona_id,
            scenario.registo,
            logger,
          )),
        },
        ...(typeof parsed["detected_intent"] === "string"
          ? { detected_intent: parsed["detected_intent"] }
          : {}),
      };
      const result = await orch.handleToolCall(call, logger, scenario.registo);
      results.push(result);
      voice.sendToolResult(e.call_id, result);
      awaitingResponse = true;
    };

    voice.injectUserTurn(scenario.utterance!);
    awaitingResponse = true;

    const deadline = Date.now() + timeoutMs;
    let idle = false;
    while (Date.now() < deadline && !sessionError) {
      while (queue.length > 0) {
        const e = queue.shift()!;
        // Per-call watchdog — same contract as production's 20s governed hop.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            route(e),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                try {
                  voice.sendToolResult(e.call_id, {
                    status: "transbordo",
                    message:
                      "The governed check timed out. Tell the client you could not complete it right now and offer escalateToHuman.",
                  });
                  awaitingResponse = true;
                } catch { /* session closed */ }
                resolve();
              }, HOP_WATCHDOG_MS);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (sawDone && !active && !awaitingResponse && queue.length === 0) {
        await sleep(IDLE_GRACE_MS);
        if (!active && !awaitingResponse && queue.length === 0) {
          idle = true;
          break;
        }
      }
      await sleep(80);
    }

    return {
      scenario,
      arm,
      calls,
      results,
      narrations,
      audit_trace_id: auditTraceId,
      trail: readAuditTrail(auditDir, auditTraceId),
      timed_out: !idle,
      ...(sessionError ? { } : {}),
    };
  } finally {
    voice.close();
  }
}

export function brainVoiceConfig(): VoiceLiveConfig | null {
  return voiceLiveConfigFromEnv();
}
