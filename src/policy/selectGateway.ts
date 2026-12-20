import { GreenlightGatewayAdapter } from "./greenlightGatewayAdapter.js";
import { LocalPolicyEngine } from "./localPolicyEngine.js";
import type { PolicyGateway } from "./types.js";

/**
 * Config-driven gateway selection — the Local↔Greenlight swap needs no
 * call-site changes. [FR1.1]
 *
 * Env: POLICY_GATEWAY_IMPL = "greenlight" | "local" (default "local" until the
 * FR1 spike confirms Greenlight/AgentCore reachability in the account).
 */
export function selectPolicyGateway(
  impl: string = process.env.POLICY_GATEWAY_IMPL ?? "local",
): PolicyGateway {
  if (impl === "greenlight") {
    return new GreenlightGatewayAdapter({
      endpoint: process.env.AWS_GREENLIGHT_ENDPOINT ?? "",
      region: process.env.AWS_REGION ?? process.env.AWS_GREENLIGHT_REGION ?? "",
      ...(process.env.AWS_GREENLIGHT_TOKEN
        ? { accessToken: process.env.AWS_GREENLIGHT_TOKEN }
        : {}),
    });
  }
  return new LocalPolicyEngine();
}
