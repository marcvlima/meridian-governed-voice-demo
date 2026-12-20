import { SLOT_LABELS } from "../policy/types.js";

/**
 * Concierge spoken strings — everything the pipeline hands the brain to say
 * verbatim is keyed by the persona's preferred language. Brain-facing
 * guidance (tool-result instructions) stays English; client-facing
 * acknowledgements, fillers and offers follow `preferences.language`.
 */

export type ConciergeLanguage = "pt-BR" | "en";

export function conciergeLanguage(language?: string): ConciergeLanguage {
  return language?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";
}

export const FILLERS: Record<ConciergeLanguage, readonly string[]> = {
  en: [
    "One moment while I confirm that for you.",
    "Allow me just a second.",
    "I'm checking the details now.",
    "Certainly — verifying that as we speak.",
  ],
  "pt-BR": [
    "Um momento enquanto confirmo para você.",
    "Só um segundo, por favor.",
    "Estou verificando os detalhes agora.",
    "Certamente — confirmando enquanto conversamos.",
  ],
};

const SLOT_LABELS_PT: Record<string, string> = {
  destination: "o destino",
  coverage_start_date: "a data de início da viagem",
  coverage_end_date: "a data de retorno (ou quanto tempo ficará fora)",
  duration_days: "quantos dias ficará fora",
  travelers: "quem viaja com você — família, um acompanhante, ou sozinho",
  companions: "quem viaja com você — família, um acompanhante, ou sozinho",
  origin: "a cidade de partida",
  departure_date: "a data de partida",
  companion_names: "o nome de quem viaja com você",
  booking_ref: "a referência da reserva que deseja cancelar",
  ledger_op_id: "a referência da reserva que deseja cancelar",
  receipt_id: "a referência da reserva que deseja cancelar",
};

function slotLabel(slot: string, lang: ConciergeLanguage): string {
  if (lang === "pt-BR") return SLOT_LABELS_PT[slot] ?? SLOT_LABELS[slot] ?? slot;
  return SLOT_LABELS[slot] ?? slot;
}

export function needsInfoAck(missing: string[], lang: ConciergeLanguage): string {
  const labels = missing.map((m) => slotLabel(m, lang)).join(", ");
  return lang === "pt-BR"
    ? `Para providenciar isso, vou precisar de ${labels} — pode me passar esses detalhes?`
    : `To arrange that I'll need ${labels} — could you share those details?`;
}

/** Companion-gate acknowledgement — asks for the travelers' names and, when
 * the persona has registered companions, names the candidates so the client
 * can confirm ("is that Isabela?"). Deterministic: the registered names come
 * from the persona record, never from model output. */
export function companionNamesAck(
  registered: string[],
  lang: ConciergeLanguage,
): string {
  const base = needsInfoAck(["companion_names"], lang);
  if (!registered.length) return base;
  return lang === "pt-BR"
    ? `${base} Seria ${registered.join(" ou ")}?`
    : `${base} Is that ${registered.join(" or ")}?`;
}

/** Denial category — drives WHICH handoff story the client hears. */
export type DenialCategory = "health" | "financial" | "structural";

export function denialCategory(policyId?: string): DenialCategory {
  if (policyId?.startsWith("RULE-MED")) return "health";
  if (
    policyId?.startsWith("RULE-FIN") ||
    policyId?.startsWith("RULE-LIQ") ||
    policyId?.startsWith("RULE-MCB")
  ) {
    return "financial";
  }
  return "structural";
}

/**
 * Denial acknowledgement — health denials present the client a CHOICE (drop
 * the benefit or insist → banker); financial/benefit denials go straight to
 * the transbordo story.
 */
export function denialAck(category: DenialCategory, lang: ConciergeLanguage): string {
  if (category === "health") {
    return lang === "pt-BR"
      ? "Receio não poder fazer essa reserva enquanto houver uma condição de saúde registrada — posso simplesmente deixar de lado, ou, se quiser insistir, trago seu Private Banker para a linha."
      : "I'm afraid I can't arrange that while a health condition is on file — I can simply leave it aside, or if you'd like to pursue it I'll bring your Private Banker in.";
  }
  return lang === "pt-BR"
    ? "Não consigo concluir esse pedido nas suas condições atuais — vou conectar você com seu Private Banker."
    : "I'm unable to complete that request under your current arrangements — I'm connecting you with your Private Banker.";
}

export function transbordoAck(displayName: string, lang: ConciergeLanguage): string {
  return lang === "pt-BR"
    ? `Claro, ${displayName}. Estou conectando esse pedido ao seu Private Banker, que vai confirmar pessoalmente em instantes.`
    : `Of course, ${displayName}. I'm connecting this request with your Private Banker, who will confirm it personally and shortly.`;
}

export function proactiveOffer(
  quota: number,
  affinity: string,
  lang: ConciergeLanguage,
): string {
  return lang === "pt-BR"
    ? `Enquanto providencio isso — você tem ${quota} experiência${quota > 1 ? "s" : ""} privada${quota > 1 ? "s" : ""} disponíve${quota > 1 ? "is" : "l"} este ano. Dado seu interesse em ${affinity}, posso reservar uma para o seu roteiro?`
    : `While I arrange that — you have ${quota} private experience${quota > 1 ? "s" : ""} available this year. Given your interest in ${affinity}, may I reserve one for your itinerary?`;
}
