import { describe, expect, it } from "vitest";
import {
  AuditLogger,
  listAuditTrails,
  readAuditTrail,
} from "../src/orchestrator/auditLogger.js";
import { tmpAuditDir } from "./helpers.js";

const fixedClock = () => new Date("2026-01-10T12:00:00Z");

describe("AuditLogger [FR8, NFR7]", () => {
  it("every entry carries audit_trace_id, seq, ts and turn linkage", () => {
    const dir = tmpAuditDir();
    const logger = new AuditLogger("trace-1", dir, fixedClock);
    logger.log({ turn_id: "turn-1", event_type: "turn_start", persona_id: "P-001" });
    logger.logMetric("turn-1", "P-001", "Liquidez_Imediata_D0", 2_500_000, "USD");
    logger.logDecision("turn-1", "P-001", { verdict: "Allow", evaluated: [] });

    const trail = readAuditTrail(dir, "trace-1");
    expect(trail).toHaveLength(3);
    for (const e of trail) {
      expect(e.audit_trace_id).toBe("trace-1");
      expect(e.ts).toBe("2026-01-10T12:00:00.000Z");
      expect(e.turn_id).toBe("turn-1");
      expect(e.seq).toBeGreaterThan(0);
    }
    // turn → metric → decision linkage visible
    expect(trail[1]!.metric?.name).toBe("Liquidez_Imediata_D0");
    expect(trail[2]!.decision?.verdict).toBe("Allow");
  });

  it("trail is reconstructable per call and listed", () => {
    const dir = tmpAuditDir();
    new AuditLogger("call-A", dir, fixedClock).log({ turn_id: "t1", event_type: "turn_start" });
    new AuditLogger("call-B", dir, fixedClock).log({ turn_id: "t1", event_type: "turn_start" });
    expect(listAuditTrails(dir).sort()).toEqual(["call-A", "call-B"]);
    expect(readAuditTrail(dir, "call-A")).toHaveLength(1);
    expect(readAuditTrail(dir, "call-B")).toHaveLength(1);
  });
});
