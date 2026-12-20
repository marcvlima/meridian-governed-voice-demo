/**
 * Filler-phrase shim for the cross-cloud hop (Azure → AWS). [FR2.2]
 * Sober, concierge-grade phrases — emitted while the governed verify runs so
 * the client never sits in silence during the hop.
 */

import { FILLERS, type ConciergeLanguage } from "./conciergeStrings.js";

export const FILLER_PHRASES = FILLERS.en;

export interface FillerController {
  /** A phrase to speak immediately at the start of a governed hop. */
  onHopStart(): string;
  /** True while a governed hop is in flight. */
  inFlight(): boolean;
}

export function createFillerController(): FillerController & {
  begin(lang?: ConciergeLanguage): string;
  end(): void;
} {
  let idx = 0;
  let active = false;
  return {
    begin(lang: ConciergeLanguage = "en") {
      active = true;
      const phrases = FILLERS[lang];
      const phrase = phrases[idx % phrases.length]!;
      idx += 1;
      return phrase;
    },
    end() {
      active = false;
    },
    onHopStart() {
      return this.begin();
    },
    inFlight() {
      return active;
    },
  };
}
