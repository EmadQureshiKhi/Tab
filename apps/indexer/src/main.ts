/**
 * Process entry point: read the environment, migrate, start the loop and the
 * websocket feed, serve the API on 44020, and stop cleanly on a signal. With
 * `INDEXER_INGEST=request` there is no loop and no websocket: each
 * `POST /tick` (guarded by `INDEXER_TICK_SECRET`) runs one tick and then
 * sends the webhooks that are due.
 *
 *   node dist/main.js                    run
 *   node dist/main.js --once             one tick, then exit with its outcome
 *   node dist/main.js --rescan-from <h>  move the cursor back to h first
 *   node dist/main.js --rebuild          fold every projection again from the log first
 */

import { serve } from "@hono/node-server";
import { MeChainClient, openLiveFeed } from "@tabai/chain";

import { createApi } from "./api.js";
import { ConfigError, contractAddresses, loadConfig, readProcessEnvironment } from "./config.js";
import { forgetRequests } from "./connect/api.js";
import { migrate, openDatabase } from "./db.js";
import { backfillFeed } from "./feed.js";
import { IndexerService } from "./service.js";
import { CometChain } from "./source.js";
import { rebuild, redecodeProblems, rewindCursor } from "./store.js";
import { createWebhookApi } from "./webhooks/api.js";
import { createOutbound } from "./webhooks/outbound.js";
import { tickThenSend, WebhookSender } from "./webhooks/sender.js";

/** `/v1` reads on connections of its own, few and with a short leash, so none of its queries can hold up the ingest. */
const PUBLIC_POOL = { max: 3, statementTimeoutMs: 5_000, idleSeconds: 30 } as const;
/** How much of a `POST /tick` goes to sending webhooks; the scheduler gives a tick a minute. */
const DRAIN_BUDGET_MS = 20_000;
/** How often requests to connect that ran out an hour ago are looked for. */
const FORGET_MS = 600_000;

async function main(argv: readonly string[]): Promise<number> {
  let config;
  try {
    config = loadConfig(readProcessEnvironment());
  } catch (error) {
    console.error(`indexer: ${error instanceof ConfigError ? error.message : String(error)}`);
    return 2;
  }

  const sql = openDatabase(config.databaseUrl);
  const applied = await migrate(sql);
  if (applied.length > 0) console.log(`indexer: applied migrations ${applied.join(", ")}`);

  const numbered = await backfillFeed(sql);
  if (numbered > 0) console.log(`indexer: added ${numbered} stored events to the events feed`);

  const rescan = argv.indexOf("--rescan-from");
  if (rescan >= 0) {
    const height = Number(argv[rescan + 1]);
    if (!Number.isSafeInteger(height) || height < 1) {
      console.error("indexer: --rescan-from needs a height");
      return 2;
    }
    await rewindCursor(sql, height);
    console.log(`indexer: the cursor moved back to ${height - 1}; heights from ${height} are read again and any difference refolds the log`);
  }
  if (argv.includes("--rebuild")) {
    // Rows an earlier build could not decode are decoded again first, so the fold applies what this build knows.
    const cleared = await redecodeProblems(sql, contractAddresses(config.contracts));
    console.log(`indexer: ${cleared} stored rows decode with this build and are applied again; folded ${await rebuild(sql)} events again`);
  }

  const client = await MeChainClient.connect(config.chain);
  if (!client.ok) {
    console.error(`indexer: ${client.error.message}`);
    await sql.end({ timeout: 5 });
    return 1;
  }
  const chain = new CometChain(client.value.comet, config.contracts);
  const outbound = createOutbound({ local: config.webhooks?.allowLocal ?? false });
  const sender =
    config.webhooks === undefined ? undefined : new WebhookSender({ sql, network: config.chain.network, masterKey: config.webhooks.masterKey, outbound });
  const service = new IndexerService(
    { sql, source: chain, state: chain, contracts: config.contracts },
    {
      startHeight: config.startHeight,
      chunkHeights: config.chunkHeights,
      confirmations: config.confirmations,
      pollIntervalMs: config.pollIntervalMs,
      onEvents: () => sender?.poke(),
    },
    // Ingesting on request, nothing runs between requests, so a websocket would only reconnect.
    config.live && config.ingest === "loop" ? (handlers) => openLiveFeed(config.chain.rpcUrl, contractAddresses(config.contracts), handlers) : undefined,
  );

  if (argv.includes("--once")) {
    const report = await service.tickOnce();
    client.value.disconnect();
    await sql.end({ timeout: 5 });
    if (report === null) {
      console.error(`indexer: the tick failed: ${service.status.lastError?.message ?? "unknown"}`);
      return 1;
    }
    console.log(`indexer: ${report.fromHeight}..${report.toHeight} of head ${report.head}, ${report.outcome?.inserted ?? 0} events written`);
    return 0;
  }

  const onRequest = config.ingest === "request" && config.tickSecret !== undefined;
  const publicSql = openDatabase(config.databaseUrl, PUBLIC_POOL);
  const app = createApi({
    sql,
    network: config.chain.network,
    status: () => service.status,
    credit: chain,
    tick: onRequest ? { secret: config.tickSecret as string, run: tickThenSend(() => service.tickOnce(), sender, DRAIN_BUDGET_MS) } : undefined,
    v1: {
      sql: publicSql,
      contracts: config.contracts,
      perMinute: config.apiPerMinute,
      trustProxy: config.trustProxy,
      webhooks:
        config.webhooks === undefined
          ? undefined
          : createWebhookApi({ sql: publicSql, network: config.chain.network, masterKey: config.webhooks.masterKey, audience: config.webhooks.audience, outbound, wake: () => sender?.poke() }),
    },
  });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    const mode = onRequest ? "ingesting on POST /tick" : "ingesting on its own loop";
    console.log(`indexer: ${config.chain.network.chainId} on port ${info.port}, from height ${config.startHeight}, ${contractAddresses(config.contracts).length} contracts, ${mode}`);
  });
  if (!onRequest) {
    service.start();
    sender?.start();
  }
  // Who opened a request to connect is not kept because nobody made another one.
  const forgetting = setInterval(() => void forgetRequests(publicSql).catch((error: unknown) => console.error(`indexer: old requests to connect could not be deleted: ${String(error)}`)), FORGET_MS);

  const shutdown = async (): Promise<void> => {
    clearInterval(forgetting);
    await service.stop();
    await sender?.stop();
    server.close();
    client.value.disconnect();
    await publicSql.end({ timeout: 5 });
    await sql.end({ timeout: 5 });
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
