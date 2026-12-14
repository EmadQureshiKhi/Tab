#!/usr/bin/env node
/**
 * Re-wires the hosted deployment to the contracts in deploy/records, in one run.
 *
 *   node deploy/hosting/wire.mjs [--dry-run] [--allow-partial]
 *
 * 1. Reads deploy/records/testnet-*.json (one file per contract, or one
 *    testnet-contracts.json) and fails on any disagreement. Unless
 *    --allow-partial, it also fails when tab-registry, tab-bond, tab-book or
 *    tab-rounds is missing, or an instantiate height is (the indexer's start).
 * 2. Prints the plan: each address, the indexer's start height, and which
 *    services and schedules that configures. --dry-run stops here.
 *    Then it refuses a tree that differs from HEAD or deploy records git does
 *    not track, since the deployments upload `git archive HEAD`.
 * 3. `gcp.mjs deploy schedule record`: a new revision of every Cloud Run
 *    service with the addresses (same images), and the keeper and indexer
 *    tick schedules resumed once their services are configured. That
 *    includes tab-ai-mainnet and tab-indexer-mainnet, wired from
 *    deploy/records/mainnet-*.json (and the mainnet writers once enabled).
 * 4. `vercel.mjs env deploy record`: the NEXT_PUBLIC_TAB_* addresses upserted
 *    on the web app, and fresh production deployments of the app and the docs.
 * 5. `smoke.mjs`: every check, now expecting configured services.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { configured } from "./lib/configured.mjs";
import { ALL_SERVICES, environments, runUrl } from "./lib/plan.mjs";
import { CORE_KINDS, indexerStartHeight, readRecords, startHeight } from "./lib/records.mjs";
import { gitState, HOSTING, log, recordsDir, REPO } from "./lib/sh.mjs";

const LIVE_CONFIG = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const allowPartial = argv.includes("--allow-partial");

/** The plan for a records folder: addresses, start height, and what is still missing. */
export function wirePlan(dir, config = LIVE_CONFIG) {
  const { contracts, problems } = readRecords(dir, config.network);
  // tab-ai-mainnet reads the mainnet records; a disagreement there stops the wiring too.
  const mainnet = readRecords(dir, config.mainnet.network);
  problems.push(...mainnet.problems.map((problem) => `mainnet: ${problem}`));
  const missing = CORE_KINDS.filter((kind) => contracts[kind] === undefined);
  const height = startHeight(contracts);
  if (missing.length === 0 && height === undefined) problems.push("an instantiate height is missing from the records, so the indexer's start height is unknown");
  const mainnetHeight = indexerStartHeight(dir, config.mainnet.network, mainnet.contracts);
  const urls = Object.fromEntries(ALL_SERVICES.map((name) => [name, runUrl(name, "0", config.gcp.region)]));
  const env = environments({ config, urls, contracts, mainnetContracts: mainnet.contracts, startHeight: height, mainnetStartHeight: mainnetHeight, optionalSecrets: new Set(), appUrl: "https://app" });
  return { contracts, mainnetContracts: mainnet.contracts, problems, missing, startHeight: height, mainnetStartHeight: mainnetHeight, ready: configured(env) };
}

function step(script, args) {
  log(`wire: node deploy/hosting/${script} ${args.join(" ")}`);
  const result = spawnSync(process.execPath, [join(HOSTING, script), ...args], { cwd: REPO, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${script} ${args.join(" ")} failed (exit ${result.status})`);
}

function main() {
  const plan = wirePlan(recordsDir());
  for (const [kind, entry] of Object.entries(plan.contracts)) log(`wire: ${kind.padEnd(12)} ${entry.address}${entry.height === undefined ? "" : ` (instantiated at ${entry.height})`}`);
  for (const [kind, entry] of Object.entries(plan.mainnetContracts)) log(`wire: mainnet ${kind.padEnd(12)} ${entry.address} (the -mainnet services)`);
  log(`wire: indexer start height ${plan.startHeight ?? "unknown"}; mainnet indexer start height ${plan.mainnetStartHeight ?? "unknown"}`);
  for (const [service, state] of Object.entries(plan.ready)) log(`wire: ${service.padEnd(12)} ${state.ok ? "configured" : `not configured (${state.missing.join("; ")})`}`);
  if (plan.problems.length > 0) throw new Error(plan.problems.join("\n"));
  if (plan.missing.length > 0 && !allowPartial) throw new Error(`the records do not name ${plan.missing.join(", ")}; pass --allow-partial to wire what they name`);
  if (dryRun) {
    log("wire: dry run, nothing changed");
    return;
  }
  // The deployments upload `git archive HEAD`: the records and every change must be committed first.
  const git = gitState();
  if (git.untrackedRecords.length > 0) throw new Error(`commit the deploy records first: ${git.untrackedRecords.join(", ")}`);
  if (git.dirty) throw new Error(`commit first; these differ from HEAD: ${git.changed.join(", ")}`);
  step("gcp.mjs", ["deploy", "schedule", "record"]);
  step("vercel.mjs", ["env", "deploy", "record"]);
  step("smoke.mjs", []);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    log(`wire: ${error.message}`);
    process.exitCode = 1;
  }
}
