#!/usr/bin/env node
/**
 * Makes the hosted indexer read the chain again from a height.
 *
 *   node deploy/hosting/rescan.mjs <height> [--network mainnet] [--dry-run]
 *
 * Use it when the indexer's cursor is past events it did not read, for
 * example after `wire.mjs` added a contract (the Tab Vault) whose events lie
 * below the cursor. It executes the Cloud Run job `tab-indexer-rescan`
 * (`node apps/indexer/dist/rescan.js --from <height>`), which only moves the
 * cursor back to `height - 1` (never forward) and exits; the scheduled
 * `POST /tick` then reads 500 heights a minute from there, and any range that
 * reads differently from what was stored refolds the log. One tick that was
 * mid-batch when the cursor moved fails with `CursorMoved`; the next one
 * starts from the new cursor.
 *
 * Operator only: executing a Cloud Run job needs the operator's own Google
 * Cloud access (the `tab` gcloud configuration); the indexer has no HTTP route
 * that moves its cursor. Run `gcp.mjs deploy` first so the job exists, and
 * only once the indexer revision serving requests has the new configuration,
 * or the old revision reads the range again without it.
 *
 * With `--network mainnet` it does the same to `tab-indexer-mainnet` with its
 * job `tab-indexer-mainnet-rescan`.
 *
 * Refuses a height below the indexer's start height (gcp.json), where the
 * indexer has nothing to read.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { rescanExecution } from "./lib/plan.mjs";
import { gcloudFor, HOSTING, log } from "./lib/sh.mjs";

/** The indexer `--network` names: testnet's (the default) or mainnet's. */
export function rescanTarget(argv) {
  const at = argv.indexOf("--network");
  const network = at >= 0 ? argv[at + 1] : "testnet";
  if (network === "testnet") return { ok: true, network, indexer: "tab-indexer", startKey: "indexerStartHeight" };
  if (network === "mainnet") return { ok: true, network, indexer: "tab-indexer-mainnet", startKey: "mainnetIndexerStartHeight" };
  return { ok: false, reason: `--network takes testnet or mainnet, not ${JSON.stringify(network ?? null)}` };
}

/** The height to rescan from, or why the arguments are refused. */
export function rescanRequest(argv, startHeight) {
  const at = argv.indexOf("--network");
  const positional = argv.filter((arg, index) => !arg.startsWith("--") && !(at >= 0 && index === at + 1));
  if (positional.length !== 1) return { ok: false, reason: "usage: node deploy/hosting/rescan.mjs <height> [--network mainnet] [--dry-run]" };
  const [raw] = positional;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) return { ok: false, reason: `${raw} is not a block height` };
  const height = Number(raw);
  if (Number.isSafeInteger(startHeight) && height < startHeight) {
    return { ok: false, reason: `${height} is below the indexer's start height ${startHeight}, where it has nothing to read` };
  }
  return { ok: true, height, dryRun: argv.includes("--dry-run") };
}

async function indexed(url) {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(30_000) });
    const body = await response.json();
    return `last height ${body?.index?.lastHeight ?? "unknown"}, head ${body?.index?.head ?? "unknown"}, events not applied ${body?.eventsNotApplied ?? "unknown"}`;
  } catch (error) {
    return `health unreadable (${error.message})`;
  }
}

async function main() {
  const config = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
  const gcp = JSON.parse(readFileSync(join(HOSTING, "gcp.json"), "utf8"));
  const argv = process.argv.slice(2);
  const target = rescanTarget(argv);
  if (!target.ok) throw new Error(target.reason);
  const request = rescanRequest(argv, gcp[target.startKey]);
  if (!request.ok) throw new Error(request.reason);
  const indexer = gcp.services[target.indexer]?.url;
  if (indexer === undefined) throw new Error(`${target.indexer} is not in gcp.json: run node deploy/hosting/gcp.mjs deploy record first`);
  const args = rescanExecution(request.height, config.gcp.region, target.indexer);
  const job = args[3];
  log(`rescan: hosted indexer before: ${await indexed(indexer)}`);
  log(`rescan: gcloud ${args.join(" ")} --project=${config.gcp.project}`);
  if (request.dryRun) {
    log("rescan: dry run, nothing changed");
    return;
  }
  const gcloud = gcloudFor(config);
  if (gcloud(["run", "jobs", "describe", job, `--region=${config.gcp.region}`, "--format=value(name)"], { allowFail: true }) === null) {
    throw new Error(`the job ${job} does not exist yet: run node deploy/hosting/gcp.mjs deploy record first`);
  }
  gcloud(args, { label: "run the rescan job", passStderr: true });
  log(`rescan: the cursor is back at ${request.height - 1} or below; the scheduled ticks read from ${request.height} again, 500 heights a minute`);
  log(`rescan: hosted indexer now: ${await indexed(indexer)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main().catch((error) => {
    log(`rescan: ${error.message}`);
    process.exitCode = 1;
  });
}
