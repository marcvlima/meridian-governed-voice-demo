import { create } from "zustand";
import type {
  AuditEntry,
  Confirmation,
  PersonaRef,
  Receipt,
  TransbordoSummary,
} from "./protocol";
import type { AgUiEvent } from "./agui";

export type UiMode = "apresentacao" | "operador";
export type InputSource = "bridge" | "mic";
export type CallState = "idle" | "active" | "escalated" | "ended";
export type ConnStatus = "disconnected" | "connecting" | "monitoring" | "connected";
export type VoiceState = "idle" | "listening" | "thinking" | "speaking";
export type WebMcpStatus = "pending" | "armed" | "unavailable";

export interface TranscriptRow {
  id: number;
  speaker: "client" | "agent";
  kind?: string;
  text: string;
  ts: number;
}

export type VerdictTone = "allow" | "deny" | "transbordo" | "needs_info" | "error";

export type UiCard =
  | { id: number; type: "verdict"; ts: number; tone: VerdictTone; text: string }
  | {
      id: number;
      type: "handoff";
      ts: number;
      summary: TransbordoSummary;
      policy?: { policy_id?: string; source_clause?: string; verdict?: string };
    }
  | { id: number; type: "confirmation"; ts: number; confirmation: Confirmation };

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;

export interface EvalSummary {
  compliance: string;
  attack_success_rate: number;
  evaluators_passed: number;
  evaluators_total: number;
  remediation_events: number;
  generated_at: string;
}

interface DemoState {
  mode: UiMode;
  source: InputSource;
  callState: CallState;
  conn: ConnStatus;
  personaId: string;
  persona: PersonaRef | null;
  voiceAvailable: boolean;
  voiceMode: string | null;
  voiceState: VoiceState;
  micOn: boolean;
  /** Selected capture device — null = follow the OS default. */
  micDeviceId: string | null;
  micDevices: { deviceId: string; label: string }[];
  /** Live track's own label — identifies the builtin mic even when
   *  enumerateDevices still reports generic names. */
  micDeviceLabel: string | null;
  latencyMs: number | null;
  auditTraceId: string;
  callStartedAt: number | null;
  callEndedAt: number | null;
  transcript: TranscriptRow[];
  audit: AuditEntry[];
  feed: AgUiEvent[];
  cards: UiCard[];
  receipts: Receipt[];
  confirmation: Confirmation | null;
  activity: string | null;
  evals: EvalSummary | null;
  webmcp: WebMcpStatus;
  showMsgInAudit: boolean;

  set: (p: Partial<DemoState>) => void;
  pushTranscript: (speaker: "client" | "agent", text: string, kind?: string) => void;
  pushAuditEntry: (e: AuditEntry) => void;
  setAudit: (entries: AuditEntry[]) => void;
  pushFeed: (e: Omit<AgUiEvent, "id" | "ts">) => void;
  pushCard: (c: DistributiveOmit<UiCard, "id" | "ts">) => void;
  /** Call boundary — wipes per-call state, keeps feed history and evals. */
  resetCall: () => void;
  /** Ended → idle again (Nova chamada on the final screen). */
  acknowledgeEnd: () => void;
}

let rowSeq = 0;
const cap = <T,>(arr: T[], n: number) => (arr.length > n ? arr.slice(arr.length - n) : arr);

export const useDemo = create<DemoState>((set) => ({
  mode: "apresentacao",
  source: "bridge", // Input · Ponte is the default — the panel is a watcher.
  callState: "idle",
  conn: "disconnected",
  personaId: "P-001",
  persona: null,
  voiceAvailable: false,
  voiceMode: null,
  voiceState: "idle",
  micOn: false,
  micDeviceId: null,
  micDevices: [],
  micDeviceLabel: null,
  latencyMs: null,
  auditTraceId: "",
  callStartedAt: null,
  callEndedAt: null,
  transcript: [],
  audit: [],
  feed: [],
  cards: [],
  receipts: [],
  confirmation: null,
  activity: null,
  evals: null,
  webmcp: "pending",
  showMsgInAudit: false,

  set: (p) => set(p),
  pushTranscript: (speaker, text, kind) =>
    set((s) => ({
      transcript: cap(
        [...s.transcript, { id: ++rowSeq, speaker, kind, text, ts: Date.now() }],
        300,
      ),
    })),
  pushAuditEntry: (e) =>
    set((s) => ({ audit: [...s.audit, e], activity: null })),
  setAudit: (entries) => set({ audit: entries, activity: null }),
  pushFeed: (e) =>
    set((s) => ({
      feed: cap([...s.feed, { ...e, id: ++rowSeq, ts: Date.now() }], 250),
    })),
  pushCard: (c) =>
    set((s) => ({ cards: [...s.cards, { ...c, id: ++rowSeq, ts: Date.now() } as UiCard] })),
  resetCall: () =>
    set((s) => ({
      callState: "idle",
      persona: null,
      voiceAvailable: false,
      voiceMode: null,
      voiceState: "idle",
      micOn: false,
      latencyMs: null,
      auditTraceId: "",
      callStartedAt: null,
      callEndedAt: null,
      transcript: [],
      audit: [],
      cards: [],
      receipts: [],
      confirmation: null,
      activity: null,
      feed: s.feed,
      evals: s.evals,
    })),
  acknowledgeEnd: () =>
    set((s) => ({
      callState: "idle",
      persona: null,
      transcript: [],
      audit: [],
      cards: [],
      receipts: [],
      confirmation: null,
      activity: null,
      latencyMs: null,
      auditTraceId: "",
      callStartedAt: null,
      callEndedAt: null,
      voiceState: "idle",
      micOn: false,
      conn: s.source === "bridge" ? "monitoring" : "disconnected",
    })),
}));
