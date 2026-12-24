/**
 * `pnpm --filter @tabai/services start`
 *
 * Serves each service in `services.json` on its own port (44011 to 44013 and
 * 44015) on `DEMO_SERVICES_HOST` (default 127.0.0.1). `DEMO_SERVICE` runs one
 * service only; `GATEWAY_SERVICES_FILE` names another services file (the
 * gateway reads the same one). Every name read here is declared in `.env.example`.
 */

import { serve } from "@hono/node-server";
import { chainConfig } from "@tabai/chain";
import type { Deployment } from "@trytabai/explain";
import { isMeAddress, ME_MAINNET, ME_TESTNET, networkFor } from "@tabai/shared";

import { deploymentsFor } from "./deployments.js";
import { networkReads } from "./reads.js";
import { listedServices, serviceApps } from "./services.js";
import { summaryClientFromEnv } from "./summary.js";

const log = (event: string, fields: Record<string, string | number> = {}): void => {
  process.stderr.write(`${JSON.stringify({ event, ...fields })}\n`);
};

const network = networkFor(process.env.ME_CHAIN_ID?.trim() || ME_TESTNET.chainId);
const config = network === undefined ? undefined : chainConfig(network, { restUrl: process.env.ME_REST_URL, rpcUrl: process.env.ME_RPC_URL });
const mainnet = chainConfig(ME_MAINNET, { restUrl: process.env.SERVICES_MAINNET_REST_URL, rpcUrl: process.env.SERVICES_MAINNET_RPC_URL });
const testnet = chainConfig(ME_TESTNET, { restUrl: process.env.SERVICES_TESTNET_REST_URL, rpcUrl: process.env.SERVICES_TESTNET_RPC_URL });
// The same services file the gateway meters (GATEWAY_SERVICES_FILE), so both agree on ports.
const listed = listedServices(process.env.GATEWAY_SERVICES_FILE?.trim() || undefined);
if (config === undefined || !config.ok || !listed.ok || !mainnet.ok || !testnet.ok) {
  const message =
    config === undefined
      ? "ME_CHAIN_ID is not a ME network"
      : !config.ok
        ? config.error.message
        : !mainnet.ok
          ? mainnet.error.message
          : !testnet.ok
            ? testnet.error.message
            : listed.ok
              ? ""
              : listed.error.message;
  log("config_invalid", { message });
  process.exit(2);
}

// Tab's contracts: both networks' from the deploy records, the home network's TAB_*_ADDRESS laid over them.
const deployment: Record<string, string> = {};
const addresses: Record<string, string | undefined> = {
  "tab-book": process.env.TAB_BOOK_ADDRESS,
  "tab-registry": process.env.TAB_REGISTRY_ADDRESS,
  "tab-bond": process.env.TAB_BOND_ADDRESS,
  "tab-rounds": process.env.TAB_ROUNDS_ADDRESS,
  "tab-vault": process.env.TAB_VAULT_ADDRESS,
};
for (const [kind, value] of Object.entries(addresses)) {
  const address = value?.trim();
  if (address !== undefined && address !== "") {
    if (!isMeAddress(address)) {
      log("config_invalid", { message: `the ${kind} address is not an me1 address` });
      process.exit(2);
    }
    deployment[kind] = address;
  }
}

const deployments = deploymentsFor(config.value.network, deployment as Deployment);
const only = process.env.DEMO_SERVICE?.trim();
const token = process.env.DEMO_SERVICES_TOKEN?.trim() || undefined;
const host = process.env.DEMO_SERVICES_HOST?.trim() || "127.0.0.1";
const summary = summaryClientFromEnv(process.env.ANTHROPIC_API_KEY);
const apps = serviceApps(
  {
    networks: networkReads(config.value, { mainnet: mainnet.value, testnet: testnet.value }),
    deployments,
    summary,
  },
  listed.value.filter((service) => only === undefined || only === "" || service.serviceId === only),
  token,
);
if (apps.length === 0) {
  log("nothing_to_serve", { only: only ?? "" });
  process.exit(2);
}
for (const service of apps) {
  serve({ fetch: service.app.fetch, port: service.port, hostname: host });
  log("listening", {
    service: service.serviceId,
    url: `http://${host}:${service.port}`,
    gated: token === undefined ? "no" : "yes",
    network: config.value.network.chainId,
    tab_contracts: Object.entries(deployments)
      .map(([chainId, known]) => `${chainId}:${Object.keys(known).length}`)
      .join(","),
    ai_summary: summary === undefined ? "off" : "on",
  });
}
