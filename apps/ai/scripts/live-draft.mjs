#!/usr/bin/env node
// One live draft against the real Claude API and live testnet ME ID reads.
//
// Runs only when ANTHROPIC_API_KEY is set; otherwise it says so and exits 0
// without any network call. It sends nothing to the chain (ME ID reads are
// REST GETs through @tabai/chain) and prints the checked proposal, never the key or the records.
//
// Usage (after `pnpm --filter @tabai/ai build`):
//   ANTHROPIC_API_KEY=... node apps/ai/scripts/live-draft.mjs

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");

if (!process.env.ANTHROPIC_API_KEY) {
  console.log("live-draft: skipped. ANTHROPIC_API_KEY is not set, so no live call was made.");
  process.exit(0);
}
if (!existsSync(join(dist, "drafter.js"))) {
  console.error("live-draft: build the service first: pnpm --filter @tabai/ai build");
  process.exit(1);
}

const { default: Anthropic } = await import("@anthropic-ai/sdk");
const { draftSplit } = await import(join(dist, "drafter.js"));
const { chainMeIdReader } = await import(join(dist, "chain.js"));
const { chainConfig } = await import("@tabai/chain");

// A testnet ME ID at KYC level 2 in region me_earth (public record in deploy/records),
// plus addresses that hold no ME ID, so the run shows both a payee and flagged lines.
const csv = [
  "member,address,role,task,hours",
  "Amina,me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq,organiser,Planned the clean-up and its permits,6",
  "Chao,me15a2l5rvth5pcegm62qxyd7mxphvc5qnx6txs2h,member,Collected and sorted plastics,4",
  "Dalia,me1hwervl7yek2dqq8lj3tknxeayecj94klpf7yuw,member,Ran the water table,3",
  "",
].join("\n");

const network = chainConfig(process.env.ME_CHAIN_ID || "mechain_400-1", { restUrl: process.env.ME_REST_URL });
if (!network.ok) {
  console.error(`live-draft: ${network.error.message}`);
  process.exit(1);
}
const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 2 });
const started = Date.now();
const result = await draftSplit(
  {
    csv,
    rule: "equal shares, organisers 10 percent",
    pool: "100000000",
    denom: "umec",
    region: "me_earth",
    min_kyc: 1,
    round_id: 1,
    split_version: 1,
  },
  { claude, meIds: chainMeIdReader(network.value) },
);
const seconds = ((Date.now() - started) / 1000).toFixed(1);

if (!result.ok) {
  console.error(`live-draft: failed after ${seconds} s: ${result.error.code}: ${result.error.message}`);
  process.exit(1);
}
const draft = result.value;
console.log(`live-draft: ${seconds} s, written by ${draft.model.served_by}${draft.model.fallback ? " (fallback)" : ""}`);
console.log(`  model total ${draft.model_total}, adjustment ${draft.adjustment}`);
console.log(`  allocated ${draft.allocated}, unallocated ${draft.unallocated} (pool ${draft.pool} ${draft.denom})`);
for (const line of draft.lines) console.log(`  pay   ${line.address} ${line.amount}  ${line.reason}`);
for (const line of draft.flagged) console.log(`  flag  ${line.address} ${line.amount}  ${line.flag}: ${line.message}`);
console.log(`  records_hash ${draft.records_hash}`);
console.log(`  draft_hash   ${draft.draft_hash}`);
console.log(`  split_hash   ${draft.split_hash}`);
for (const warning of draft.warnings) console.log(`  note: ${warning}`);
