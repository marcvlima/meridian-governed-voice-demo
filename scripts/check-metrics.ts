import { loadDotEnv } from "../src/orchestrator/demoServer.js";
import { AwsContextAdapter } from "../src/semantic/awsContextAdapter.js";
loadDotEnv(new URL("../", import.meta.url).pathname);
const a = new AwsContextAdapter({
  agentContextId: process.env.AWS_AGENT_CONTEXT_ID ?? "",
  connectionId: process.env.AWS_CONTEXT_CONNECTION_ID ?? "",
  region: "us-east-1",
  accountId: process.env.AWS_ACCOUNT_ID ?? "",
  ...(process.env.AWS_CONTEXT_GLUE_DB ? { glueDatabase: process.env.AWS_CONTEXT_GLUE_DB } : {}),
});
const cardReg = { institution_id: "inst-aurora-card", institution_role: "card_company" };
for (const [p, m, r] of [
  ["P-002", "Cota_MoneyCantBuy_Disponivel"], ["P-002", "Saldo_Goodwill_Anual"],
  ["P-003", "Cota_MoneyCantBuy_Disponivel"], ["P-003", "Saldo_Goodwill_Anual"],
  ["P-004", "Cota_MoneyCantBuy_Disponivel"], ["P-004", "Saldo_Goodwill_Anual"],
  ["P-001", "Cota_MoneyCantBuy_Disponivel"], ["P-001", "Saldo_Goodwill_Anual"],
  ["P-101", "Liquidez_Imediata_D0", cardReg], ["P-101", "Alcada_FX_Restante_YTD", cardReg],
] as const) {
  const v = await a.getMetric(m as never, p, r as never);
  console.log(`${p} ${m}${r ? " [cardco]" : ""} -> ${v.value}`);
}
