import { AwsContextAdapter } from "./awsContextAdapter.js";
import { LocalSemanticLayer } from "./localSemanticLayer.js";
import type { SemanticLayer } from "./semanticLayer.js";

/**
 * Config-driven semantic-layer selection — the Local↔AWS Context swap needs
 * no call-site changes, mirroring selectPolicyGateway. [FR1.1, FR4]
 *
 * Env: SEMANTIC_LAYER_IMPL = "aws-context" | "local" — defaults to
 * aws-context whenever AWS_AGENT_CONTEXT_ID is set (the real managed
 * service), local otherwise.
 */
export function selectSemanticLayer(
  impl: string =
    process.env.SEMANTIC_LAYER_IMPL ??
    (process.env.AWS_AGENT_CONTEXT_ID ? "aws-context" : "local"),
): SemanticLayer {
  if (impl === "aws-context") {
    return new AwsContextAdapter({
      agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
      connectionId: process.env.AWS_CONTEXT_CONNECTION_ID ?? "",
      region: process.env.AWS_REGION || process.env.AWS_CONTEXT_REGION || "us-east-1",
      accountId: process.env.AWS_ACCOUNT_ID ?? "",
      ...(process.env.AWS_CONTEXT_GLUE_DB
        ? { glueDatabase: process.env.AWS_CONTEXT_GLUE_DB }
        : {}),
    });
  }
  return new LocalSemanticLayer();
}
