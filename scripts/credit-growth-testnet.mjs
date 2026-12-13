#!/usr/bin/env node
// "The limit rises", on testnet: owner-a's credit limit grows from on-time
// settlements with Tab's curated, bonded services as their records
// age through the 30-minute testnet ramp.
//
//   node scripts/credit-growth-testnet.mjs [--bond-each <umec>] [--minutes <n>] [--poll-secs <n>] [--analyse]
//
// Steps (each recorded in deploy/records/testnet-credit-growth.json and never
// sent twice):
//  1. Snapshot: the book's `credit_limit` for owner-a, its settlement history
//     and the services' free Bonds, with every bound worked out by
//     @tabai/chain's port of tab-limit (baseline plus growth, the 25 percent
//     concentration cap, 95 percent of the Bonds, the ceiling, and how many
//     counterparties qualify) and checked against the book's own figure.
//  2. If 95 percent of the Bonds is what holds the limit, the services key
//     (the services' owner) tops each Bond up to `--bond-each` (default
//     0.15 MEC) from its settlements; a Bond stays the service's and can be
//     withdrawn after the notice.
//  3. Agent a1 is billed about 0.03 MEC with each of the four services in one
//     `record_deliveries` (signed claims), and owner-a settles every tab on
//     time in one `settle_batch`.
//  4. For `--minutes` (default 32, past the 30-minute ramp) the book's
//     `credit_limit` is read every `--poll-secs` (default 180) and explained.
//  5. owner-a calls `refresh_limit`, and the cached limit after is recorded.
// The deployer sends nothing. Needs `pnpm build` and deploy/node_modules.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("credit growth: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds } = await deployLib("kit.mjs");
const chainLib = await import(join(REPO, "packages/chain/dist/node.js"));

const network = NETWORKS.testnet;
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const BOND_EACH = BigInt(option("--bond-each", "15000000"));
const MINUTES = Number(option("--minutes", "32"));
const POLL_SECS = Number(option("--poll-secs", "180"));
const DENOM = "umec";

const die = (message) => {
  console.error(`\ncredit growth FAILED: ${message}`);
  process.exit(1);
};

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const BOND = deployment.contracts["tab-bond"].address;
const params = deployment.parameters.testnet;
const services = JSON.parse(readFileSync(join(REPO, "apps/services/services.json"), "utf8")).services;
const SERVICE_IDS = services.map((s) => s.serviceId);
const book = (query) => smart(network, BOOK, query);

const record = new Record(join(RECORDS_DIR, "testnet-credit-growth.json"), { network: "testnet", chain_id: network.chainId });
// `--analyse` explains the limit now and writes nothing.
if (args.includes("--analyse")) record.save = () => {};
const run = await new Run(network, record).init();
const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));
const operator = await signerFromFile(network, join(network.keysDir, "services.mnemonic"));
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
if (!existsSync(agentFile)) die("agent a1's key is missing; run scripts/e2e-testnet.mjs first");
const agentKey = await chainLib.loadKey({ mnemonicFile: agentFile });
if (!agentKey.ok) die(agentKey.error.message);
const agent = agentKey.value;

const did = (await book({ owner_by_address: { address: owner.address } })).owner.did;
record.data.person = { role: "owner-a", did, main: owner.address, agent: agent.address };
record.save();

// ---------------------------------------------------------------- the limit, explained

const terms = { baseline: BigInt(params.tier_two_baseline_umec), ceiling: BigInt(params.tier_two_ceiling_umec) };
const minContribution = terms.baseline / 10n;

async function history() {
  const out = [];
  let startAfter = null;
  for (;;) {
    const page = await book({ history: { did, denom: DENOM, start_after: startAfter, limit: 100 } });
    for (const entry of page.records) out.push(entry.record);
    if (page.records.length < 100) return out;
    startAfter = page.records[page.records.length - 1].index;
  }
}

/** The book's figure and every bound behind it, from the same inputs through the TypeScript port. */
async function snapshot(label) {
  const at = await chainSeconds(network);
  const limit = await book({ credit_limit: { did, denom: DENOM } });
  const records = (await history()).map((r) => ({
    serviceId: r.service_id,
    denom: r.denom,
    amount: BigInt(r.amount),
    settledAt: BigInt(r.settled_at),
    firstDeliveryAt: BigInt(r.first_delivery_at),
    curated: r.curated,
    bonded: r.bonded,
    onTime: r.on_time,
  }));
  const free = await smart(network, BOND, { free_sum: { service_ids: SERVICE_IDS, denom: DENOM } });
  const bonds = free.entries.map((e) => ({ serviceId: e.service_id, denom: DENOM, amount: BigInt(e.free) }));
  const step = BigInt(params.ramp_secs) / 30n;
  const buckets = {};
  let counting = 0;
  for (const r of records) {
    const counts = r.denom === DENOM && r.curated && r.bonded && r.onTime && r.firstDeliveryAt !== 0n && r.firstDeliveryAt < r.settledAt;
    if (!counts) continue;
    counting += 1;
    const weighted = (r.amount * chainLib.ageWeightBps(r.settledAt, BigInt(at), step)) / 10_000n;
    buckets[r.serviceId] = (buckets[r.serviceId] ?? 0n) + weighted;
  }
  const qualifying = Object.values(buckets).filter((b) => b >= minContribution).length;
  const contributions = Object.values(buckets).map((b) => (b * BigInt(params.growth_factor_bps)) / 10_000n);
  const growth = qualifying >= 3 ? contributions.reduce((a, b) => a + b, 0n) : 0n;
  const bondCap = (bonds.reduce((a, b) => a + b.amount, 0n) * 9_500n) / 10_000n;
  const local = chainLib.creditLimit(records, bonds, {
    denom: DENOM,
    terms,
    growthFactorBps: BigInt(params.growth_factor_bps),
    rampSecs: BigInt(params.ramp_secs),
    evaluatedAt: BigInt(at),
    minCounterpartyContribution: minContribution,
  });
  if (!local.ok) die(`the limit port refused the inputs: ${local.error.message}`);
  const uncapped = terms.baseline + growth;
  const candidates = { "baseline plus growth": uncapped, "95% of the Bonds": bondCap, ceiling: terms.ceiling };
  const lowest = Object.entries(candidates).sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))[0];
  // Below every named bound, the 25 percent concentration cap is what held it.
  const holding = local.value < lowest[1] ? "concentration (no counterparty above 25%)" : qualifying < 3 ? `${lowest[0]} (growth needs 3 qualifying counterparties, ${qualifying} qualify)` : lowest[0];
  const entry = {
    label,
    chain_time: at,
    book: { tier: limit.tier, computed: limit.computed, effective: limit.effective, cached: limit.cached?.value ?? null, cached_at: limit.cached?.computed_at ?? null, delinquent: limit.delinquent },
    explained: {
      local_computed: local.value.toString(),
      agrees_with_book: local.value.toString() === String(limit.computed),
      held_by: holding,
      baseline: terms.baseline.toString(),
      growth: growth.toString(),
      baseline_plus_growth: uncapped.toString(),
      bond_cap: bondCap.toString(),
      ceiling: terms.ceiling.toString(),
      qualifying_counterparties: qualifying,
      min_contribution: minContribution.toString(),
      weighted_volume: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.toString()])),
      counting_records: counting,
      free_bonds: Object.fromEntries(bonds.map((b) => [b.serviceId, b.amount.toString()])),
    },
  };
  record.data.snapshots ??= [];
  record.data.snapshots.push(entry);
  record.save();
  console.log(
    `${label.padEnd(28)} computed ${limit.computed}, effective ${limit.effective}, cached ${entry.book.cached}; held by ${holding}; ` +
      `growth ${growth} over ${qualifying} qualifying counterparties, bond cap ${bondCap}${entry.explained.agrees_with_book ? "" : ` (port says ${local.value} a block apart)`}`,
  );
  return entry;
}

if (args.includes("--analyse")) {
  await snapshot("now");
  process.exit(0);
}

// ---------------------------------------------------------------- 1. before

const before = record.data.before ?? (record.data.before = await snapshot("before"));
record.save();

// ---------------------------------------------------------------- 2. Bonds

{
  const free = await smart(network, BOND, { free_sum: { service_ids: SERVICE_IDS, denom: DENOM } });
  for (const entry of free.entries) {
    const short = BOND_EACH - BigInt(entry.free);
    if (short <= 0n) continue;
    await run.send(`bond top-up ${entry.service_id}`, operator, [
      executeMsg(operator.address, BOND, { deposit: { service_id: entry.service_id } }, [{ denom: DENOM, amount: short.toString() }]),
    ]);
  }
}

// ---------------------------------------------------------------- 3. on-time volume

const UNITS = { "tab.explain": 3n, "tab.watch": 6n, "tab.demo.c": 2n, "tab.grants": 3n }; // 0.03, 0.03, 0.04 and 0.03 MEC at the first tool's price
if (!run.done("record growth volume")) {
  const now = BigInt(await chainSeconds(network));
  const items = [];
  for (const s of services) {
    const nonce = BigInt((await book({ nonce: { agent: agent.address, service_id: s.serviceId } })).nonce) + 1n;
    const tool = s.tools[0];
    const claim = { chainId: network.chainId, book: BOOK, serviceId: s.serviceId, agent: agent.address, denom: DENOM, tool: tool.tool, units: UNITS[s.serviceId], unitPrice: BigInt(tool.unitPrice), issuedAt: now, nonce };
    const signature = chainLib.signClaim(claim, agent);
    if (!signature.ok) die(signature.error.message);
    items.push({
      agent: agent.address,
      service_id: s.serviceId,
      denom: DENOM,
      tool: tool.tool,
      units: Number(claim.units),
      expected_unit_price: tool.unitPrice,
      issued_at: Number(now),
      nonce: Number(nonce),
      delegate_pubkey: null,
      signature: Buffer.from(signature.value).toString("base64"),
    });
  }
  const result = await run.send("record growth volume", operator, [executeMsg(operator.address, BOOK, { record_deliveries: { items } })]);
  const recorded = eventsOf(result.events, "wasm-tab_delivery_recorded").length;
  if (recorded !== services.length) die(`expected ${services.length} deliveries recorded, got ${recorded}: ${JSON.stringify(eventsOf(result.events, "wasm-tab_delivery_rejected"))}`);
}
if (!run.done("settle growth volume")) {
  const items = [];
  let total = 0n;
  for (const serviceId of SERVICE_IDS) {
    const tab = (await book({ tab: { did, service_id: serviceId, denom: DENOM } })).tab;
    if (tab.last_seq === tab.settled_seq) continue;
    total += BigInt((await book({ due: { did, service_id: serviceId, denom: DENOM, through_seq: tab.last_seq } })).due);
    items.push({ did, service_id: serviceId, denom: DENOM, through_seq: tab.last_seq });
  }
  const result = await run.send("settle growth volume", owner, [executeMsg(owner.address, BOOK, { settle_batch: { items } }, [{ denom: DENOM, amount: total.toString() }])]);
  const settled = eventsOf(result.events, "wasm-tab_settled");
  if (settled.length !== items.length) die(`expected ${items.length} settlements, got ${settled.length}`);
  record.data.settled_at = await chainSeconds(network);
  record.save();
  await snapshot("just after settling");
}

// ---------------------------------------------------------------- 4. the ramp

const until = record.data.settled_at + MINUTES * 60;
for (;;) {
  const now = await chainSeconds(network);
  if (now >= until) break;
  console.log(`waiting: ${Math.ceil((until - now) / 60)} minutes of the ramp left`);
  await sleep(Math.min(POLL_SECS, until - now + 5) * 1000);
  await snapshot(`ramp +${Math.floor((await chainSeconds(network) - record.data.settled_at) / 60)} min`);
}

// ---------------------------------------------------------------- 5. refresh and after

if (!run.done("refresh_limit owner-a")) {
  await run.send("refresh_limit owner-a", owner, [executeMsg(owner.address, BOOK, { refresh_limit: { did, denom: DENOM } })]);
}
const after = await snapshot("after refresh_limit");
record.data.after = after;
const rose = BigInt(after.book.cached ?? 0) > BigInt(before.book.cached ?? before.book.computed);
record.data.outcome = {
  rose,
  cached_before: before.book.cached,
  cached_after: after.book.cached,
  held_before_by: before.explained.held_by,
  held_after_by: after.explained.held_by,
};
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log(
  rose
    ? `\nthe limit rose: ${before.book.cached} -> ${after.book.cached} umec (now held by ${after.explained.held_by})`
    : `\nthe limit did not rise (${before.book.cached} -> ${after.book.cached}); held by ${after.explained.held_by}`,
);
process.exit(rose ? 0 : 3);
