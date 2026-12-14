#!/usr/bin/env node
// A read-only snapshot of the on-chain state of every Tab contract the deploy
// records name, per network, saved beside the records as proof that outlives a
// testnet wipe:
//
//   deploy/records/snapshots/<network>-<YYYY-MM-DD>.json
//
// The date is the UTC date of the block the snapshot was read at. Every read
// (contract info, code hash, cw2 version, bank balance, smart query) is pinned
// to one height H with the `x-cosmos-block-height` header, so the file is one
// consistent state; a re-run with `--height H` gives the same file apart from
// `captured_at`, the only wall-clock field.
//
// What it reads, per deployment (the Tab set of <network>-contracts.json, the
// probes of <network>-probe.json, and on testnet the launch rehearsal set of
// testnet-rehearsal-launch.json):
//   - per contract: address, code id, on-chain code sha256 (code_info.data_hash,
//     as scripts/verify-onchain-code.mjs reads it), admin, label, creator, the
//     cw2 contract name and version, its migration history and bank balance;
//   - tab-registry: config, services, and per service its prices, billing per
//     denom and pending changes;
//   - tab-bond: config, and per service its ledger and free Bond per denom;
//   - tab-book: config, vault hooks, service stats, and per owner (ME ID) the
//     owner, agents (each with authorisations, delegates and nonces), tabs (each
//     with its deliveries), disputes, and per credit denom the limit, headroom
//     and history;
//   - tab-rounds: config and every round with approvals, lines and, for Merkle
//     rounds, claim states;
//   - tab-vault: config, pool, token info, positions, batches, write-downs,
//     price history, accounts (balance, lender entries, allowances, recoveries)
//     and the service and ME ID exposures;
//   - curation (cw3-fixed-multisig 1.1.2): threshold, voters, proposals and
//     their votes.
// Query names and shapes come from contracts/schema/* and the cw3 1.1.2 source.
//
// tab-book has no query that lists owners, so the ME IDs it walks come from the
// node's transaction index: RPC tx_search for `wasm-tab_owner_registered` events
// of the book at heights <= H (REST refuses hyphenated event types), checked
// against the owner keys in the book's raw state at H, which does not depend on
// the node's index (`discovery.<deployment>.owners`). ME IDs seen elsewhere
// (service owners, round creators, approvers and payees, vault positions, vault
// hooks) are tried too; the ones that are not owners are listed under
// `discovery`. Lists are paged with their own start_after cursor until an empty
// page, up to a cap per list; a capped list says so (`capped: true`) and is
// listed under `gaps`. A query the contract answers with an error is kept as
// `{ error }` and listed under `gaps`; only timeouts and transport errors are
// retried.
//
//   node scripts/snapshot.mjs                         both networks, 3 blocks below the newest
//   node scripts/snapshot.mjs --network testnet       one network
//   node scripts/snapshot.mjs --network mainnet --height 16565000
//   node scripts/snapshot.mjs --out <dir>             write elsewhere
//   pnpm snapshot -- --network mainnet
//
// Reads only; needs no keys. Dependency-free: fetch and node built-ins.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { NETWORKS } from "../deploy/lib/networks.mjs";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RECORDS = join(REPO, "deploy", "records");
export const SNAPSHOTS = join(RECORDS, "snapshots");

/** Format version of the snapshot file; bump it when the layout changes. */
export const FORMAT = 1;
/** Largest page every Tab contract serves (tab-types MAX_PAGE_LIMIT). */
export const TAB_PAGE = 100;
/** Largest page cw3-fixed-multisig 1.1.2 serves (its MAX_LIMIT). */
export const CW3_PAGE = 30;
/** Most items read from one list before it is marked capped. */
export const LIST_CAP = 5_000;
/** Pause between two reads, to stay gentle with public nodes. */
const PAUSE_MS = 60;
/** How far below the newest block a snapshot reads by default. */
const SETTLE_BLOCKS = 3;

// ---------------------------------------------------------------- pure helpers

/** `value` with every object's keys sorted, recursively; arrays keep their order. */
export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

/** The snapshot file text: canonical key order, two-space indent, one trailing newline. */
export function serialize(snapshot) {
  return `${JSON.stringify(canonicalize(snapshot), null, 2)}\n`;
}

/** `<network>-<YYYY-MM-DD>.json`, the date being the UTC date of `blockTime`. */
export function snapshotName(network, blockTime) {
  const at = new Date(blockTime);
  if (Number.isNaN(at.getTime())) throw new Error(`not a time: ${JSON.stringify(blockTime)}`);
  return `${network}-${at.toISOString().slice(0, 10)}.json`;
}

/** Orders ME IDs (decimal strings) numerically, anything else after them by text. */
export function compareDids(a, b) {
  const numeric = (s) => /^\d+$/.test(s);
  if (numeric(a) && numeric(b)) return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  if (numeric(a) !== numeric(b)) return numeric(a) ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reads a whole list through `fetchPage(startAfter)`, which answers
 * `{ items }` or `{ error }`. Starts with `startAfter` undefined, then passes
 * `cursorOf(lastItem)`; stops on an empty page (never on a short one, since a
 * contract may serve fewer than asked), on an error, on a cursor that does not
 * move, or once `cap` items are read. Answers
 * `{ items, pages, capped, error? }`.
 */
export async function paginate(fetchPage, { cursorOf, cap = LIST_CAP } = {}) {
  const items = [];
  let pages = 0;
  let startAfter;
  let previous;
  for (;;) {
    const page = await fetchPage(startAfter);
    pages += 1;
    if (page.error !== undefined) return { items, pages, capped: false, error: page.error };
    if (!Array.isArray(page.items)) return { items, pages, capped: false, error: "the answer holds no list" };
    if (page.items.length === 0) return { items, pages, capped: false };
    items.push(...page.items);
    if (items.length >= cap) return { items: items.slice(0, cap), pages, capped: true };
    const next = cursorOf(page.items[page.items.length - 1]);
    const key = JSON.stringify(next);
    if (next === undefined || key === previous) return { items, pages, capped: false, error: `the cursor did not move (${key})` };
    previous = key;
    startAfter = next;
  }
}

/** Cursors of the paged queries, from each list item (schemas in contracts/schema). */
export const CURSORS = {
  services: (s) => s.service_id,
  prices: (p) => ({ denom: p.denom, tool: p.tool }),
  pending_changes: (c) => c.id,
  agents: (a) => a.address,
  authorisations: (a) => ({ denom: a.denom, service_id: a.service_id }),
  tabs: (t) => ({ denom: t.denom, service_id: t.service_id }),
  deliveries: (d) => d.seq,
  history: (h) => h.index,
  disputes: (d) => ({ denom: d.denom, seq: d.seq, service_id: d.service_id }),
  vault_hooks: (h) => h.id,
  rounds: (r) => r.id,
  lines: (l) => l.index,
  claims: (c) => c.index,
  positions: (p) => ({ did: p.did, service_id: p.service_id }),
  batches: (b) => b.id,
  write_downs: (w) => w.id,
  price_history: (p) => p.index,
  all_accounts: (a) => a,
  all_allowances: (a) => a.spender,
  list_voters: (v) => v.addr,
  list_proposals: (p) => p.id,
  list_votes: (v) => v.voter,
};

/**
 * The contracts the records name on `network`, grouped by deployment:
 * `{ tab, probe, rehearsal? }`, each `{ source, contracts: { name: { address,
 * recorded } } }`. Addresses named by more than one record are kept once.
 */
export function collectTargets(network, recordsDir = RECORDS) {
  const read = (file) => (existsSync(join(recordsDir, file)) ? JSON.parse(readFileSync(join(recordsDir, file), "utf8")) : undefined);
  const deployments = {};
  const seen = new Set();
  const add = (deployment, source, name, address, recorded = {}) => {
    if (typeof address !== "string" || !address.startsWith("me1") || seen.has(address)) return;
    seen.add(address);
    deployments[deployment] ??= { sources: [], contracts: {} };
    if (!deployments[deployment].sources.includes(source)) deployments[deployment].sources.push(source);
    deployments[deployment].contracts[name] = { address, recorded };
  };

  const contractsFile = `${network}-contracts.json`;
  const contracts = read(contractsFile);
  for (const [name, c] of Object.entries(contracts?.contracts ?? {})) {
    add("tab", contractsFile, name, c.address, { code_id: c.code_id ?? null, admin: c.admin ?? null, label: c.label ?? null });
  }
  // The vault's own records name the same addresses as the contracts record;
  // anything new there still joins the Tab set.
  for (const file of [`${network}-tab-vault.json`, `${network}-vault.json`]) {
    const record = read(file);
    if (!record) continue;
    if (typeof record.contract === "string") add("tab", file, "tab-vault", record.contract, { code_id: record.code_id ?? null, admin: record.admin ?? null, label: record.label ?? null });
    for (const [name, address] of Object.entries(record.contracts ?? {})) {
      if (typeof address === "string") add("tab", file, name.startsWith("tab-") ? name : `tab-${name}`, address);
    }
  }

  const probeFile = `${network}-probe.json`;
  const probe = read(probeFile);
  if (probe) {
    add("probe", probeFile, "tab-probe", probe.contract, { code_id: Number(probe.code_id) });
    for (const old of probe.superseded ?? []) add("probe", probeFile, `tab-probe-code-${old.code_id}`, old.contract, { code_id: Number(old.code_id) });
  }

  const rehearsalFile = `${network}-rehearsal-launch.json`;
  const rehearsal = read(rehearsalFile);
  for (const [name, address] of Object.entries(rehearsal?.contracts ?? {})) add("rehearsal", rehearsalFile, name, address);

  for (const d of Object.values(deployments)) d.sources.sort();
  return deployments;
}

/**
 * The ME IDs of tab-book's `OWNERS` map (`Map::new("own")`, keyed by the DID
 * string) among raw state keys in hex: cw-storage-plus writes a map key as the
 * namespace length in two bytes, the namespace, then the key. Sorted.
 */
export function ownerDidsFromKeys(hexKeys, namespace = "own") {
  const prefix = Buffer.from([0, namespace.length]).toString("hex") + Buffer.from(namespace, "utf8").toString("hex");
  return hexKeys
    .map((k) => k.toLowerCase())
    .filter((k) => k.startsWith(prefix) && k.length > prefix.length)
    .map((k) => Buffer.from(k.slice(prefix.length), "hex").toString("utf8"))
    .sort(compareDids);
}

/** Differences between what a record kept and what the chain says, as lines. */
export function recordMismatches(name, recorded, onChain) {
  const lines = [];
  for (const key of ["code_id", "admin", "label"]) {
    if (recorded[key] === undefined) continue;
    const want = key === "code_id" && recorded[key] !== null ? Number(recorded[key]) : recorded[key];
    if (want !== onChain[key]) lines.push(`${name}: record says ${key} ${JSON.stringify(want)}, chain says ${JSON.stringify(onChain[key])}`);
  }
  return lines;
}

// ---------------------------------------------------------------- chain reads

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

/** A reader of one network pinned to `height` (or the latest block until `pin` is called). */
export function chainReader(network, { pause = PAUSE_MS, attempts = 5 } = {}) {
  let height;
  let reads = 0;

  async function request(url, pinned) {
    for (let attempt = 1; ; attempt += 1) {
      await sleep(pause);
      reads += 1;
      try {
        const headers = pinned && height !== undefined ? { "x-cosmos-block-height": String(height) } : {};
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) });
        const text = await response.text();
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
        }
        // A public endpoint may balance over nodes a block or two apart: one
        // that has not reached the pinned height yet answers "height in the
        // future", which a retry outlives.
        const behind = /height in the future/i.test(String(body?.message ?? ""));
        const transient = behind || response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504 || (response.status >= 500 && body === undefined);
        if (transient) throw new Error(`HTTP ${response.status}`);
        return { status: response.status, body, text };
      } catch (err) {
        if (attempt >= attempts) return { status: 0, body: undefined, text: String(err.message ?? err) };
        await sleep(1_000 * attempt * attempt);
      }
    }
  }

  /** GET a REST path at the pinned height: `{ data }` or `{ error }`. */
  async function rest(path) {
    const { status, body, text } = await request(`${network.rest}${path}`, true);
    if (status === 200 && body !== undefined) return { data: body };
    const message = body?.message ?? text;
    return { error: status === 0 ? `unreachable: ${message}` : `HTTP ${status}: ${String(message).trim().slice(0, 400)}` };
  }

  return {
    get height() {
      return height;
    },
    get reads() {
      return reads;
    },
    pin(at) {
      height = at;
    },
    rest,
    /** The latest block (unpinned): `{ height, time }`. */
    async latest() {
      const { status, body, text } = await request(`${network.rest}/cosmos/base/tendermint/v1beta1/blocks/latest`, false);
      if (status !== 200) throw new Error(`latest block unreadable on ${network.name}: ${text.slice(0, 200)}`);
      return { height: Number(body.block.header.height), time: body.block.header.time, chainId: body.block.header.chain_id };
    },
    /** The block at `at`: `{ height, time, chainId }`. */
    async block(at) {
      const { status, body, text } = await request(`${network.rest}/cosmos/base/tendermint/v1beta1/blocks/${at}`, false);
      if (status !== 200) throw new Error(`block ${at} unreadable on ${network.name}: ${text.slice(0, 200)}`);
      return { height: Number(body.block.header.height), time: body.block.header.time, chainId: body.block.header.chain_id };
    },
    /** A smart query at the pinned height: `{ data }` or `{ error }`. */
    async smart(address, msg) {
      const answer = await rest(`/cosmwasm/wasm/v1/contract/${address}/smart/${encodeURIComponent(b64(JSON.stringify(msg)))}`);
      return answer.error !== undefined ? answer : { data: answer.data.data };
    },
    /** Every raw state key of a contract at the pinned height (hex), or `{ error }`. */
    async rawKeys(address) {
      const keys = [];
      let next;
      for (let page = 0; page < 200; page += 1) {
        const answer = await rest(`/cosmwasm/wasm/v1/contract/${address}/state?pagination.limit=1000${next ? `&pagination.key=${encodeURIComponent(next)}` : ""}`);
        if (answer.error !== undefined) return { error: answer.error };
        keys.push(...(answer.data.models ?? []).map((m) => String(m.key).toLowerCase()));
        next = answer.data.pagination?.next_key;
        if (!next) return { keys };
      }
      return { error: "more than 200 pages of raw state" };
    },
    /** Every transaction (RPC tx_search, ascending) matching `query`, at heights <= the pinned one. */
    async txSearch(query) {
      const full = `${query} AND tx.height<=${height}`;
      const txs = [];
      for (let page = 1; ; page += 1) {
        const url = `${network.rpc}/tx_search?query=${encodeURIComponent(JSON.stringify(full))}&page=${page}&per_page=100&order_by=${encodeURIComponent('"asc"')}`;
        const { status, body, text } = await request(url, false);
        if (status !== 200 || !body?.result) return { error: `tx_search failed: ${body?.error ? JSON.stringify(body.error) : text.slice(0, 200)}`, txs };
        txs.push(...body.result.txs);
        if (body.result.txs.length === 0 || txs.length >= Number(body.result.total_count)) return { txs, query: full };
      }
    },
  };
}

// ---------------------------------------------------------------- the walk

/** Walks one network and answers the snapshot object. */
export async function takeSnapshot(network, { height, recordsDir = RECORDS, log = () => {} } = {}) {
  const chain = chainReader(network);
  const latest = await chain.latest();
  if (latest.chainId !== network.chainId) throw new Error(`${network.name}: node serves ${latest.chainId}, expected ${network.chainId}`);
  // By default a block a few heights below the newest, so every node behind
  // the endpoint already holds it.
  const at = await chain.block(height ?? latest.height - SETTLE_BLOCKS);
  chain.pin(at.height);
  log(`${network.name}: reading at height ${at.height} (${at.time})`);

  const gaps = [];
  const mismatches = [];
  const gap = (where, query, error) => gaps.push({ where, query, error });

  /** One smart query; an error is kept in place and listed in gaps. */
  const one = async (where, address, msg) => {
    const answer = await chain.smart(address, msg);
    if (answer.error !== undefined) {
      gap(where, msg, answer.error);
      return { error: answer.error };
    }
    return answer.data;
  };

  /** A paged smart query: `build(startAfter, limit)` makes the message, `field` names the list. */
  const list = async (where, address, cursorName, field, build, { pageSize = TAB_PAGE, cap = LIST_CAP } = {}) => {
    let lastMsg;
    const result = await paginate(
      async (startAfter) => {
        lastMsg = build(startAfter, pageSize);
        const answer = await chain.smart(address, lastMsg);
        if (answer.error !== undefined) return { error: answer.error };
        return { items: answer.data?.[field] };
      },
      { cursorOf: CURSORS[cursorName], cap },
    );
    if (result.error !== undefined) gap(where, lastMsg, result.error);
    if (result.capped) gap(where, lastMsg, `capped at ${cap} items`);
    const out = { items: result.items, pages: result.pages };
    if (result.capped) out.capped = true;
    if (result.error !== undefined) out.error = result.error;
    return out;
  };

  /** A REST list paged with pagination.next_key. */
  const restList = async (where, path, field) => {
    const items = [];
    let key;
    for (let page = 0; page < 50; page += 1) {
      const sep = path.includes("?") ? "&" : "?";
      const answer = await chain.rest(`${path}${key ? `${sep}pagination.key=${encodeURIComponent(key)}` : ""}`);
      if (answer.error !== undefined) {
        gap(where, path, answer.error);
        return { items, error: answer.error };
      }
      items.push(...(answer.data[field] ?? []));
      key = answer.data.pagination?.next_key;
      if (!key) return { items };
    }
    gap(where, path, "capped at 50 pages");
    return { items, capped: true };
  };

  /** Contract info, code hash, cw2 version, history and balance of one address. */
  const describe = async (deployment, name, target) => {
    const where = `${deployment}/${name}`;
    const info = await chain.rest(`/cosmwasm/wasm/v1/contract/${target.address}`);
    if (info.error !== undefined) {
      gap(where, "contract info", info.error);
      return { address: target.address, error: info.error };
    }
    const ci = info.data.contract_info;
    const codeId = Number(ci.code_id);
    const code = await chain.rest(`/cosmwasm/wasm/v1/code/${codeId}`);
    const hash = code.error === undefined ? String(code.data?.code_info?.data_hash ?? "").toLowerCase() : null;
    if (code.error !== undefined) gap(where, `code ${codeId}`, code.error);
    const cw2 = await chain.rest(`/cosmwasm/wasm/v1/contract/${target.address}/raw/${encodeURIComponent(b64("contract_info"))}`);
    let version = null;
    if (cw2.error === undefined && cw2.data?.data) {
      try {
        version = JSON.parse(Buffer.from(cw2.data.data, "base64").toString("utf8"));
      } catch {
        version = { error: "cw2 contract_info is not JSON" };
      }
    }
    const history = await restList(where, `/cosmwasm/wasm/v1/contract/${target.address}/history`, "entries");
    const balances = await restList(where, `/cosmos/bank/v1beta1/balances/${target.address}`, "balances");
    const onChain = {
      address: target.address,
      code_id: codeId,
      code_sha256: hash,
      admin: ci.admin === "" ? null : ci.admin,
      label: ci.label,
      creator: ci.creator,
      created_height: ci.created ? Number(ci.created.block_height) : null,
      cw2: version,
      history: history.items.map((h) => ({ operation: h.operation, code_id: Number(h.code_id), height: h.updated ? Number(h.updated.block_height) : null })),
      balances: balances.items,
    };
    mismatches.push(...recordMismatches(where, target.recorded, onChain));
    return onChain;
  };

  const targets = collectTargets(network.name, recordsDir);
  const deployments = {};
  const counts = {};
  const discovery = {};

  for (const [deployment, group] of Object.entries(targets)) {
    log(`${network.name}: ${deployment} (${Object.keys(group.contracts).join(", ")})`);
    const out = { sources: group.sources, contracts: {} };
    for (const [name, target] of Object.entries(group.contracts)) out.contracts[name] = await describe(deployment, name, target);
    if (deployment !== "probe") {
      const walked = await walkTab(group.contracts, { deployment, one, list, chain, gap, log });
      for (const [name, state] of Object.entries(walked.state)) out.contracts[name].state = state;
      counts[deployment] = walked.counts;
      discovery[deployment] = walked.discovery;
    }
    deployments[deployment] = out;
  }

  return {
    format: FORMAT,
    about: "Read-only snapshot of every Tab contract the deploy records name on this network, all reads pinned to one block height; written by scripts/snapshot.mjs.",
    network: network.name,
    chain_id: at.chainId,
    height: at.height,
    block_time: at.time,
    captured_at: new Date().toISOString(),
    rest: network.rest,
    rpc: network.rpc,
    deployments,
    discovery,
    counts,
    record_mismatches: mismatches,
    gaps,
  };
}

/** Walks the state of one Tab deployment; answers `{ state, counts, discovery }`. */
async function walkTab(contracts, { deployment, one, list, chain, gap, log }) {
  const addr = (name) => contracts[name]?.address;
  const state = {};
  const counts = {};
  const discovery = {};
  const w = (name, what) => `${deployment}/${name} ${what}`;

  // tab-registry: the service list every other walk starts from.
  let serviceIds = [];
  if (addr("tab-registry")) {
    const a = addr("tab-registry");
    const s = { config: await one(w("tab-registry", "config"), a, { config: {} }) };
    s.services = await list(w("tab-registry", "services"), a, "services", "services", (start_after, limit) => ({ services: { start_after, limit } }));
    serviceIds = s.services.items.map((x) => x.service_id);
    s.prices = {};
    s.billing = {};
    for (const id of serviceIds) {
      const prices = await list(w("tab-registry", `prices ${id}`), a, "prices", "prices", (start_after, limit) => ({ prices: { service_id: id, start_after, limit } }));
      s.prices[id] = prices;
      const byDenom = {};
      for (const p of prices.items) (byDenom[p.denom] ??= []).push(p.tool);
      s.billing[id] = {};
      for (const denom of Object.keys(byDenom).sort()) {
        s.billing[id][denom] = await one(w("tab-registry", `billing ${id} ${denom}`), a, { billing: { service_id: id, denom, tools: byDenom[denom].sort() } });
      }
    }
    s.pending_changes = await list(w("tab-registry", "pending_changes"), a, "pending_changes", "changes", (start_after, limit) => ({ pending_changes: { start_after, limit } }));
    state["tab-registry"] = s;
    counts.services = serviceIds.length;
    counts.pending_changes = s.pending_changes.items.length;
    log(`  registry: ${serviceIds.length} services`);
  }

  // tab-book config gives the credit denoms the other walks use.
  const book = addr("tab-book");
  const bookState = {};
  let denoms = [];
  if (book) {
    bookState.config = await one(w("tab-book", "config"), book, { config: {} });
    denoms = (bookState.config?.credit ?? []).map((c) => c.denom).sort();
  }

  // tab-bond: a ledger per service and the free Bond per denom.
  if (addr("tab-bond")) {
    const a = addr("tab-bond");
    const s = { config: await one(w("tab-bond", "config"), a, { config: {} }), ledgers: {}, free: {} };
    for (const id of serviceIds) {
      s.ledgers[id] = await one(w("tab-bond", `ledger ${id}`), a, { ledger: { service_id: id } });
      s.free[id] = {};
      for (const denom of denoms) s.free[id][denom] = await one(w("tab-bond", `free ${id} ${denom}`), a, { free: { service_id: id, denom } });
    }
    state["tab-bond"] = s;
    counts.bond_ledgers = Object.keys(s.ledgers).length;
    counts.bond_positions = Object.values(s.ledgers).reduce((n, l) => n + (Array.isArray(l?.positions) ? l.positions.length : 0), 0);
  }

  // tab-rounds: every round with its approvals, lines and Merkle claim states.
  const candidateDids = new Map();
  const candidate = (did, from) => {
    if (typeof did !== "string" || did === "" || did === "none") return;
    if (!candidateDids.has(did)) candidateDids.set(did, new Set());
    candidateDids.get(did).add(from);
  };
  for (const id of serviceIds) {
    const info = state["tab-registry"].services.items.find((x) => x.service_id === id);
    candidate(info?.owner_did, "registry service owner");
  }
  if (addr("tab-rounds")) {
    const a = addr("tab-rounds");
    const s = { config: await one(w("tab-rounds", "config"), a, { config: {} }) };
    const rounds = await list(w("tab-rounds", "rounds"), a, "rounds", "rounds", (start_after, limit) => ({ rounds: { start_after, limit } }));
    s.rounds = { pages: rounds.pages, items: [] };
    if (rounds.capped) s.rounds.capped = true;
    if (rounds.error) s.rounds.error = rounds.error;
    let lines = 0;
    let claims = 0;
    for (const round of rounds.items) {
      candidate(round.creator_did, "round creator");
      for (const approver of round.approvers ?? []) candidate(approver.did, "round approver");
      const entry = { round };
      entry.approvals = await one(w("tab-rounds", `approvals ${round.id}`), a, { approvals: { round_id: round.id } });
      entry.lines = await list(w("tab-rounds", `lines ${round.id}`), a, "lines", "lines", (start_after, limit) => ({ lines: { round_id: round.id, start_after, limit } }));
      for (const line of entry.lines.items) candidate(line.did, "round payee");
      lines += entry.lines.items.length;
      if (round.mode === "merkle") {
        // `claims` lists only the leaves a claim settled; `claim_state` answers
        // every leaf (pending when nothing was recorded for it).
        entry.claims = await list(w("tab-rounds", `claims ${round.id}`), a, "claims", "claims", (start_after, limit) => ({ claims: { round_id: round.id, start_after, limit } }));
        claims += entry.claims.items.length;
        entry.claim_states = [];
        const leaves = Math.min(Number(round.line_count ?? 0), LIST_CAP);
        if (Number(round.line_count ?? 0) > LIST_CAP) gap(w("tab-rounds", `claim_state ${round.id}`), "claim_state", `capped at ${LIST_CAP} leaves`);
        for (let index = 0; index < leaves; index += 1) {
          entry.claim_states.push(await one(w("tab-rounds", `claim_state ${round.id} ${index}`), a, { claim_state: { round_id: round.id, index } }));
        }
      }
      s.rounds.items.push(entry);
    }
    state["tab-rounds"] = s;
    counts.rounds = rounds.items.length;
    counts.round_lines = lines;
    counts.merkle_claims = claims;
    log(`  rounds: ${rounds.items.length} rounds, ${lines} lines`);
  }

  // tab-vault: global lists first, so their ME IDs join the candidates.
  const vault = addr("tab-vault");
  let vaultState;
  if (vault) {
    const v = { config: await one(w("tab-vault", "config"), vault, { config: {} }) };
    v.pool = await one(w("tab-vault", "pool"), vault, { pool: {} });
    v.token_info = await one(w("tab-vault", "token_info"), vault, { token_info: {} });
    v.positions = await list(w("tab-vault", "positions"), vault, "positions", "positions", (start_after, limit) => ({ positions: { start_after, limit } }));
    for (const p of v.positions.items) candidate(p.did, "vault position");
    v.batches = await list(w("tab-vault", "batches"), vault, "batches", "batches", (start_after, limit) => ({ batches: { start_after, limit } }));
    v.write_downs = await list(w("tab-vault", "write_downs"), vault, "write_downs", "write_downs", (start_after, limit) => ({ write_downs: { start_after, limit } }));
    v.price_history = await list(w("tab-vault", "price_history"), vault, "price_history", "points", (start_after, limit) => ({ price_history: { start_after, limit } }));
    v.accounts = await list(w("tab-vault", "all_accounts"), vault, "all_accounts", "accounts", (start_after, limit) => ({ all_accounts: { start_after, limit } }));
    v.by_account = {};
    for (const address of [...v.accounts.items].sort()) {
      const entry = {
        balance: await one(w("tab-vault", `balance ${address}`), vault, { balance: { address } }),
        lender: await one(w("tab-vault", `lender ${address}`), vault, { lender: { address } }),
        allowances: await list(w("tab-vault", `all_allowances ${address}`), vault, "all_allowances", "allowances", (start_after, limit) => ({ all_allowances: { owner: address, start_after, limit } })),
        recoveries: {},
      };
      for (const wd of v.write_downs.items) {
        entry.recoveries[String(wd.id)] = await one(w("tab-vault", `recovery ${address} ${wd.id}`), vault, { recovery: { address, write_down_id: wd.id } });
      }
      v.by_account[address] = entry;
    }
    const vaultServices = [...new Set([...serviceIds, ...v.positions.items.map((p) => p.service_id)])].sort();
    v.services = {};
    for (const id of vaultServices) {
      v.services[id] = { exposure: await one(w("tab-vault", `service ${id}`), vault, { service: { service_id: id } }), required_bond: {} };
      for (const denom of denoms) v.services[id].required_bond[denom] = await one(w("tab-vault", `required_bond ${id} ${denom}`), vault, { required_bond: { service_id: id, denom } });
    }
    vaultState = v;
    counts.vault_positions = v.positions.items.length;
    counts.vault_accounts = v.accounts.items.length;
    counts.vault_batches = v.batches.items.length;
    counts.vault_write_downs = v.write_downs.items.length;
    counts.vault_price_points = v.price_history.items.length;
  }

  // tab-book: owners from the chain's event index, then everything per owner.
  if (book) {
    bookState.vault_hooks = await list(w("tab-book", "vault_hooks"), book, "vault_hooks", "hooks", (start_after, limit) => ({ vault_hooks: { start_after, limit } }));
    for (const h of bookState.vault_hooks.items) candidate(h.did, "vault hook");
    bookState.service_stats = {};
    for (const id of serviceIds) bookState.service_stats[id] = await one(w("tab-book", `service_stats ${id}`), book, { service_stats: { service_id: id } });

    const search = await chain.txSearch(`wasm-tab_owner_registered._contract_address='${book}'`);
    if (search.error) gap(w("tab-book", "owner discovery"), "tx_search wasm-tab_owner_registered", search.error);
    const registered = new Set();
    for (const tx of search.txs) {
      for (const event of tx.tx_result?.events ?? []) {
        if (event.type !== "wasm-tab_owner_registered") continue;
        const attrs = Object.fromEntries(event.attributes.map((x) => [x.key, x.value]));
        if (attrs._contract_address === book && attrs.did) registered.add(attrs.did);
      }
    }
    for (const did of registered) candidate(did, "tab_owner_registered event");
    // A check that does not lean on the transaction index: the owner keys in
    // the book's raw state at the same height (tab-book state.rs: OWNERS).
    const raw = await chain.rawKeys(book);
    let stored = null;
    if (raw.error !== undefined) gap(w("tab-book", "owner keys in raw state"), "contract state", raw.error);
    else {
      stored = ownerDidsFromKeys(raw.keys);
      for (const did of stored) candidate(did, "owner key in raw state");
    }
    discovery.owners = {
      method: "RPC tx_search for wasm-tab_owner_registered events of tab-book at heights <= the snapshot height, checked against the owner keys in the book's raw state at the same height, plus ME IDs named by registry services, rounds, vault positions and vault hooks",
      query: search.query ?? null,
      registration_txs: search.txs.length,
      registered_dids: [...registered].sort(compareDids),
      raw_state_entries: raw.error === undefined ? raw.keys.length : null,
      raw_state_owner_dids: stored,
      events_match_state: stored === null ? null : JSON.stringify([...registered].sort(compareDids)) === JSON.stringify(stored),
    };
    if (discovery.owners.events_match_state === false) gap(w("tab-book", "owner discovery"), "events vs raw state", "the owner events and the owner keys in raw state differ");

    const owners = {};
    const notOwners = [];
    let agents = 0;
    let authorisations = 0;
    let tabs = 0;
    let deliveries = 0;
    let disputes = 0;
    let history = 0;
    for (const did of [...candidateDids.keys()].sort(compareDids)) {
      const ownerAnswer = await chain.smart(book, { owner: { did } });
      if (ownerAnswer.error !== undefined) {
        if (registered.has(did)) gap(w("tab-book", `owner ${did}`), { owner: { did } }, ownerAnswer.error);
        else {
          notOwners.push({ did, seen_as: [...candidateDids.get(did)].sort(), answer: ownerAnswer.error });
          continue;
        }
      }
      const o = { owner: ownerAnswer.error !== undefined ? { error: ownerAnswer.error } : ownerAnswer.data };
      const agentList = await list(w("tab-book", `agents ${did}`), book, "agents", "agents", (start_after, limit) => ({ agents: { did, start_after, limit } }));
      o.agents = { pages: agentList.pages, items: [] };
      if (agentList.capped) o.agents.capped = true;
      if (agentList.error) o.agents.error = agentList.error;
      for (const info of agentList.items) {
        const agent = info.address;
        const entry = { agent: info };
        entry.authorisations = await list(w("tab-book", `authorisations ${agent}`), book, "authorisations", "authorisations", (start_after, limit) => ({ authorisations: { agent, start_after, limit } }));
        entry.delegates = await one(w("tab-book", `delegates ${agent}`), book, { delegates: { agent } });
        entry.nonces = {};
        for (const id of [...new Set(entry.authorisations.items.map((x) => x.service_id))].sort()) {
          entry.nonces[id] = await one(w("tab-book", `nonce ${agent} ${id}`), book, { nonce: { agent, service_id: id } });
        }
        authorisations += entry.authorisations.items.length;
        o.agents.items.push(entry);
      }
      agents += agentList.items.length;
      const tabList = await list(w("tab-book", `tabs ${did}`), book, "tabs", "tabs", (start_after, limit) => ({ tabs: { did, start_after, limit } }));
      o.tabs = { pages: tabList.pages, items: [] };
      if (tabList.capped) o.tabs.capped = true;
      if (tabList.error) o.tabs.error = tabList.error;
      for (const tab of tabList.items) {
        const d = await list(w("tab-book", `deliveries ${did} ${tab.service_id} ${tab.denom}`), book, "deliveries", "deliveries", (start_after, limit) => ({
          deliveries: { did, service_id: tab.service_id, denom: tab.denom, start_after, limit },
        }));
        deliveries += d.items.length;
        o.tabs.items.push({ tab, deliveries: d });
      }
      tabs += tabList.items.length;
      o.disputes = await list(w("tab-book", `disputes ${did}`), book, "disputes", "disputes", (start_after, limit) => ({ disputes: { did, start_after, limit } }));
      disputes += o.disputes.items.length;
      o.credit = {};
      for (const denom of denoms) {
        const c = {
          credit_limit: await one(w("tab-book", `credit_limit ${did} ${denom}`), book, { credit_limit: { did, denom } }),
          headroom: await one(w("tab-book", `headroom ${did} ${denom}`), book, { headroom: { did, denom } }),
          history: await list(w("tab-book", `history ${did} ${denom}`), book, "history", "records", (start_after, limit) => ({ history: { did, denom, start_after, limit } })),
        };
        history += c.history.items.length;
        o.credit[denom] = c;
      }
      owners[did] = o;
    }
    bookState.owners = owners;
    discovery.not_owners = notOwners;
    state["tab-book"] = bookState;
    Object.assign(counts, { owners: Object.keys(owners).length, agents, authorisations, tabs, deliveries, disputes, history_records: history, vault_hooks: bookState.vault_hooks.items.length });
    log(`  book: ${Object.keys(owners).length} owners, ${agents} agents, ${tabs} tabs, ${deliveries} deliveries, ${disputes} disputes`);
  }

  // tab-vault exposure per ME ID: owners and position holders.
  if (vaultState) {
    vaultState.dids = {};
    const dids = new Set([...Object.keys(bookState.owners ?? {}), ...vaultState.positions.items.map((p) => p.did)]);
    for (const did of [...dids].sort(compareDids)) vaultState.dids[did] = await one(w("tab-vault", `did ${did}`), vault, { did: { did } });
    state["tab-vault"] = vaultState;
  }

  // curation: the cw3 multisig's threshold, voters, proposals and votes.
  if (addr("curation")) {
    const a = addr("curation");
    const s = { threshold: await one(w("curation", "threshold"), a, { threshold: {} }) };
    s.voters = await list(w("curation", "list_voters"), a, "list_voters", "voters", (start_after, limit) => ({ list_voters: { start_after, limit } }), { pageSize: CW3_PAGE });
    const proposals = await list(w("curation", "list_proposals"), a, "list_proposals", "proposals", (start_after, limit) => ({ list_proposals: { start_after, limit } }), { pageSize: CW3_PAGE });
    s.proposals = { pages: proposals.pages, items: [] };
    if (proposals.capped) s.proposals.capped = true;
    if (proposals.error) s.proposals.error = proposals.error;
    let votes = 0;
    for (const proposal of proposals.items) {
      const v = await list(w("curation", `list_votes ${proposal.id}`), a, "list_votes", "votes", (start_after, limit) => ({ list_votes: { proposal_id: proposal.id, start_after, limit } }), { pageSize: CW3_PAGE });
      votes += v.items.length;
      s.proposals.items.push({ proposal, votes: v });
    }
    state.curation = s;
    Object.assign(counts, { curation_voters: s.voters.items.length, curation_proposals: proposals.items.length, curation_votes: votes });
  }

  return { state, counts, discovery };
}

// ---------------------------------------------------------------- command line

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const value = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const names = value("--network") ? [value("--network")] : ["testnet", "mainnet"];
  for (const name of names) {
    if (!NETWORKS[name]) {
      console.error(`error: unknown network ${JSON.stringify(name)} (testnet or mainnet)`);
      process.exit(1);
    }
  }
  const heightArg = value("--height");
  if (heightArg !== undefined && (!/^\d+$/.test(heightArg) || names.length !== 1)) {
    console.error("error: --height takes a block number and needs --network");
    process.exit(1);
  }
  const outDir = resolve(value("--out") ?? SNAPSHOTS);
  mkdirSync(outDir, { recursive: true });
  let failed = false;
  for (const name of names) {
    try {
      const snapshot = await takeSnapshot(NETWORKS[name], { height: heightArg === undefined ? undefined : Number(heightArg), log: (line) => console.log(line) });
      const file = join(outDir, snapshotName(name, snapshot.block_time));
      const text = serialize(snapshot);
      writeFileSync(file, text);
      console.log(`${name}: wrote ${file} (${text.length} bytes, height ${snapshot.height}, ${snapshot.gaps.length} gap(s), ${snapshot.record_mismatches.length} record mismatch(es))`);
      for (const [deployment, counts] of Object.entries(snapshot.counts)) console.log(`  ${deployment}: ${JSON.stringify(counts)}`);
      for (const g of snapshot.gaps) console.log(`  gap ${g.where}: ${g.error}`);
      for (const m of snapshot.record_mismatches) console.log(`  record mismatch ${m}`);
    } catch (err) {
      failed = true;
      console.error(`${name}: snapshot failed: ${err.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
