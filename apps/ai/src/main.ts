/**
 * `tab-ai`: the executable entry point. Serves the drafter and the explain
 * endpoint on `AI_PORT` (44040 by default).
 *
 * Chain reads go through `@tabai/chain`: ME ID over REST with the contracts'
 * rules, smart queries, contract versions and the block time over RPC,
 * connected on first use.
 * "First payment to this person" comes from the indexer when `INDEXER_API_URL`
 * is set and is unknown otherwise. Without an Anthropic key, `/draft` answers
 * `AI_UNCONFIGURED` and `/explain` returns the deterministic explanation
 * without the AI paragraph. Without `AI_API_TOKEN`, both refuse.
 */

import Anthropic from "@anthropic-ai/sdk";
import { serve } from "@hono/node-server";

import { loadAiConfig, processAiEnv } from "./config.js";
import { stderrLogger } from "./log.js";
import { chainConfig } from "@tabai/chain";

import { chainMeIdReader, chainReader, connectChain, indexerPaymentHistory, indexerTreeReader, roundsTreeVersions } from "./chain.js";
import { clientIpOf } from "./guard.js";
import { createAiApp } from "./server.js";

const config = loadAiConfig(processAiEnv());
if (!config.ok) {
  process.stderr.write(`${config.error.code}: ${config.error.message}\n`);
  // Exit 2 is "the configuration is wrong": the container entry point then serves a stub that says so instead of restarting.
  process.exit(2);
}
const { value } = config;
// Each call sets its own timeout and the SDK never retries: a retry after a
// timeout or a dropped connection would ask the model a second time for one
// draft, and no caller waits past the service's own deadline.
const claude = value.anthropicApiKey === undefined ? null : new Anthropic({ apiKey: value.anthropicApiKey, maxRetries: 0 });
const network = chainConfig(value.network, { rpcUrl: value.rpcUrl, restUrl: value.restUrl });
if (!network.ok) {
  process.stderr.write(`${network.error.code}: ${network.error.message}\n`);
  process.exit(2);
}
const meIds = chainMeIdReader(network.value);
const chain = chainReader(connectChain(network.value));
const payments = value.indexerUrl === undefined ? undefined : indexerPaymentHistory({ baseUrl: value.indexerUrl });
const trees = value.indexerUrl === undefined ? undefined : indexerTreeReader({ baseUrl: value.indexerUrl });
const rounds = value.deployment["tab-rounds"];
const treeVersions = rounds === undefined ? undefined : roundsTreeVersions(chain, rounds);

const app = createAiApp({
  network: value.network,
  drafter: { claude, meIds, treeVersions },
  explainer: { meIds, chain, deployment: value.deployment, claude, payments, trees },
  log: stderrLogger,
  guard: {
    token: value.apiToken,
    allowedOrigins: value.allowedOrigins,
    perMinute: { "/draft": value.draftPerMinute, "/explain": value.explainPerMinute },
    perDay: { "/draft": value.dailyDrafts, "/explain": value.dailyExplanations },
    clientIp: clientIpOf(value.trustProxy),
  },
});

serve({ fetch: app.fetch, port: value.port, hostname: value.host }, (info) => {
  stderrLogger.info("listening", {
    host: value.host,
    port: info.port,
    chain_id: value.network.chainId,
    ai_configured: claude !== null,
    auth_configured: value.apiToken !== undefined,
    allowed_origins: value.allowedOrigins.join(","),
  });
});
