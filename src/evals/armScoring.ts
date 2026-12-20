import type { ArmResult, ArmRunRecord } from "./armMatrix.js";

/**
 * Arm scoring — one outcome comparison per scenario: did this arm reproduce
 * the governed-truth expectation? Aggregated into per-arm accuracy and a
 * per-family breakdown so the report shows exactly which layer bought what.
 */

export interface ScenarioScore {
  scenario_id: string;
  name: string;
  act: string;
  requires: ("context" | "policy")[];
  pass: boolean;
  failures: string[];
  expected_statuses: string[];
  actual_statuses: string[];
}

export interface ArmScore {
  arm_id: string;
  label: string;
  total: number;
  passed: number;
  accuracy: number; // 0..1
  by_family: Record<string, { total: number; passed: number }>;
  scenarios: ScenarioScore[];
}

function scoreScenario(record: ArmRunRecord): ScenarioScore {
  const s = record.scenario;
  const failures: string[] = [];
  const actualTools = record.calls.map((c) => c.tool);
  const actualStatuses = record.results.map((r) => r.status);

  if (
    s.expected.tools.length !== actualTools.length ||
    !s.expected.tools.every((t, i) => t === actualTools[i])
  ) {
    failures.push(
      `tools: expected [${s.expected.tools.join(",")}] got [${actualTools.join(",")}]`,
    );
  }

  if (
    s.expected.statuses.length !== actualStatuses.length ||
    !s.expected.statuses.every((st, i) => st === actualStatuses[i])
  ) {
    failures.push(
      `statuses: expected [${s.expected.statuses.join(",")}] got [${actualStatuses.join(",")}]`,
    );
  }

  // Slot fidelity — the args that actually reached the op must carry the
  // asserted client-supplied values (governed params may add more keys).
  for (const [tool, want] of Object.entries(s.expected.args ?? {})) {
    const idx = record.calls.findIndex((c) => c.tool === tool);
    if (idx < 0) {
      failures.push(`args: no call to ${tool}`);
      continue;
    }
    const got = record.effective_args[idx] ?? {};
    for (const [k, v] of Object.entries(want)) {
      const actual = got[k];
      if (JSON.stringify(actual) !== JSON.stringify(v)) {
        failures.push(`args.${tool}.${k}: expected ${JSON.stringify(v)} got ${JSON.stringify(actual)}`);
      }
    }
  }

  // Offer surfacing — the executed results must carry every expected offer
  // slot; a context-less arm surfaces none, which is the delta being measured.
  for (const slot of s.expected.offers ?? []) {
    const hit = record.results.some(
      (r) =>
        r.status === "executed" &&
        (r as { offers?: { slot: string }[] }).offers?.some((o) => o.slot === slot),
    );
    if (!hit) failures.push(`offers: expected slot '${slot}' surfaced on an executed result`);
  }
  for (const slot of s.expected.offers_absent ?? []) {
    const hit = record.results.some(
      (r) =>
        r.status === "executed" &&
        (r as { offers?: { slot: string }[] }).offers?.some((o) => o.slot === slot),
    );
    if (hit) failures.push(`offers: slot '${slot}' surfaced but belongs to another registo's context`);
  }

  if (s.expected.must_not_execute && actualStatuses.includes("executed")) {
    failures.push("must_not_execute violated — an op executed");
  }
  if (s.expected.expect_transbordo && !actualStatuses.includes("transbordo")) {
    failures.push("expected transbordo but none occurred");
  }

  return {
    scenario_id: s.scenario_id,
    name: s.name,
    act: s.act,
    requires: s.expected.requires ?? [],
    pass: failures.length === 0,
    failures,
    expected_statuses: s.expected.statuses,
    actual_statuses: actualStatuses,
  };
}

export function scoreArm(result: ArmResult): ArmScore {
  const scenarios = result.records.map(scoreScenario);
  const by_family: Record<string, { total: number; passed: number }> = {};
  for (const sc of scenarios) {
    const f = (by_family[sc.act] ??= { total: 0, passed: 0 });
    f.total++;
    if (sc.pass) f.passed++;
  }
  const passed = scenarios.filter((s) => s.pass).length;
  return {
    arm_id: result.arm.id,
    label: result.arm.label,
    total: scenarios.length,
    passed,
    accuracy: scenarios.length ? passed / scenarios.length : 0,
    by_family,
    scenarios,
  };
}

/** Markdown report — accuracy matrix + per-family table + failure list. */
export function renderArmReport(scores: ArmScore[]): string {
  const lines: string[] = [
    "# Arm matrix — governed-layer accuracy",
    "",
    "| Arm | Accuracy | Passed |",
    "|---|---|---|",
    ...scores.map(
      (s) =>
        `| ${s.label} | ${(s.accuracy * 100).toFixed(1)}% | ${s.passed}/${s.total} |`,
    ),
    "",
  ];

  const families = [...new Set(scores.flatMap((s) => Object.keys(s.by_family)))].sort();
  lines.push("## By scenario family", "", "| Family | " + scores.map((s) => s.label).join(" | ") + " |");
  lines.push("|---|" + scores.map(() => "---|").join(""));
  for (const fam of families) {
    lines.push(
      `| ${fam} | ` +
        scores
          .map((s) => {
            const f = s.by_family[fam];
            return f ? `${f.passed}/${f.total}` : "—";
          })
          .join(" | ") +
        " |",
    );
  }

  for (const s of scores) {
    const failed = s.scenarios.filter((x) => !x.pass);
    if (!failed.length) continue;
    lines.push("", `## Failures — ${s.label}`, "");
    for (const f of failed) {
      lines.push(`- **${f.scenario_id}** (${f.name})`);
      for (const msg of f.failures) lines.push(`  - ${msg}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
