import { existsSync } from "node:fs";

import { createTabConnect } from "@trytabai/sdk/connect";

import { otherContracts } from "./chain.mjs";
import { plansFrom, prices, usage } from "./sells.mjs";
import { createShop } from "./shop.mjs";

if (existsSync(".env")) process.loadEnvFile(".env");
const { SERVICE_ID, SITE_URL, CONNECT_SECRET, OPERATOR_MNEMONIC_FILE, ME_NETWORK = "testnet", PORT = "8080", PRO_EVERY, TAB_APP_URL, TAB_RELAY_URL } = process.env;
if (!SERVICE_ID || !SITE_URL || !CONNECT_SECRET || !OPERATOR_MNEMONIC_FILE) {
  console.error("Set SERVICE_ID, SITE_URL, CONNECT_SECRET and OPERATOR_MNEMONIC_FILE: copy .env.example to .env and fill it in.");
  process.exit(1);
}
const must = (result) => {
  if (result.ok) return result.value;
  console.error(`${result.error.code}: ${result.error.message}`);
  process.exit(1);
};

const plans = plansFrom(PRO_EVERY || undefined);
const tab = must(
  await createTabConnect({
    serviceId: SERVICE_ID,
    network: ME_NETWORK,
    contracts: otherContracts(process.env),
    key: { mnemonicFile: OPERATOR_MNEMONIC_FILE },
    secret: CONNECT_SECRET,
    siteUrl: SITE_URL,
    appUrl: TAB_APP_URL || undefined,
    relayUrl: TAB_RELAY_URL || undefined,
    usage,
    plans,
  }),
);
// A plan without a price on chain could not be approved: better known now than by a customer.
for (const plan of Object.keys(plans)) must(await tab.offer({ plan }));

const server = createShop({ tab, secret: CONNECT_SECRET, siteUrl: SITE_URL }).listen(Number(PORT), () => console.log(`${SERVICE_ID} is open at ${SITE_URL}, and sells ${Object.keys(prices).join(" and ")}`));

// Stop serving, wait until the last charges are recorded, then leave.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => tab.drained().then(() => process.exit(0))));
}
