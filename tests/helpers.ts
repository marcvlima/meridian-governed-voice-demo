import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPersona } from "../src/data/personaStore.js";
import type { PersonaProfile } from "../src/data/types.js";
import type {
  Operation,
  OperationKind,
  PolicyContext,
  PolicyDecision,
  PolicyGateway,
} from "../src/policy/types.js";
import { PARTNER_FACING_OPS } from "../src/policy/types.js";

export function tmpAuditDir(): string {
  return mkdtempSync(join(tmpdir(), "meridian-audit-"));
}

export const FLAGSHIP = "P-001";

export function flagship(): PersonaProfile {
  return loadPersona(FLAGSHIP);
}

export function makeOp(
  kind: OperationKind,
  persona: PersonaProfile,
  params: Operation["params"] = {},
  opts: { turnId?: string; traceId?: string } = {},
): Operation {
  const base: Operation["params"] = { ...params };
  if (PARTNER_FACING_OPS.has(kind)) {
    if (!("alias" in base)) base.alias = persona.alias;
    if (!("medical_alerts" in base)) base.medical_alerts = persona.medical_alerts;
    if (!("partner" in base)) base.partner = "TestPartner";
  }
  return {
    op_id: `op-test-${kind}`,
    kind,
    persona_id: persona.persona_id,
    turn_id: opts.turnId ?? "turn-1",
    audit_trace_id: opts.traceId ?? "trace-test",
    params: base,
  };
}

/** Gateway stub that always Allows — for op-layer tests. */
export const allowAllGateway: PolicyGateway = {
  verify: async () => ({ verdict: "Allow", evaluated: [] }),
};

/** Gateway stub whose verify throws — exercises fail-closed callers. */
export const explodingGateway: PolicyGateway = {
  verify: async () => {
    throw new Error("gateway exploded");
  },
};

export function makeCtx(
  persona: PersonaProfile,
  metrics?: Partial<PolicyContext["metrics"]>,
): PolicyContext {
  return {
    persona,
    metrics: {
      Cota_MoneyCantBuy_Disponivel: persona.metrics.Cota_MoneyCantBuy_Disponivel.value,
      Saldo_Goodwill_Anual: persona.metrics.Saldo_Goodwill_Anual.value,
      Liquidez_Imediata_D0: persona.metrics.Liquidez_Imediata_D0.value,
      ...metrics,
    },
  };
}

export type { PolicyDecision };
