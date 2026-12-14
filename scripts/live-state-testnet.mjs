#!/usr/bin/env node
// A keyless look at the live testnet deployment and its hosted services:
// the keeper's balance and its latest transactions, which of the testnet
// roster's owners are delinquent, and whether the hosted indexer agrees with
// the chain about each owner's tabs and credit limit.
//
//   node scripts/live-state-testnet.mjs [--indexer <url>] [--keeper <me1...>] [--json]
//
// Sends nothing; exits 1 when the indexer disagrees with the chain.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REST = "https://beta-hub-1317.explorer-testnet.me";
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const INDEXER = option("--indexer", "https://tab-indexer-636748575515.asia-southeast1.run.app");
// The hosting funding record (deploy/hosting/funding.testnet.json) names the keeper it funded.
const funding = JSON.parse(readFileSync(join(REPO, "deploy/hosting/funding.testnet.json"), "utf8"));
const deployment = JSON.parse(readFileSync(join(REPO, "deploy/records/testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const KEEPER = option("--keeper", funding.txs?.["keeper-1"]?.to);
const DENOM = "umec";

const get = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
};
const smart = async (query) => {
  const { status, body } = await get(`${REST}/cosmwasm/wasm/v1/contract/${BOOK}/smart/${Buffer.from(JSON.stringify(query)).toString("base64")}`);
  if (status !== 200) throw new Error(`${JSON.stringify(query)}: HTTP ${status} ${JSON.stringify(body)}`);
  return body.data;
};

const report = { at: new Date().toISOString() };
let disagreements = 0;

// ---------------------------------------------------------------- keeper

if (KEEPER) {
  const balance = (await get(`${REST}/cosmos/bank/v1beta1/balances/${KEEPER}`)).body.balances?.find((c) => c.denom === DENOM)?.amount ?? "0";
  const txs = (await get(`${REST}/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`message.sender='${KEEPER}'`)}&order_by=ORDER_BY_DESC&pagination.limit=20`)).body;
  const head = (await get(`${REST}/cosmos/base/tendermint/v1beta1/blocks/latest`)).body.block.header;
  const recent = (txs.tx_responses ?? []).map((t) => ({
    height: Number(t.height),
    at: t.timestamp,
    code: t.code,
    hash: t.txhash,
    action: Object.keys(t.tx.body.messages[0]?.msg ?? {})[0] ?? t.tx.body.messages[0]?.["@type"],
  }));
  const last = recent[0];
  report.keeper = {
    address: KEEPER,
    balance_umec: balance,
    head: { height: Number(head.height), at: head.time },
    last_tx: last ?? null,
    minutes_since_last_tx: last ? Math.round((Date.parse(head.time) - Date.parse(last.at)) / 60_000) : null,
    recent_actions: recent.reduce((acc, t) => ((acc[t.action] = (acc[t.action] ?? 0) + 1), acc), {}),
  };
}

// ---------------------------------------------------------------- indexer catch-up

// The hosted indexer ticks once a minute: compare only once it has indexed the
// height the chain was at when this check started, or report how far behind it is.
{
  const startHead = Number((await get(`${REST}/cosmos/base/tendermint/v1beta1/blocks/latest`)).body.block.header.height);
  const until = Date.now() + Number(option("--catch-up-secs", "240")) * 1000;
  let indexed = 0;
  for (;;) {
    // Cloud Run reserves paths ending in z (/healthz), so read the index block of /config.
    indexed = Number((await get(`${INDEXER}/config`)).body?.index?.lastHeight ?? 0);
    if (indexed >= startHead || Date.now() >= until) break;
    await new Promise((done) => setTimeout(done, 15_000));
  }
  report.indexer = { url: INDEXER, chain_height_at_start: startHead, indexed_height: indexed, caught_up: indexed >= startHead };
  if (indexed < startHead) {
    console.error(`indexer at height ${indexed}, behind the chain's ${startHead} after waiting; its view below may trail the chain`);
    disagreements += 1;
  }
}

// ---------------------------------------------------------------- owners

const roster = JSON.parse(readFileSync(join(REPO, "deploy/records/testnet-e2e.json"), "utf8"));
const people = {};
for (const role of ["owner-a", "owner-b", "owner-c"]) {
  const address = roster.txs[`register_owner ${role}`]?.signer;
  if (!address) continue;
  const owner = (await smart({ owner_by_address: { address } })).owner;
  const limit = await smart({ credit_limit: { did: owner.did, denom: DENOM } });
  const tabs = (await smart({ tabs: { did: owner.did, start_after: null, limit: 30 } })).tabs;
  const entry = {
    did: owner.did,
    main: address,
    delinquent: limit.delinquent,
    tier: limit.tier,
    computed: limit.computed,
    effective: limit.effective,
    cached: limit.cached?.value ?? null,
    tabs: Object.fromEntries(tabs.map((t) => [t.service_id, { last_seq: t.last_seq, settled_seq: t.settled_seq, open: t.open, prepaid: t.prepaid }])),
  };

  // The hosted indexer's view of the same person.
  const indexed = await get(`${INDEXER}/owners/${owner.did}/tabs`);
  const credit = await get(`${INDEXER}/owners/${owner.did}/credit/${DENOM}`);
  const indexedTabs = Array.isArray(indexed.body?.tabs) ? indexed.body.tabs : [];
  const mismatches = [];
  for (const [serviceId, tab] of Object.entries(entry.tabs)) {
    const row = indexedTabs.find((r) => (r.serviceId ?? r.service_id) === serviceId && (r.denom ?? DENOM) === DENOM);
    if (!row) {
      mismatches.push(`${serviceId}: not in the indexer`);
      continue;
    }
    const pick = (...names) => names.map((n) => row[n]).find((v) => v !== undefined);
    const got = { last_seq: Number(pick("lastSeq", "last_seq")), settled_seq: Number(pick("settledSeq", "settled_seq")), open: String(pick("open", "openAmount")) };
    for (const key of Object.keys(got)) if (String(got[key]) !== String(tab[key])) mismatches.push(`${serviceId} ${key}: indexer ${got[key]}, chain ${tab[key]}`);
  }
  const served = credit.body?.limit ?? credit.body?.effective ?? credit.body?.credit?.effective ?? null;
  entry.indexer = { tabs_http: indexed.status, credit_http: credit.status, credit: credit.body, mismatches };
  if (credit.status === 200 && served !== null && String(served) !== String(limit.effective) && String(served) !== String(limit.computed)) {
    mismatches.push(`limit: indexer ${served}, chain computed ${limit.computed}, effective ${limit.effective}`);
  }
  disagreements += mismatches.length;
  people[`${role}`] = entry;
}
report.owners = people;
report.delinquent = Object.entries(people).filter(([, p]) => p.delinquent).map(([role]) => role);

if (args.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  if (report.keeper) {
    const k = report.keeper;
    console.log(`keeper ${k.address}: ${k.balance_umec} umec; last tx ${k.last_tx?.action ?? "none"} ${k.minutes_since_last_tx ?? "?"} min before the head (${k.head.at}); recent ${JSON.stringify(k.recent_actions)}`);
  }
  for (const [role, p] of Object.entries(people)) {
    console.log(`${role} (DID ${p.did}): ${p.delinquent ? "DELINQUENT" : "not delinquent"}, tier ${p.tier}, limit computed ${p.computed} effective ${p.effective} cached ${p.cached}`);
    for (const [serviceId, tab] of Object.entries(p.tabs)) console.log(`  ${serviceId}: seq ${tab.settled_seq}/${tab.last_seq}, open ${tab.open}, prepaid ${tab.prepaid}`);
    console.log(`  indexer: tabs HTTP ${p.indexer.tabs_http}, credit HTTP ${p.indexer.credit_http} ${JSON.stringify(p.indexer.credit).slice(0, 240)}`);
    console.log(`  ${p.indexer.mismatches.length === 0 ? "indexer agrees with the chain" : `DISAGREES: ${p.indexer.mismatches.join("; ")}`}`);
  }
  console.log(`delinquent now: ${report.delinquent.length ? report.delinquent.join(", ") : "nobody"}`);
}
process.exit(disagreements === 0 ? 0 : 1);
