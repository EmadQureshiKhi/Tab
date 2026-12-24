import { existsSync } from "node:fs";

import { connectMeService, expressTabPostPaid } from "@trytabai/sdk";

import { createApi, toolOf } from "./api.mjs";
import { otherContracts } from "./chain.mjs";
import { mec } from "./plan.mjs";
import { tools } from "./tools.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const { SERVICE_ID, OPERATOR_MNEMONIC_FILE, ME_NETWORK = "testnet", PORT = "8080" } = process.env;
if (!SERVICE_ID || !OPERATOR_MNEMONIC_FILE) {
  console.error("Set SERVICE_ID and OPERATOR_MNEMONIC_FILE: copy .env.example to .env and fill it in.");
  process.exit(1);
}

const service = await connectMeService({
  serviceId: SERVICE_ID,
  network: ME_NETWORK,
  contracts: otherContracts(process.env),
  key: { mnemonicFile: OPERATOR_MNEMONIC_FILE },
  toolOf: (request) => toolOf(request.url),
  onCharge: ({ agent, tool, amount, txHash }) => console.log(`charged ${mec(amount)} for ${tool} to ${agent}: ${txHash}`),
  onRefused: ({ agent = "somebody", quote, error }) => console.log(`refused ${quote.tool} to ${agent}: ${error.code}: ${error.message}`),
  onMeteringFailed: ({ agent, error }) => console.error(`a call by ${agent} was served and not charged: ${error.code}: ${error.message}`),
});
if (!service.ok) {
  console.error(`${service.error.code}: ${service.error.message}`);
  process.exit(1);
}

const { plugin, prices, drained } = service.value;
for (const name of Object.keys(tools)) {
  if (!prices.has(name)) console.warn(`"${name}" has no price on chain, so every call to it is refused. Add one on your service's page in the Tab app.`);
}

const server = createApi({ billed: expressTabPostPaid(plugin), tools }).listen(Number(PORT), () => console.log(`${SERVICE_ID} takes calls on port ${PORT}`));

// Stop taking calls, wait until the last ones are recorded, then leave.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => drained().then(() => process.exit(0))));
}
