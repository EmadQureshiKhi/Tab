#!/usr/bin/env node
// A Merkle-mode payout round on testnet, with the deployed tab-rounds. The
// tree's version is the one the contract's `config.tree_versions` offers
// (version 2 from tab-rounds 0.4.0, version 1 before), or the version an
// earlier run recorded, never the network's name.
//
//   node scripts/merkle-round-testnet.mjs [--indexer <url>] [--no-publish]
//
// The lines stay off chain: the round holds one Merkle root, approvers approve
// the tree split hash, and each payee's leaf is claimed with its proof, the
// payee's ME ID read again at claim. Steps, each recorded in
// deploy/records/testnet-merkle-round.json and never sent twice:
//  1. ME ID reads (REST) of the payees: owner-b, approver-3 and services (KYC
//     level 2) and payee-1 (KYC level 1), all roster keys in region me_earth.
//  2. owner-a (an active ME ID) creates a Merkle-mode round in region
//     me_earth with min_kyc 2 and a pool of 0.005 MEC, approvers 1 and 2,
//     quorum 2, approve_by 15 minutes ahead and pay_by 60 seconds
//     after it (the shortest pay window the contract allows), then proposes
//     a split.
//  3. The tree is built with `buildMerkleTree` of @tabai/shared over four
//     lines of 0.001 MEC (payee-1's leaf is included on purpose: level 1 is
//     below the round's min_kyc), and owner-a seals its root, line count and
//     total (`seal_tree`, with its version and top hash for a version 2
//     tree); the sealed split hash must equal the one the builder computed.
//  4. The tree document is published to the hosted indexer
//     (`POST /rounds/:id/tree`), which stores it only if it rebuilds to the
//     sealed root; one payee's leaf and proof are read back from it.
//  5. approver-1 approves; approver-2 approves (quorum) and claims all four
//     leaves with their proofs in the same transaction, so the hosted keeper
//     cannot claim them first: three leaves are paid and payee-1's is skipped
//     for `kyc`. Balances are compared at the heights before and after.
//  6. payee-1's leaf cannot become payable here: raising an ME ID from KYC
//     level 1 to 2 goes through the testnet faucet's captcha, so it is left
//     skipped and the record says why.
//  7. After pay_by, close_round returns the skipped leaf and the rest of the
//     pool to owner-a (if the hosted keeper closed it first, its transaction
//     is found by RPC tx_search and recorded with its signer).
// Needs deploy/node_modules and a build of packages/shared; keys come from
// keys/testnet (never printed). Sends nothing to any address outside the roster.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("merkle round: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const SHARED = join(REPO, "packages/shared/dist/index.js");
if (!existsSync(SHARED)) {
  console.error("merkle round: run `pnpm --filter @tabai/shared build` first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, eventsOf, chainSeconds } = await deployLib("kit.mjs");
const { buildMerkleTree, claimInput, preferredTreeVersion, sealTreeMessage, treeDocument, readTreeDocument, treeMatchesRound } = await import(
  pathToFileURL(SHARED).href
);

const network = NETWORKS.testnet;
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const INDEXER = option("--indexer", "https://tab-indexer-636748575515.asia-southeast1.run.app");
const DENOM = "umec";
const KYC = { KYC_LEVEL_NONE: 0, KYC_LEVEL_ONE: 1, KYC_LEVEL_TWO: 2, KYC_LEVEL_THREE: 3, KYC_LEVEL_FOUR: 4, KYC_LEVEL_FIVE: 5 };
const REGION = "me_earth";
const MIN_KYC = 2;
const POOL = 500_000n; // 0.005 MEC
const LINE = 100_000n; // 0.001 MEC per leaf
const APPROVE_WINDOW_SECS = 900;
const PAY_WINDOW_SECS = 60; // the contract's floor
const PAYEES = ["owner-b", "payee-1", "approver-3", "services"];

function die(message) {
  console.error(`\nmerkle round FAILED: ${message}`);
  process.exit(1);
}
function check(condition, what, detail = "") {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
}
const step = (title) => console.log(`\n== ${title}`);

/** A REST read, tried again on a dropped connection or a server error. */
async function read(path, headers = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${network.rest}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      if (response.status >= 500 && attempt < 5 && !/code 111/.test(text)) throw new Error(`HTTP ${response.status}`);
      return { status: response.status, body };
    } catch (err) {
      if (attempt >= 5) throw err;
      await sleep(2_000 * attempt);
    }
  }
}
async function smart(contract, query) {
  const encoded = Buffer.from(JSON.stringify(query)).toString("base64");
  const { status, body } = await read(`/cosmwasm/wasm/v1/contract/${contract}/smart/${encoded}`);
  if (status !== 200) throw new Error(`query ${JSON.stringify(query)}: HTTP ${status} ${JSON.stringify(body)}`);
  return body.data;
}
/** An address's umec balance at a block height. */
async function balanceAt(address, height) {
  const { status, body } = await read(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${DENOM}`, { "x-cosmos-block-height": String(height) });
  if (status !== 200) throw new Error(`balance of ${address} at ${height}: HTTP ${status} ${JSON.stringify(body)}`);
  return BigInt(body.balance?.amount ?? "0");
}
/** Whether `address` signed a transaction in block `height` (RPC tx_search). */
async function signedIn(address, height) {
  const query = encodeURIComponent(`"message.sender='${address}' AND tx.height=${height}"`);
  const response = await fetch(`${network.rpc}/tx_search?query=${query}&per_page=5`, { signal: AbortSignal.timeout(30_000) });
  return Number((await response.json()).result?.total_count ?? 0) > 0;
}
async function meId(address) {
  const { status, body } = await read(`/metaearth/did/did?address=${address}`);
  if (status === 200 && body?.info) {
    return { found: true, did: body.info.did, active: body.info.status === "DID_STATUS_ACTIVE", kyc: KYC[body.info.kycLevel] ?? -1, region: body.info.regionId };
  }
  if (/code 111/.test(JSON.stringify(body))) return { found: false };
  throw new Error(`ME ID read for ${address} failed: HTTP ${status} ${JSON.stringify(body)}`);
}
/** A JSON request to the indexer: { status, body }. */
async function indexer(method, path, payload) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${INDEXER}${path}`, {
        method,
        headers: payload === undefined ? {} : { "content-type": "application/json" },
        body: payload === undefined ? undefined : payload,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: response.status, body };
    } catch (err) {
      if (attempt >= 5) throw err;
      await sleep(2_000 * attempt);
    }
  }
}

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const ROUNDS = deployment.contracts["tab-rounds"].address;
const roster = JSON.parse(readFileSync(join(network.keysDir, "roster.json"), "utf8"));
const rosterAddress = Object.fromEntries(roster.map((r) => [r.role, r.address]));

const record = new Record(join(RECORDS_DIR, "testnet-merkle-round.json"), {
  network: "testnet",
  chain_id: network.chainId,
  what: "A Merkle-mode payout round on testnet with tab-rounds 0.3.0: the tree built with @tabai/shared, its root sealed, the tree published to the hosted indexer, approved by two approvers, every leaf claimed with its proof in one batch (one leaf skipped for KYC level), and the round closed after pay_by (scripts/merkle-round-testnet.mjs)",
});
const { data } = record;
data.rounds_contract = ROUNDS;
const run = await new Run(network, record).init();
const exec = (label, signer, msgs) => run.send(label, signer, msgs);
const roundMsg = (signer, msg, funds = []) => executeMsg(signer.address, ROUNDS, msg, funds);
/** The events of a recorded transaction, from the result or read back by hash. */
async function eventsFor(label, result) {
  if (result) return result.events;
  const { status, body } = await read(`/cosmos/tx/v1beta1/txs/${data.txs[label].hash}`);
  if (status !== 200) throw new Error(`${label}: tx read HTTP ${status}`);
  return body.tx_response.events.map((e) => ({ type: e.type, attributes: e.attributes }));
}

// ---------------------------------------------------------------- 0. the contract

step("tab-rounds on testnet");
{
  const info = await read(`/cosmwasm/wasm/v1/contract/${ROUNDS}`);
  const codeId = Number(info.body?.contract_info?.code_id);
  const key = Buffer.from("contract_info").toString("base64");
  const raw = await read(`/cosmwasm/wasm/v1/contract/${ROUNDS}/raw/${encodeURIComponent(key)}`);
  const cw2 = JSON.parse(Buffer.from(raw.body.data, "base64").toString("utf8"));
  check(codeId === deployment.codes["tab-rounds"].code_id, `tab-rounds runs code ${codeId}, as testnet-contracts.json records`);
  check(cw2.contract === "tab-rounds" && cw2.version === "0.3.0", `cw2 says ${cw2.contract} ${cw2.version}`);
  data.contract_at_run ??= { code_id: codeId, sha256: deployment.codes["tab-rounds"].sha256, cw2 };
  record.save();
}

// ---------------------------------------------------------------- 1. who

step("ME IDs of the creator, approvers and payees");
const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));
const approvers = await Promise.all([1, 2].map((n) => signerFromFile(network, join(network.keysDir, `approver-${n}.mnemonic`))));
check(owner.address === rosterAddress["owner-a"] && approvers.every((a, i) => a.address === rosterAddress[`approver-${i + 1}`]), "owner-a and approvers 1 and 2 are the roster's keys");
if (data.payees === undefined) {
  const payees = [];
  for (const role of PAYEES) {
    const address = rosterAddress[role];
    if (!address) die(`no roster address for ${role}`);
    const id = await meId(address);
    check(id.found && id.active && id.region === REGION, `${role} ${address} holds an active ME ID in ${REGION} (KYC level ${id.kyc})`);
    payees.push({ role, address, did: id.did, kyc: id.kyc, region: id.region, read_at: new Date().toISOString() });
  }
  check(payees.filter((p) => p.kyc >= MIN_KYC).length === 3 && payees.find((p) => p.role === "payee-1").kyc < MIN_KYC, `three payees at KYC level ${MIN_KYC} or more, payee-1 below it`);
  data.payees = payees;
  record.save();
}
for (const signer of [owner, ...approvers]) {
  const have = BigInt((await owner.client.getBalance(signer.address, DENOM)).amount);
  check(have >= (signer === owner ? POOL + 200_000n : 100_000n), `${signer.address} holds ${have} umec, enough for its part`);
}

// ---------------------------------------------------------------- 2. the round

step("owner-a creates a Merkle-mode round and proposes a split");
if (data.round_id === undefined) {
  const now = await chainSeconds(network);
  const msg = {
    create_round: {
      region: REGION,
      min_kyc: MIN_KYC,
      mode: "merkle",
      denom: DENOM,
      approvers: approvers.map((a) => a.address),
      quorum: 2,
      approve_by: now + APPROVE_WINDOW_SECS,
      pay_by: now + APPROVE_WINDOW_SECS + PAY_WINDOW_SECS,
      refund_to: owner.address,
      title: "Merkle round on testnet",
      purpose_hash: createHash("sha256").update("Tab Merkle-mode round on testnet: four roster payees, one below min_kyc").digest("hex"),
    },
  };
  const created = await exec("create the Merkle round (owner-a)", owner, [roundMsg(owner, msg, [{ denom: DENOM, amount: String(POOL) }])]);
  const events = await eventsFor("create the Merkle round (owner-a)", created);
  const roundId = Number(eventsOf(events, "wasm-tab_round_created")[0]?.round_id);
  check(Number.isSafeInteger(roundId), `round ${roundId} created`);
  check(eventsOf(events, "wasm-tab_round_mode")[0]?.mode === "merkle", "tab_round_mode says merkle");
  data.round_id = roundId;
  data.create_msg = msg.create_round;
  record.save();
}
const roundId = data.round_id;
const roundNow = async () => (await smart(ROUNDS, { round: { round_id: roundId } })).round;
{
  const round = await roundNow();
  check(round.mode === "merkle" && round.region === REGION && round.min_kyc === MIN_KYC && round.pool === String(POOL), `round ${roundId}: mode ${round.mode}, region ${round.region}, min_kyc ${round.min_kyc}, pool ${round.pool}`);
  check(round.pay_by - round.approve_by === PAY_WINDOW_SECS, `pay window ${round.pay_by - round.approve_by} s (approve_by ${round.approve_by}, pay_by ${round.pay_by})`);
}
await exec("propose the split (owner-a)", owner, [
  roundMsg(owner, {
    propose_split: {
      round_id: roundId,
      records_hash: createHash("sha256").update(`records of round ${roundId}`).digest("hex"),
      draft_hash: createHash("sha256").update(`draft of round ${roundId}`).digest("hex"),
    },
  }),
]);

// ---------------------------------------------------------------- 3. the tree

step("the tree, built with @tabai/shared, and its root sealed");
const splitVersion = data.split_version ?? (await roundNow()).split_version;
data.split_version = splitVersion;
const lines = data.payees.map((p) => ({
  address: p.address,
  did: p.did,
  amount: String(LINE),
  note_hash: createHash("sha256").update(`round ${roundId}: ${p.role}`).digest("hex"),
}));
// A run recorded before tree versions sealed version 1; a new run asks the contract.
const treeVersion = data.tree === undefined ? preferredTreeVersion(await smart(ROUNDS, { config: {} })) : (data.tree.tree_version ?? 1);
const built = buildMerkleTree({ roundId, splitVersion, lines, version: treeVersion });
if (!built.ok) die(`buildMerkleTree: ${built.error.message}`);
const tree = built.value;
console.log(`  version ${tree.version} tree: root ${tree.rootHex}, ${tree.lineCount} lines, total ${tree.total}, split hash ${tree.splitHashHex}`);
data.tree = {
  ...(tree.version === 1 ? {} : { tree_version: tree.version, top_hash: tree.topHex }),
  root: tree.rootHex,
  line_count: tree.lineCount,
  total: tree.total.toString(),
  split_hash: tree.splitHashHex,
  depth: tree.levels.length - 1,
  document: treeDocument(tree),
};
record.save();
const sealed = await exec("seal the tree (owner-a)", owner, [roundMsg(owner, sealTreeMessage(tree))]);
{
  const event = eventsOf(await eventsFor("seal the tree (owner-a)", sealed), "wasm-tab_tree_sealed")[0];
  check(event?.split_hash === tree.splitHashHex, `tab_tree_sealed split_hash equals the builder's (${event?.split_hash})`);
  const round = await roundNow();
  check(treeMatchesRound(tree, round), `round ${roundId} holds the tree: root ${round.root}, ${round.line_count} lines, total ${round.total}, status ${round.status}`);
}

// ---------------------------------------------------------------- 4. publish

step(`the tree published to the indexer at ${INDEXER}`);
if (args.includes("--no-publish")) {
  data.publish ??= { skipped: true, why: "--no-publish" };
} else if (data.publish?.stored_or_present !== true) {
  const body = JSON.stringify(treeDocument(tree));
  let answer;
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    answer = await indexer("POST", `/rounds/${roundId}/tree`, body);
    if (answer.status === 201 || answer.status === 200) break;
    if (answer.body?.error?.code !== "ROUND_NOT_SEALED" && answer.body?.error?.code !== "ROUND_NOT_FOUND") break;
    await sleep(6_000);
  }
  check(answer.status === 201 || answer.status === 200, `POST /rounds/${roundId}/tree answered ${answer.status}`, JSON.stringify(answer.body));
  const leaf = await indexer("GET", `/rounds/${roundId}/claims/${data.payees[0].address}`);
  const served = await indexer("GET", `/rounds/${roundId}/tree`);
  const reread = readTreeDocument(served.body);
  check(reread.ok && reread.value.rootHex === tree.rootHex, "GET /rounds/:id/tree serves a document that rebuilds to the sealed root");
  const expected = claimInput(tree, 0);
  const servedProof = leaf.body?.claim?.proof ?? leaf.body?.proof;
  check(leaf.status === 200 && JSON.stringify(servedProof) === JSON.stringify(expected.proof), `GET /rounds/${roundId}/claims/<owner-b> serves leaf 0 with the builder's proof`, JSON.stringify(leaf.body));
  data.publish = { indexer: INDEXER, status: answer.status, answer: answer.body, leaf_read: { address: data.payees[0].address, status: leaf.status }, stored_or_present: true, at: new Date().toISOString() };
  record.save();
}

// ---------------------------------------------------------------- 5. approve and claim

step("two approvals; the second reaches quorum and claims every leaf in the same transaction");
const [first, second] = approvers;
await exec("approve the tree (approver-1)", first, [roundMsg(first, { approve_split: { round_id: roundId, split_hash: tree.splitHashHex } })]);
const claims = data.payees.map((_, index) => claimInput(tree, index));
const claimLabel = "approve the tree (approver-2, quorum) and claim all four leaves with proofs";
const claimed = await exec(claimLabel, second, [
  roundMsg(second, { approve_split: { round_id: roundId, split_hash: tree.splitHashHex } }),
  roundMsg(second, { claim: { round_id: roundId, claims } }),
]);
{
  const events = await eventsFor(claimLabel, claimed);
  const approved = eventsOf(events, "wasm-tab_split_approved");
  check(approved.length === 1 && approved[0].quorum_reached === "true", "approver-2's approval reaches quorum");
  const paid = eventsOf(events, "wasm-tab_line_paid");
  const skipped = eventsOf(events, "wasm-tab_line_skipped");
  const summary = eventsOf(events, "wasm-tab_round_claimed")[0];
  const payee1 = data.payees.findIndex((p) => p.role === "payee-1");
  check(paid.length === 3 && paid.every((e) => Number(e.index) !== payee1 && e.amount === String(LINE)), `three leaves paid (${paid.map((e) => e.index).join(", ")})`);
  check(skipped.length === 1 && Number(skipped[0].index) === payee1 && skipped[0].reason === "kyc", `payee-1's leaf ${payee1} skipped for ${skipped[0]?.reason}`);
  check(summary?.paid_count === "3" && summary?.skipped_count === "1" && summary?.processed === "4" && summary?.done === "true", "tab_round_claimed: 3 paid, 1 skipped, 4 processed, done");
  const height = data.txs[claimLabel].height;
  data.claim = { claims: claims.map(({ index, address, proof }) => ({ index, address, proof })), events: { paid, skipped, claimed: summary }, height };
  data.balances ??= {};
  for (const p of data.payees) {
    const before = await balanceAt(p.address, height - 1);
    const after = await balanceAt(p.address, height);
    data.balances[p.role] = { before: String(before), after: String(after), height };
    const want = p.role === "payee-1" ? 0n : LINE;
    // Other runs sign with the same roster keys: a payee's own transaction in the same block changes its balance too.
    if (after - before !== want && (await signedIn(p.address, height))) {
      data.balances[p.role].note = "the payee signed its own transaction in the same block, so the block's balance change is not the payout alone";
      console.log(`  note ${p.role}: changed by ${after - before} umec in block ${height}, which also holds its own transaction; tab_line_paid is the evidence`);
      continue;
    }
    check(after - before === want, `${p.role} received ${after - before} umec in block ${height}`);
  }
  const states = (await smart(ROUNDS, { claims: { round_id: roundId } })).claims;
  data.claim.states = states;
  check(states.length === 4 && states.filter((s) => s.state === "paid").length === 3 && states.find((s) => s.index === payee1)?.state?.skipped?.reason === "kyc", "the claims query: three paid, payee-1 skipped (kyc)");
  record.save();
}

// ---------------------------------------------------------------- 6. the skipped leaf

step("payee-1's skipped leaf");
{
  const id = await meId(rosterAddress["payee-1"]);
  data.retry = {
    attempted: false,
    payee: "payee-1",
    kyc_now: id.kyc,
    why: `payee-1 holds KYC level ${id.kyc}, below the round's min_kyc ${MIN_KYC}; raising a testnet ME ID to level 2 goes through the faucet's captcha, a human step, so the leaf stays skipped and its amount returns at close`,
    at: new Date().toISOString(),
  };
  record.save();
  console.log(`  left skipped: ${data.retry.why}`);
}

// ---------------------------------------------------------------- 7. close

step("close_round after pay_by returns the skipped leaf and the rest of the pool");
{
  let round = await roundNow();
  while (round.status !== "closed" && (await chainSeconds(network)) < round.pay_by) {
    const left = round.pay_by - (await chainSeconds(network));
    console.log(`  waiting ${left}s of block time for pay_by ${round.pay_by}`);
    await sleep(Math.min(Math.max(left, 1) * 1_000 + 2_000, 30_000));
    round = await roundNow();
  }
  const closeLabel = "close the round after pay_by (owner-a)";
  if (round.status !== "closed" || run.done(closeLabel)) {
    await exec(closeLabel, owner, [roundMsg(owner, { close_round: { round_id: roundId } })]);
  } else if (!data.closed_by_other) {
    // Someone else (the hosted keeper) closed it first: find that transaction.
    const query = encodeURIComponent(`"wasm-tab_round_closed._contract_address='${ROUNDS}' AND wasm-tab_round_closed.round_id='${roundId}'"`);
    const response = await fetch(`${network.rpc}/tx_search?query=${query}&per_page=5`, { signal: AbortSignal.timeout(30_000) });
    const hit = (await response.json()).result?.txs?.[0];
    if (!hit) die(`round ${roundId} is closed but no close transaction was found`);
    const { body } = await read(`/cosmos/tx/v1beta1/txs/${hit.hash}`);
    data.closed_by_other = {
      hash: hit.hash,
      height: Number(hit.height),
      signer: body.tx.body.messages[0].sender,
      note: "closed by another sender (the hosted keeper) before this script's own close_round",
      link: `${network.explorer}/en-US/transactions/${hit.hash}`,
    };
    record.save();
  }
  const close = data.txs[closeLabel] ?? data.closed_by_other;
  const { body } = await read(`/cosmos/tx/v1beta1/txs/${close.hash}`);
  const event = eventsOf(body.tx_response.events.map((e) => ({ type: e.type, attributes: e.attributes })), "wasm-tab_round_closed")[0];
  round = await roundNow();
  const paidTotal = BigInt(round.paid);
  const skippedTotal = BigInt(round.skipped);
  const refunded = BigInt(round.refunded);
  check(round.status === "closed", `round ${roundId} is ${round.status}`);
  check(paidTotal === 3n * LINE && skippedTotal === LINE && refunded === POOL - 4n * LINE, `paid ${paidTotal}, skipped ${skippedTotal}, refunded ${refunded}`);
  check(paidTotal + skippedTotal + refunded === POOL, `paid + skipped + refunded = pool (${POOL})`);
  check(event?.returned === String(POOL - paidTotal) && event?.skipped === String(LINE) && event?.refund_to === owner.address, `tab_round_closed: returned ${event?.returned} (skipped ${event?.skipped}) to owner-a`);
  const height = Number(body.tx_response.height);
  const before = await balanceAt(owner.address, height - 1);
  const after = await balanceAt(owner.address, height);
  const fee = data.txs[closeLabel] ? BigInt(data.txs[closeLabel].fee_umec) : 0n;
  check(after - before + fee === POOL - paidTotal, `owner-a received ${POOL - paidTotal} umec in block ${height}`);
  data.outcome = {
    round_id: roundId,
    status: round.status,
    pool: round.pool,
    paid: round.paid,
    skipped: round.skipped,
    refunded: round.refunded,
    returned_to_refund_to: event.returned,
    approve_by: round.approve_by,
    pay_by: round.pay_by,
    closed_at_height: height,
    at: new Date().toISOString(),
  };
  record.save();
}

spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log(`\nmerkle round passed. Records: ${record.file}`);
process.exit(0);
