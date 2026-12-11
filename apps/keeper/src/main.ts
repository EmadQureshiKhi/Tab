/**
 * Process entry point.
 *
 *   node dist/main.js           serve: tick every KEEPER_TICK_MS, health on 44030
 *   node dist/main.js --once    one tick, the report on stdout, then exit
 *
 * The key comes from the `KEEPER` prefix of `@tabai/chain/node` and is never
 * printed; only its address is.
 */

import { serve } from "@hono/node-server";
import { chainFeeBudget, keySigner, loadKeyFromEnv, MeChainClient, MeSigningClient, type DailyFeeBudget } from "@tabai/chain/node";

import { MeKeeperChain, SigningPort } from "./chain.js";
import { newClaimMemory } from "./claims.js";
import { ConfigError, loadConfig, processEnv } from "./config.js";
import { HttpKeeperFeed } from "./feed.js";
import { HaltTracker } from "./halts.js";
import { Sender } from "./sender.js";
import { createKeeperApp, Keeper } from "./service.js";

async function main(argv: readonly string[]): Promise<number> {
  const env = processEnv();
  let config;
  try {
    config = loadConfig(env);
  } catch (error) {
    console.error(`keeper: ${error instanceof ConfigError ? error.message : String(error)}`);
    return 2;
  }
  const client = await MeChainClient.connect(config.chain);
  if (!client.ok) {
    console.error(`keeper: ${client.error.message}`);
    return 1;
  }
  let sender: Sender | null = null;
  let budget: DailyFeeBudget | undefined;
  if (config.hasKey) {
    const key = await loadKeyFromEnv(env, "KEEPER");
    if (!key.ok) {
      console.error(`keeper: ${key.error.message}`);
      client.value.disconnect();
      return 2;
    }
    const signer = keySigner(key.value);
    // Every signature first checks the key's fees today, read back from the chain, against the daily budget.
    budget =
      config.feeBudgetPerDay === undefined
        ? undefined
        : chainFeeBudget(client.value, {
            address: signer.address,
            limit: config.feeBudgetPerDay,
            denom: config.chain.network.feeDenom,
            onRefuse: (error) => console.error(JSON.stringify({ event: "fee_budget_refused", code: error.code, message: error.message })),
          });
    const signing = new MeSigningClient(client.value, signer, budget === undefined ? {} : { feeGuard: budget.guard });
    sender = new Sender(new SigningPort(signing), { holdSeconds: config.pendingHoldSecs });
  }
  const keeper = new Keeper(
    {
      chain: new MeKeeperChain(client.value, config.book, config.rounds),
      feed: new HttpKeeperFeed(config.indexerUrl),
      sender,
      halts: new HaltTracker({ gapSeconds: config.haltGapSecs, lookbackSeconds: config.haltLookbackSecs }),
      book: config.book,
      rounds: config.rounds,
      refreshed: new Map(),
      vault: config.vault,
      bond: config.bond,
      retried: new Map(),
      claims: newClaimMemory(),
      ...(budget === undefined ? {} : { feeBudget: budget }),
    },
    {
      broadcast: config.broadcast,
      stallSecs: config.stallSecs,
      maxSends: config.maxSends,
      maxRefreshes: config.maxRefreshes,
      refreshMinGainBps: config.refreshMinGainBps,
      refreshHeadroomMarginBps: config.refreshHeadroomMarginBps,
      refreshMinIntervalSecs: config.refreshMinIntervalSecs,
      vaultRetryIntervalSecs: config.vaultRetryIntervalSecs,
      claimRetrySecs: config.claimRetrySecs,
      delegatedSettle: config.delegatedSettle,
      delegatedSettleMarginSecs: config.delegatedSettleMarginSecs,
      tickMs: config.tickMs,
      sharedSecret: config.sharedSecret,
      chainId: config.chain.network.chainId,
    },
  );
  const who =
    sender === null
      ? "no key (reports only)"
      : `${sender.address ?? "?"}${config.broadcast ? "" : " (dry run)"}${budget === undefined ? "" : `, fee budget ${config.feeBudgetPerDay} ${config.chain.network.feeDenom} per UTC day`}`;

  if (argv.includes("--once")) {
    const report = await keeper.tick();
    console.log(JSON.stringify(report, null, 2));
    client.value.disconnect();
    return report.errors.length === 0 ? 0 : 1;
  }

  const app = createKeeperApp(keeper, { sharedSecret: config.sharedSecret });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    console.log(`keeper: ${config.chain.network.chainId} on port ${info.port}, signer ${who}, every ${config.tickMs} ms`);
  });
  keeper.start();
  const shutdown = async (): Promise<void> => {
    await keeper.stop();
    server.close();
    client.value.disconnect();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
