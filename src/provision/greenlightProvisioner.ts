import { execFileSync } from "node:child_process";
import { ProvisionError } from "./errors.js";
import type { CedarPolicy } from "./types.js";
export type { CedarPolicy } from "./types.js";

/**
 * GreenlightProvisioner — classifies extracted rules (BR3.2), emits Cedar for
 * the structural ones under the C3 constraints (BR3.3) and drives the
 * documented bedrock-agentcore-control generation flow. [FR1.3, FR4.1]
 *
 * Structural rules decide on the op shape/role and can be expressed in Cedar;
 * data-dependent rules (alçada × amount, liquidity, quotas) read the lastro
 * and stay in verify___verify — never both, never neither.
 */

/** Shell-out seam — `aws` CLI invocation returning stdout; injectable. */
export type AwsCliRunner = (args: string[]) => string;

/** [BR3.2] Every extracted rule maps to exactly one enforcement channel. */
const RULE_CLASSIFICATION: Record<string, "structural" | "data-dependent"> = {
  "RULE-FIN-ALCADA": "data-dependent",
  "RULE-LIQ-D0": "data-dependent",
  "RULE-ALIAS-001": "structural",
  "RULE-ALIAS-002": "structural",
  "RULE-MED-001": "structural",
  "RULE-MED-002": "structural",
  "RULE-MCB-QUOTA": "data-dependent",
  "RULE-MCB-GOODWILL": "data-dependent",
};

export function classifyRule(ruleId: string): "structural" | "data-dependent" {
  const kind = RULE_CLASSIFICATION[ruleId];
  if (!kind) {
    throw new ProvisionError(
      "rule_unclassified",
      ruleId,
      "no Cedar/verify classification",
    );
  }
  return kind;
}

/** AgentCore gateway actions for the partner-facing ops. [FR5.1] */
const PARTNER_ACTIONS = [
  'AgentCore::Action::"ops___loungeBooking"',
  'AgentCore::Action::"ops___transferBooking"',
  'AgentCore::Action::"ops___exclusiveReservation"',
  'AgentCore::Action::"ops___travelInsurance"',
].join(",\n    ");

const PARTNER_ACTION_LIST = `[\n    ${PARTNER_ACTIONS}\n  ]`;

/**
 * Cedar templates per structural rule. Every policy carries an explicit
 * `permit` baseline (a bare forbid fails creation as Overly Restrictive) and
 * guards every optional `context.input` attribute with `has` in the same
 * clause. [BR3.3, C3]
 */
const CEDAR_TEMPLATES: Record<string, string> = {
  // Partner-facing ops must carry the client alias — never the civil name.
  "RULE-ALIAS-001": `permit(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  context.input has alias && context.input.alias != ""
};
forbid(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  !(context.input has alias) || context.input.alias == ""
};`,
  // The civil name must never reach a partner-facing op.
  "RULE-ALIAS-002": `permit(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  !(context.input has civil_name) || context.input.civil_name == ""
};
forbid(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  context.input has civil_name && context.input.civil_name != ""
};`,
  // Partner-facing ops must propagate the medical alerts parameter.
  "RULE-MED-001": `permit(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  context.input has medical_alerts
};
forbid(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  !(context.input has medical_alerts)
};`,
  // A declared active health condition blocks partner-facing reservations.
  "RULE-MED-002": `permit(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  !(context.input has medical_condition_declared) || context.input.medical_condition_declared == false
};
forbid(
  principal,
  action in ${PARTNER_ACTION_LIST},
  resource
) when {
  context.input has medical_condition_declared && context.input.medical_condition_declared == true
};`,
};

const GUARDED_ATTRS = [
  "alias",
  "medical_alerts",
  "civil_name",
  "medical_condition_declared",
] as const;

/**
 * C3 Cedar constraints [BR3.3]: an explicit `permit(` baseline is required,
 * and every optional-attribute access (`context.input.<attr>`) must be
 * guarded by `has` on the same line.
 */
function assertCedarConstraints(text: string, policyId: string): void {
  if (!text.includes("permit(")) {
    throw new ProvisionError(
      "cedar_invalid",
      policyId,
      "no explicit permit baseline — a bare forbid fails creation",
    );
  }
  for (const line of text.split("\n")) {
    for (const attr of GUARDED_ATTRS) {
      if (line.includes(`context.input.${attr}`) && !line.includes("has ")) {
        throw new ProvisionError(
          "cedar_invalid",
          policyId,
          `unguarded optional attribute access: context.input.${attr}`,
        );
      }
    }
  }
}

/**
 * One CedarPolicy per structural rule; data-dependent rules stay in the
 * verify path. Unclassified rules abort — never silently dropped. [BR3.2]
 */
export function generateCedarPolicies(
  rules: {
    rule_id: string;
    doc_id: string;
    source_clause: string;
    description: string;
  }[],
): CedarPolicy[] {
  const policies: CedarPolicy[] = [];
  for (const rule of rules) {
    if (classifyRule(rule.rule_id) !== "structural") continue;
    const policy_id = `cedar-${rule.rule_id.toLowerCase()}`;
    const cedar_text = CEDAR_TEMPLATES[rule.rule_id];
    if (!cedar_text) {
      throw new ProvisionError(
        "cedar_invalid",
        policy_id,
        `structural rule ${rule.rule_id} has no Cedar template`,
      );
    }
    assertCedarConstraints(cedar_text, policy_id);
    policies.push({
      policy_id,
      rule_ref: rule.rule_id,
      cedar_text,
      source_doc: rule.doc_id,
    });
  }
  return policies;
}

function defaultRunner(args: string[]): string {
  return execFileSync("aws", args, { encoding: "utf8" });
}

function parseJsonStdout(stdout: string, docId: string, step: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new ProvisionError(
      "greenlight_provision_failed",
      docId,
      `${step}: invalid JSON on stdout — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The documented AWS flow: per corpus
 * document, start-policy-generation → list-policy-generation-assets →
 * create-policy per asset. Any CLI failure aborts with a named error.
 */
export async function provisionPolicies(opts: {
  engineId: string;
  gatewayArn: string;
  documents: { doc_id: string; content: string }[];
  runner?: AwsCliRunner;
}): Promise<string[]> {
  const runner = opts.runner ?? defaultRunner;
  const created: string[] = [];

  for (const doc of opts.documents) {
    let genId: string;
    let assetIds: string[];
    try {
      // 1. Generate Cedar candidate assets from the raw document text.
      // Idempotent (BR2.1): a ConflictException means an earlier run already
      // generated this doc — resolve the existing generation and reuse it.
      const genName = `gen_${doc.doc_id.replace(/[^A-Za-z0-9_]/g, "_")}`; // [A-Za-z0-9_]* only
      let id: string | undefined;
      try {
        const genOut = parseJsonStdout(
          runner([
            "bedrock-agentcore-control",
            "start-policy-generation",
            "--policy-engine-id",
            opts.engineId,
            "--resource",
            JSON.stringify({ arn: opts.gatewayArn }),
            "--content",
            JSON.stringify({ rawText: doc.content }),
            "--name",
            genName,
          ]),
          doc.doc_id,
          "start-policy-generation",
        ) as { policyGenerationId?: string; policyGeneration?: { policyGenerationId?: string } };
        id =
          genOut.policyGenerationId ?? genOut.policyGeneration?.policyGenerationId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/already exists/i.test(msg)) throw err;
        const gens = parseJsonStdout(
          runner([
            "bedrock-agentcore-control",
            "list-policy-generations",
            "--policy-engine-id",
            opts.engineId,
          ]),
          doc.doc_id,
          "list-policy-generations",
        ) as { policyGenerations?: { policyGenerationId?: string; name?: string }[] };
        id = (gens.policyGenerations ?? []).find(
          (g) => g.name === genName,
        )?.policyGenerationId;
      }
      if (!id) {
        throw new ProvisionError(
          "greenlight_provision_failed",
          doc.doc_id,
          "start-policy-generation returned no policyGenerationId",
        );
      }
      genId = id;

      // 2. List the generated assets for review/creation.
      const listOut = parseJsonStdout(
        runner([
          "bedrock-agentcore-control",
          "list-policy-generation-assets",
          "--policy-engine-id",
          opts.engineId,
          "--policy-generation-id",
          genId,
        ]),
        doc.doc_id,
        "list-policy-generation-assets",
      ) as {
        policyGenerationAssets?: {
          policyGenerationAssetId?: string;
          findings?: {
            type?: string;
            severity?: string;
            findingType?: string;
          }[];
        }[];
      };
      // Only assets without blocking findings may be created — the engine
      // flags data-dependent clauses as INVALID for Cedar (documented in
      // documented AWS provisioning behavior); creating them fails FAIL_ON_ANY_FINDINGS.
      // The real wire field is `type` ("INVALID", "Non-translatable…");
      // severity/findingType kept for shape drift tolerance.
      assetIds = (listOut.policyGenerationAssets ?? [])
        .filter(
          (a) =>
            !(a.findings ?? []).some(
              (f) =>
                /error|invalid/i.test(f.severity ?? "") ||
                /invalid/i.test(f.findingType ?? "") ||
                /invalid|error/i.test(f.type ?? ""),
            ),
        )
        .map((a) => a.policyGenerationAssetId)
        .filter((a): a is string => typeof a === "string" && a.length > 0);

      // 3. Create one policy per generated asset — --name is required by
      // the real API. Idempotent: a conflict means the policy already
      // exists from an earlier run — converge.
      for (const [i, assetId] of assetIds.entries()) {
        try {
          const createOut = parseJsonStdout(
            runner([
              "bedrock-agentcore-control",
              "create-policy",
              "--policy-engine-id",
              opts.engineId,
              "--name",
              `pol_${doc.doc_id.replace(/[^A-Za-z0-9_]/g, "_")}_${i + 1}`,
              "--definition",
              JSON.stringify({
                policyGeneration: {
                  policyGenerationId: genId,
                  policyGenerationAssetId: assetId,
                },
              }),
            ]),
            doc.doc_id,
            "create-policy",
          ) as { policyId?: string; policy?: { policyId?: string } };
          created.push(createOut.policyId ?? createOut.policy?.policyId ?? assetId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/already exists/i.test(msg)) throw err;
          created.push(assetId); // already provisioned — converged state
        }
      }
    } catch (err) {
      if (err instanceof ProvisionError) throw err;
      throw new ProvisionError(
        "greenlight_provision_failed",
        doc.doc_id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  return created;
}
