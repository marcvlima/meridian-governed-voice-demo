import { useDemo } from "./store";
import { connect, endCall, runScene, setSource } from "./session";
import { SCENES } from "./scenes";

/** WebMCP — exposes the console to in-browser agents via
 *  navigator.modelContext. Tools use the meridian.* namespace from the PoC
 *  v2 spec. Degrades to "unavailable" on browsers without the API. */

interface WebMcpTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => unknown;
}

interface ModelContextLike {
  provideContext?: (ctx: { tools: WebMcpTool[] }) => void;
  registerTool?: (tool: WebMcpTool) => void;
}

const tools: WebMcpTool[] = [
  {
    name: "meridian.connect",
    description:
      "Open a Meridian Line call for a persona (participant session) — or attach the bridge watcher when Input · Ponte is selected.",
    inputSchema: {
      type: "object",
      properties: {
        persona_id: { type: "string", enum: ["P-001", "P-101", "P-002", "P-003", "P-004"] },
      },
    },
    execute: (args) => {
      const s = useDemo.getState();
      if (typeof args["persona_id"] === "string") s.set({ personaId: args["persona_id"] });
      connect();
      return { ok: true, source: useDemo.getState().source };
    },
  },
  {
    name: "meridian.end_call",
    description: "End the active Meridian Line call (or stop watching the bridge call).",
    inputSchema: { type: "object", properties: {} },
    execute: () => {
      endCall();
      return { ok: true };
    },
  },
  {
    name: "meridian.set_source",
    description:
      "Switch the input source: 'bridge' (Input · Ponte — watch the synthetic client call over /monitor) or 'mic' (participant session over /session).",
    inputSchema: {
      type: "object",
      properties: { source: { type: "string", enum: ["bridge", "mic"] } },
      required: ["source"],
    },
    execute: (args) => {
      const source = args["source"] === "mic" ? "mic" : "bridge";
      setSource(source);
      return { ok: true, source };
    },
  },
  {
    name: "meridian.run_scene",
    description:
      "Run a demo scene from the closed catalog: " +
      SCENES.map((s) => s.id).join(", ") +
      ". Requires a participant session (Input · Microfone).",
    inputSchema: {
      type: "object",
      properties: { scene_id: { type: "string", enum: SCENES.map((s) => s.id) } },
      required: ["scene_id"],
    },
    execute: (args) => runScene(String(args["scene_id"] ?? "")),
  },
  {
    name: "meridian.get_state",
    description: "Snapshot of the console: call state, input source, persona, transcript and card counts.",
    inputSchema: { type: "object", properties: {} },
    execute: () => {
      const s = useDemo.getState();
      return {
        callState: s.callState,
        conn: s.conn,
        source: s.source,
        mode: s.mode,
        persona: s.persona,
        voiceAvailable: s.voiceAvailable,
        transcript: s.transcript.length,
        auditEntries: s.audit.length,
        cards: s.cards.map((c) => c.type),
        auditTraceId: s.auditTraceId,
      };
    },
  },
];

export function registerWebMcp() {
  const mc = (navigator as Navigator & { modelContext?: ModelContextLike }).modelContext;
  if (!mc || (typeof mc.provideContext !== "function" && typeof mc.registerTool !== "function")) {
    useDemo.getState().set({ webmcp: "unavailable" });
    return;
  }
  try {
    if (typeof mc.provideContext === "function") {
      mc.provideContext({ tools });
    } else {
      for (const t of tools) mc.registerTool!(t);
    }
    useDemo.getState().set({ webmcp: "armed" });
  } catch {
    useDemo.getState().set({ webmcp: "unavailable" });
  }
}
