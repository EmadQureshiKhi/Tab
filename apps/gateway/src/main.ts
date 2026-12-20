/**
 * `pnpm --filter @tabai/gateway start`
 *
 * Connects to ME Network, loads the operator key from the `GATEWAY_OPERATOR`
 * env prefix, checks each service's registration, opens the prepay ledger and
 * serves. On SIGTERM or SIGINT it stops taking calls, records what is queued
 * (for up to 30 seconds) and exits.
 */

import { serve } from "@hono/node-server";
import { chainConfig, chainFeeBudget, keySigner, MeChainClient, MeSigningClient } from "@tabai/chain";
import { loadKeyFromEnv } from "@tabai/chain/node";

import { assembleGateway } from "./assemble.js";
import { loadGatewayConfig, OPERATOR_KEY_PREFIX } from "./config.js";
import { openDeliveryJournal } from "./journal.js";
import { openPrepayLedger } from "./ledger.js";
import { stderrLogger as log } from "./log.js";

async function main(): Promise<number> {
  const loaded = loadGatewayConfig();
  if (!loaded.ok) {
    log.error("config_invalid", { code: loaded.error.code, message: loaded.error.message });
    return 2;
  }
  const config = loaded.value;
  if (config.tabBook === undefined || config.tabRegistry === undefined) {
    log.error("config_invalid", { message: "TAB_BOOK_ADDRESS and TAB_REGISTRY_ADDRESS must name the deployed contracts" });
    return 2;
  }

  const key = await loadKeyFromEnv(process.env, OPERATOR_KEY_PREFIX);
  if (!key.ok) {
    log.error("operator_key_unavailable", { message: key.error.message });
    return 2;
  }
  const network = chainConfig(config.network, { rpcUrl: config.rpcUrl, restUrl: config.restUrl });
  if (!network.ok) {
    log.error("config_invalid", { message: network.error.message });
    return 2;
  }
  const chain = await MeChainClient.connect(network.value);
  if (!chain.ok) {
    log.error("chain_unreachable", { message: chain.error.message });
    return 1;
  }
  const signer = keySigner(key.value);
  // Every record_deliveries first checks the operator key's fees today, read back from the chain, against the daily budget.
  const feeBudget =
    config.feeBudgetPerDay === undefined
      ? undefined
      : chainFeeBudget(chain.value, {
          address: signer.address,
          limit: config.feeBudgetPerDay,
          denom: network.value.network.feeDenom,
          onRefuse: (error) => log.error("fee_budget_refused", { code: error.code, message: error.message }),
        });
  const signing = new MeSigningClient(chain.value, signer, feeBudget === undefined ? {} : { feeGuard: feeBudget.guard });
  const ledger = await openPrepayLedger(config.dataDir);
  const journal = await openDeliveryJournal(config.dataDir, {
    onError: (stage, error) => log.error("journal_failed", { stage, name: error instanceof Error ? error.name : "unknown" }),
  });

  const gateway = assembleGateway({
    network: config.network,
    denom: config.denom,
    services: config.services,
    publicUrl: config.publicUrl,
    tabBook: config.tabBook,
    tabRegistry: config.tabRegistry,
    chain: chain.value,
    signing,
    ledger,
    journal,
    flushIntervalMs: config.flushIntervalMs,
    flushMaxItems: config.flushMaxItems,
    log,
    ...(config.upstreamToken === undefined ? {} : { upstreamToken: config.upstreamToken }),
    ...(feeBudget === undefined ? {} : { feeBudget }),
  });

  // Metered calls wait for the budget: today's fees are read before the first call and every minute after,
  // so a restart or a new UTC day is known before any work is served that could not be recorded.
  if (feeBudget !== undefined) {
    const readBudget = async (): Promise<void> => {
      const account = await chain.value.getAccount(signer.address);
      const read = account.ok ? await feeBudget.refresh(account.value?.sequence ?? 0) : account;
      if (!read.ok) log.error("fee_budget_unread", { code: read.error.code, message: read.error.message });
    };
    await readBudget();
    const budgetTimer = setInterval(() => void readBudget(), 60_000);
    budgetTimer.unref();
  }

  const clocked = await gateway.clock.refresh();
  if (!clocked.ok) log.warn("chain_clock_unread", { message: clocked.error.message });
  const clockTimer = setInterval(() => void gateway.clock.refresh(), 30_000);
  clockTimer.unref();

  // Each service must be registered with this key as its operator, or every
  // flush that names it fails; say so at start. Metered calls to such a
  // service answer SERVICE_OPERATOR_MISMATCH until the registration names this key.
  for (const service of config.services) {
    const billing = await gateway.reads.billing(service.serviceId, config.denom, service.tools.map((tool) => tool.tool));
    if (!billing.ok) {
      log.warn("registry_unread", { service: service.serviceId, message: billing.error.message });
    } else if (billing.value.service === null || billing.value.service === undefined) {
      log.warn("service_not_registered", { service: service.serviceId, note: "metered calls answer SERVICE_NOT_REGISTERED until it is" });
    } else if (billing.value.service.operator !== signing.address) {
      log.error("operator_mismatch", { service: service.serviceId, registered: billing.value.service.operator, key: signing.address, note: "metered calls answer SERVICE_OPERATOR_MISMATCH until the registration names this key" });
    } else {
      for (const tool of service.tools) {
        const listed = billing.value.prices.find((price) => price.tool === tool.tool)?.unit_price;
        if (listed !== tool.unitPrice.toString(10)) {
          log.warn("price_differs_from_file", { service: service.serviceId, tool: tool.tool, registry: listed ?? null, file: tool.unitPrice.toString(10) });
        }
      }
    }
  }

  // What an earlier process served and did not record goes out with the first flush.
  await gateway.restore();
  gateway.queue.start();
  const server = serve({ fetch: gateway.app.fetch, port: config.port, hostname: config.host });
  log.info("listening", {
    url: `http://${config.host}:${config.port}`,
    network: config.network.chainId,
    operator: signing.address,
    services: config.services.map((service) => service.serviceId).join(","),
    feeBudgetPerDay: config.feeBudgetPerDay === undefined ? null : config.feeBudgetPerDay.toString(10),
  });

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info("stopping", { queued: gateway.queue.size() });
    server.close();
    gateway.queue.stop();
    const drained = await Promise.race([gateway.queue.drain(), new Promise((resolve) => setTimeout(() => resolve(undefined), 30_000))]);
    if (drained === undefined || (drained as { ok: boolean }).ok === false) log.error("stopped_with_queue", { queued: gateway.queue.size() });
    await journal.close();
    await ledger.close();
    chain.value.disconnect();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  return 0;
}

main().then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (error: unknown) => {
    log.error("crashed", { name: error instanceof Error ? error.name : "unknown" });
    process.exit(1);
  },
);
