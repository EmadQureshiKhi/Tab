/**
 * Process entry point: read the environment, migrate, start the loop and the
 * websocket feed, serve the API on 44020, and stop cleanly on a signal. With
 * `INDEXER_INGEST=request` there is no loop and no websocket: each
 * `POST /tick` (guarded by `INDEXER_TICK_SECRET`) runs one tick.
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
import { migrate, openDatabase } from "./db.js";
import { IndexerService } from "./service.js";
import { CometChain } from "./source.js";
import { rebuild, redecodeProblems, rewindCursor } from "./store.js";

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
  const service = new IndexerService(
    { sql, source: chain, state: chain, contracts: config.contracts },
    {
      startHeight: config.startHeight,
      chunkHeights: config.chunkHeights,
      confirmations: config.confirmations,
      pollIntervalMs: config.pollIntervalMs,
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
  const app = createApi({
    sql,
    network: config.chain.network,
    status: () => service.status,
    credit: chain,
    tick: onRequest ? { secret: config.tickSecret as string, run: () => service.tickOnce() } : undefined,
  });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    const mode = onRequest ? "ingesting on POST /tick" : "ingesting on its own loop";
    console.log(`indexer: ${config.chain.network.chainId} on port ${info.port}, from height ${config.startHeight}, ${contractAddresses(config.contracts).length} contracts, ${mode}`);
  });
  if (!onRequest) service.start();

  const shutdown = async (): Promise<void> => {
    await service.stop();
    server.close();
    client.value.disconnect();
    await sql.end({ timeout: 5 });
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
