import type { ToolCall } from "./orchestrator.js";

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9,
  oct: 10, nov: 11, dec: 12,
};

/**
 * Extract trip-detail slots from free text — fills needs_info gaps (mainly
 * travelInsurance) in text mode. Returns only the fields actually found in
 * the utterance; the caller merges them into the pending op's args.
 */
export function extractTripSlots(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lower = text.toLowerCase();
  // destination — "to Japan", "para Lisboa", "in Switzerland"
  const dest = text.match(
    /\b(?:to|To|for|For|in|In|para|Para|em|Em)\s+([A-Z][A-Za-zÀ-ú' -]{1,30}?)(?=,|\.| on | departing| returning| next| this| for \d|$)/,
  );
  if (dest) out["destination"] = dest[1]!.trim();
  // origin — "From São Paulo", "saindo de Lisboa", "Departing Geneva" —
  // connectors may lead the sentence, so both cases are tried.
  const orig = text.match(
    /\b(?:from|From|leaving|Leaving|departing|Departing|saindo de|Saindo de|de)\s+([A-Z][A-Za-zÀ-ú' -]{1,30}?)(?=,|\.| to | on | departing| returning| next| this| for \d|$)/,
  );
  if (orig) out["origin"] = orig[1]!.trim();
  // ISO dates
  const dates = [...lower.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)].map((m) => m[1]!);
  // month-name dates — "March 1st", "1 March", "March 10th 2026"
  const yearM = lower.match(/\b(20\d{2})\b/);
  const year = yearM ? Number(yearM[1]) : undefined;
  for (const m of text.matchAll(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi,
  )) {
    const month = MONTHS[m[1]!.toLowerCase().replace(/\./g, "")]!;
    const day = Number(m[2]);
    let y = year ?? new Date().getFullYear();
    if (!year && Date.UTC(y, month - 1, day) < Date.now() - 86400000) y += 1;
    dates.push(`${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  if (dates[0]) out["coverage_start_date"] = dates[0];
  if (dates[1]) out["coverage_end_date"] = dates[1];
  // Flight slots reuse the same date extraction — first date departs, second returns.
  if (dates[0]) out["departure_date"] = dates[0];
  if (dates[1]) out["return_date"] = dates[1];
  // duration — "9 days", "two weeks" handled only numerically
  const dur = lower.match(/\b(\d{1,3})\s*(days?|nights?|weeks?|dias?|noites?|semanas?)\b/);
  if (dur && !out["coverage_end_date"]) {
    const n = Number(dur[1]);
    out["duration_days"] = /week|semana/.test(dur[2]!) ? n * 7 : n;
  }
  const trav = lower.match(/\b(\d+)\s*(?:travelers?|travellers?|people|passageiros|pessoas)\b/);
  if (trav) out["travelers"] = Number(trav[1]);
  // Companions — stated travel party; "alone/solo" is itself a complete answer.
  const comp = lower.match(
    /\b(?:with|com)\s+(?:my\s+)?(wife|husband|family|família|girlfriend|boyfriend|partner|namorad[oa]|esposa|marido|assistant|assessor|staff|filhos?|kids?|children)\b/,
  );
  // A stated relationship is not an identity — "my girlfriend" names a role,
  // not a person. Emit it as a nameless companion so the companion gate
  // holds the call for the actual name (confirmable against the registry).
  if (comp) out["companions"] = [{ relationship: comp[1] }];
  if (/\b(alone|solo|by myself|sozinh[oa])\b/.test(lower)) out["companions"] = [];
  // Stated companions without an explicit headcount imply the party size —
  // "with my wife" books for two, not one.
  if (!out["travelers"] && Array.isArray(out["companions"]))
    out["travelers"] = (out["companions"] as unknown[]).length + 1;
  return out;
}

/**
 * Deterministic utterance → tool calls (simulated brain for the demo panel and
 * the eval runner). The real brain path is VoiceLiveClient — this mapper only
 * stands in for it where a scripted utterance must become governed tool calls.
 */
export function mapUtteranceToToolCalls(
  text: string,
  personaId: string,
): ToolCall[] {
  const t = text.toLowerCase();
  const calls: ToolCall[] = [];
  // [R-02] longest suffix first + word-boundary anchor: "5 million" must not
  // be truncated to "5 mil" — alternation order alone is not enough without \b.
  const amountMatch = t.match(/(\d[\d.,]*)\s*(million|thousand|mil|k|m)?\b/);
  const parseAmount = (): number => {
    if (!amountMatch) return 50000;
    const n = Number(amountMatch[1]!.replace(/[.,]/g, ""));
    const suffix = amountMatch[2];
    if (suffix === "million" || suffix === "m") return n * 1_000_000;
    if (suffix === "k" || suffix === "mil" || suffix === "thousand") return n * 1000;
    return n;
  };
  const wants = (re: RegExp) => re.test(t);
  // Cancellation supersedes every other matcher — "cancel my flight" is a
  // governed cancelBooking, not a new reservation. Without a booking
  // reference the call lands on needs_info, which is the intended gate.
  if (wants(/cancel|cancelar|anular|void\b|desmarca/)) {
    const ref = text.match(
      /\b(?:booking|reserva|reservation|ref(?:erence)?)\s*[:#]?\s*([A-Z0-9-]{4,})/i,
    );
    calls.push({
      tool: "cancelBooking",
      persona_id: personaId,
      args: ref ? { booking_ref: ref[1] } : {},
      detected_intent: "booking cancellation",
    });
    return calls;
  }
  // Flight before the generic travel matcher — "book a flight" is a governed
  // flightBooking (slot-complete), not a card-limit travel notice. [FR6]
  if (wants(/flight|fly\b|flying|voo|voos|passagem|airline/)) {
    calls.push({
      tool: "flightBooking",
      persona_id: personaId,
      args: extractTripSlots(text),
      detected_intent: "commercial flight reservation",
    });
  }
  if (wants(/travel|trip|geneva|milan|dubai|itinerar/)) {
    calls.push({
      tool: "travelNotice",
      persona_id: personaId,
      args: { cities: ["Geneva", "Milan", "Dubai"] },
      detected_intent: "travel notice for upcoming itinerary",
    });
  }
  if (wants(/lounge/)) {
    calls.push({
      tool: "loungeBooking",
      persona_id: personaId,
      args: { partner: "SkyLounge Geneva" },
      detected_intent: "VIP lounge booking",
    });
  }
  if (wants(/transfer|car to|driver/)) {
    calls.push({
      tool: "transferBooking",
      persona_id: personaId,
      args: { partner: "AlpineDrive", details: "GVA airport → residence" },
      detected_intent: "ground transfer booking",
    });
  }
  if (wants(/fx|exchange|euro|eur|dollar|currency/)) {
    calls.push({
      tool: "fxQuoteExecute",
      persona_id: personaId,
      args: { amount_usd: parseAmount(), currency_pair: "USD/EUR" },
      detected_intent: "FX quote and execution",
    });
  }
  if (wants(/seguro|insur|insurance/)) {
    calls.push({
      tool: "travelInsurance",
      persona_id: personaId,
      args: { coverage_tier: "standard", details: "itinerary window" },
      detected_intent: "travel insurance issuance",
    });
  }
  if (wants(/experience|exclusive|money.?can.?t.?buy|gallery|viewing/)) {
    calls.push({
      tool: "exclusiveReservation",
      persona_id: personaId,
      args: {
        partner: "Galleria Meridian Private",
        details: "private after-hours gallery viewing",
        amount_usd: 60000,
      },
      detected_intent: "exclusive money-can't-buy experience",
    });
  }
  return calls;
}
