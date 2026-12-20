import {
  VOICE_BY_LOCALE,
  type PersonaContext,
  type VoiceLiveConfig,
  type VoiceLiveEventHandler,
  type VoiceRole,
} from "./voiceLiveClient.js";

/**
 * PersonaVoiceAgent — the persona's own realtime session in roteiro voice
 * mode (the second agent on the line). [FR6.2, WF3]
 *
 * Thin by design: it owns ONLY the session lifecycle and the voice choice —
 * the native speaker of the ficha-declared locale wins (VOICE_BY_LOCALE),
 * the env persona-voice override is merely the fallback for locales with no
 * native voice mapped. It is not a second brain: it speaks the scripted
 * RoteiroLine verbatim; everything else (audio piping into the concierge
 * session, settle handling, governed path) stays with the caller. [BR5.2]
 */

/** Minimal session surface this agent needs — VoiceLiveClient satisfies it. */
export interface PersonaVoiceSession {
  connect(personaContext: PersonaContext, role?: VoiceRole): Promise<void>;
  /** Persona-agent sessions speak one scripted line verbatim (audio out). */
  speakVerbatim?(text: string): void;
  close(): void;
}

export type PersonaVoiceFactory = (
  cfg: VoiceLiveConfig,
  handlers: VoiceLiveEventHandler,
) => PersonaVoiceSession;

/**
 * Resolve the persona session's voice config: ficha locale → native persona
 * speaker; env `personaVoice`/`voice` only when the locale is unmapped. [BR5.2]
 */
export function personaVoiceConfig(
  cfg: VoiceLiveConfig,
  persona?: PersonaContext,
): VoiceLiveConfig {
  const native = persona?.language
    ? VOICE_BY_LOCALE[persona.language]?.persona
    : undefined;
  const resolved = native ?? cfg.personaVoice ?? cfg.voice;
  return {
    ...cfg,
    ...(resolved ? { personaVoice: resolved } : {}),
  };
}

export class PersonaVoiceAgent {
  private session: PersonaVoiceSession | null = null;

  constructor(
    private readonly config: VoiceLiveConfig,
    private readonly factory: PersonaVoiceFactory,
    private readonly handlers: VoiceLiveEventHandler,
  ) {}

  /**
   * Open the persona realtime session — role "persona" carries no tools, no
   * VAD, no input transcription; the ficha locale picks her native voice.
   * A failed attempt discards its socket so a retry never reuses a dead one.
   */
  async connect(persona: PersonaContext): Promise<void> {
    const cfg = personaVoiceConfig(this.config, persona);
    const s = this.factory(cfg, this.handlers);
    try {
      await s.connect(persona, "persona");
    } catch (err) {
      s.close(); // discard the timed-out/failed socket before any new attempt
      throw err;
    }
    this.session = s;
  }

  /** Whether this session can vocalize lines (speakVerbatim supported). */
  get canSpeak(): boolean {
    return !!this.session?.speakVerbatim;
  }

  /** Speak one scripted persona line verbatim on her own session. */
  speak(line: string): void {
    this.session?.speakVerbatim?.(line);
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }
}
