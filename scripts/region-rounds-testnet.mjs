#!/usr/bin/env node
// Payout rounds pay one region only, shown on testnet with the deployed tab-rounds.
//
//   node scripts/region-rounds-testnet.mjs [--payee <address>] [--outsider <address>] [--pay-other-region]
//
// tab-rounds reads each payee's ME ID live when a line is appended and again
// when it is paid, and compares the ID's region with the round's exactly.
// Every roster ME ID is in region me_earth; the testnet's other people hold
// public ME IDs in region chn (listed by /metaearth/did/did_infos). Steps,
// each recorded in deploy/records/testnet-region-rounds.json and never sent
// twice:
//  1. ME ID reads (REST) of the roster payee (me_earth) and the chn payee
//     (the first active chn ID at KYC level 2 or more with a standard key,
//     unless `--payee` names one), kept in the record.
//  2. Round in region `ind` (a valid region id with no ME IDs on testnet):
//     owner-a creates it, proposes a split, and appending the me_earth payee
//     is refused on chain (a failed transaction kept as an intended refusal);
//     owner-a then cancels the round and the pool returns.
//  3. Round in region `chn`: owner-a creates it and proposes a split; the
//     chn payee's line is appended (read live, accepted); appending the
//     me_earth payee is refused on chain. Paying that line sends funds to a
//     stranger, so a new run does it only with `--pay-other-region`: owner-a
//     seals the split; approver-1 approves; approver-2 approves (quorum),
//     pays and closes in one transaction, so the hosted keeper cannot pay or
//     close it first. Without the flag owner-a cancels the round.
//  4. Round in region me_earth: owner-a creates it and proposes a split;
//     appending another public chn ID (`--outsider`) is refused on chain;
//     owner-a cancels the round. Nothing is sent to that address.
// Refused transactions are sent with a fixed fee, because simulation refuses
// them first. Amounts are tiny (0.001 MEC to the chn payee, only with the flag). Needs
// deploy/node_modules; keys come from keys/testnet (never printed).

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("region rounds: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, minGasPrice, waitForTx } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds } = await deployLib("kit.mjs");

const network = NETWORKS.testnet;
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const DENOM = "umec";
const KYC = { KYC_LEVEL_NONE: 0, KYC_LEVEL_ONE: 1, KYC_LEVEL_TWO: 2, KYC_LEVEL_THREE: 3, KYC_LEVEL_FOUR: 4, KYC_LEVEL_FIVE: 5 };
const OTHER_REGION = "chn";
const EMPTY_REGION = "ind";
const LINE = 100_000n; // 0.001 MEC
const POOL = 200_000n;
const REFUSED_GAS = 600_000n;

function die(message) {
  console.error(`\nregion rounds FAILED: ${message}`);
  process.exit(1);
}
function check(condition, what, detail = "") {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
}
const step = (title) => console.log(`\n== ${title}`);

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const ROUNDS = deployment.contracts["tab-rounds"].address;
const roster = JSON.parse(readFileSync(join(network.keysDir, "roster.json"), "utf8"));
const rosterAddress = Object.fromEntries(roster.map((r) => [r.role, r.address]));

const record = new Record(join(RECORDS_DIR, "testnet-region-rounds.json"), {
  network: "testnet",
  chain_id: network.chainId,
  what: "Payout rounds pay one region only: tab-rounds refuses a payee whose ME ID is in another region and pays one in the round's region (scripts/region-rounds-testnet.mjs)",
});
record.data.rounds_contract = ROUNDS;
const run = await new Run(network, record).init();

async function meId(address) {
  const { status, body } = await rest(network, `/metaearth/did/did?address=${address}`);
  if (status === 200 && body?.info) {
    return { found: true, did: body.info.did, active: body.info.status === "DID_STATUS_ACTIVE", kyc: KYC[body.info.kycLevel] ?? -1, region: body.info.regionId };
  }
  if (/code 111/.test(JSON.stringify(body))) return { found: false };
  throw new Error(`ME ID read for ${address} failed: HTTP ${status} ${JSON.stringify(body)}`);
}

/** The first active ME ID in `region` at KYC level 2 or more with a standard key, from the chain's own list. */
async function firstIdIn(region) {
  let key = "";
  for (let page = 0; page < 50; page += 1) {
    const { status, body } = await rest(network, `/metaearth/did/did_infos?pagination.limit=100${key ? `&pagination.key=${encodeURIComponent(key)}` : ""}`);
    if (status !== 200) throw new Error(`did_infos: HTTP ${status} ${JSON.stringify(body)}`);
    const hit = body.infos.find((info) => info.regionId === region && info.status === "DID_STATUS_ACTIVE" && (KYC[info.kycLevel] ?? 0) >= 2 && info.pubkey.includes("secp256k1.PubKey"));
    if (hit) return hit.address;
    key = body.pagination?.next_key;
    if (!key) return undefined;
  }
  return undefined;
}

const exec = (label, signer, msgs, extra) => run.send(label, signer, msgs, extra);
const roundMsg = (signer, msg, funds = []) => executeMsg(signer.address, ROUNDS, msg, funds);
const tabEvents = (result, kind) => (result ? eventsOf(result.events, `wasm-${kind}`) : []);

/** Sends `msgs` once with a fixed fee and no simulation, and records the on-chain refusal. */
async function refused(label, signer, msgs, expectLog) {
  if (run.done(label)) {
    console.log(`  ${label}: already recorded`);
    return record.data.txs[label];
  }
  const sim = await run.simulate(signer, msgs);
  check(!sim.ok, `${label}: simulation refuses it`, sim.ok ? `simulated ${sim.gas} gas` : "");
  let hash = record.data.pending[label];
  if (!hash) {
    const price = await minGasPrice(network);
    const byPrice = (REFUSED_GAS * price.numerator + price.denominator - 1n) / price.denominator;
    const fee = { amount: [{ denom: DENOM, amount: String(byPrice > network.feeFloor ? byPrice : network.feeFloor) }], gas: String(REFUSED_GAS) };
    hash = await signer.client.signAndBroadcastSync(signer.address, msgs, fee, "");
    record.data.pending[label] = hash;
    record.save();
  }
  const tx = await waitForTx(signer.client, hash);
  check(tx !== null, `${label}: the refused transaction is in a block`, hash);
  check(tx.code !== 0 && expectLog.test(tx.rawLog), `${label}: refused on chain (code ${tx.code})`, tx.rawLog);
  record.data.txs[label] = {
    hash,
    height: tx.height,
    signer: signer.address,
    code: tx.code,
    log: tx.rawLog,
    expect_failure: true,
    gas_used: Number(tx.gasUsed),
    link: `${network.explorer}/en-US/transactions/${hash}`,
    at: new Date().toISOString(),
  };
  delete record.data.pending[label];
  record.save();
  console.log(`  refused: ${tx.rawLog.slice(0, 200)}`);
  return record.data.txs[label];
}

// ---------------------------------------------------------------- 1. who

step("ME IDs of the payees");
const meEarthPayee = rosterAddress["payee-1"];
const otherPayee = option("--payee") ?? record.data.payees?.[OTHER_REGION]?.address ?? (await firstIdIn(OTHER_REGION));
if (!otherPayee) die(`no active ME ID in region ${OTHER_REGION} found on testnet`);
const ids = { me_earth: await meId(meEarthPayee), [OTHER_REGION]: await meId(otherPayee) };
for (const [region, id] of Object.entries(ids)) {
  const address = region === "me_earth" ? meEarthPayee : otherPayee;
  console.log(`  ${region.padEnd(9)} ${address}  DID ${id.did}, ${id.active ? "active" : "inactive"}, KYC ${id.kyc}, region ${id.region}`);
}
check(ids.me_earth.found && ids.me_earth.active && ids.me_earth.region === "me_earth", "the roster payee holds an active ME ID in me_earth");
check(ids[OTHER_REGION].found && ids[OTHER_REGION].active && ids[OTHER_REGION].region === OTHER_REGION, `${otherPayee} holds an active ME ID in ${OTHER_REGION}`);
// A second public chn ID, only ever named in a refused line (never paid).
const outsider = option("--outsider") ?? record.data.payees?.outsider?.address ?? "me1r09qqsqkgrxrwwqg0s5zfypyzypc9zml65gzdt";
const outsiderId = await meId(outsider);
console.log(`  outsider  ${outsider}  DID ${outsiderId.did}, ${outsiderId.active ? "active" : "inactive"}, KYC ${outsiderId.kyc}, region ${outsiderId.region}`);
check(outsiderId.found && outsiderId.active && outsiderId.region === OTHER_REGION, `${outsider} holds an active ME ID in ${OTHER_REGION}`);
record.data.payees = {
  me_earth: { role: "payee-1", address: meEarthPayee, ...ids.me_earth, read_at: new Date().toISOString() },
  [OTHER_REGION]: { role: "a public testnet ME ID, not the team's", address: otherPayee, ...ids[OTHER_REGION], read_at: new Date().toISOString() },
  outsider: { role: "a public testnet ME ID, not the team's; named only in a refused line", address: outsider, ...outsiderId, read_at: new Date().toISOString() },
};
record.save();

const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));
const approvers = await Promise.all([1, 2].map((n) => signerFromFile(network, join(network.keysDir, `approver-${n}.mnemonic`))));
check(owner.address === rosterAddress["owner-a"] && approvers.every((a, i) => a.address === rosterAddress[`approver-${i + 1}`]), "owner-a and approvers 1 and 2 are the roster's keys");
for (const signer of [owner, ...approvers]) {
  const have = BigInt((await owner.client.getBalance(signer.address, DENOM)).amount);
  check(have >= (signer === owner ? 2n * POOL + 200_000n : 100_000n), `${signer.address} holds ${have} umec, enough for its part`);
}

async function createRound(label, region) {
  const key = `round_${region}`;
  if (record.data[key] === undefined) {
    const now = await chainSeconds(network);
    const created = await exec(label, owner, [
      roundMsg(owner, {
        create_round: {
          region,
          min_kyc: 1,
          denom: DENOM,
          approvers: approvers.map((a) => a.address),
          quorum: 2,
          approve_by: now + 1_200,
          pay_by: now + 1_800,
          refund_to: owner.address,
          title: `Region check (${region})`,
          purpose_hash: "66".repeat(32),
        },
      }, [{ denom: DENOM, amount: String(POOL) }]),
    ]);
    const roundId = Number(tabEvents(created, "tab_round_created")[0]?.round_id);
    check(Number.isSafeInteger(roundId), `round ${roundId} created in region ${region}`);
    record.data[key] = roundId;
    record.save();
  }
  const roundId = record.data[key];
  const round = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
  check(round.region === region, `round ${roundId} reads back with region ${round.region}`);
  return roundId;
}
const propose = (label, roundId) => exec(label, owner, [roundMsg(owner, { propose_split: { round_id: roundId, records_hash: "77".repeat(32), draft_hash: "88".repeat(32) } })]);
const appendMsg = (roundId, address) => roundMsg(owner, { append_lines: { round_id: roundId, lines: [{ address, amount: String(LINE), note_hash: "99".repeat(32) }] } });
const regionWords = (region, expected) => new RegExp(`is in region \\\\?"${region}\\\\?", not \\\\?"${expected}\\\\?"`);

// ---------------------------------------------------------------- 2. a region with no ME IDs

step(`a round in region ${EMPTY_REGION} refuses the me_earth payee, then is cancelled`);
{
  const roundId = await createRound(`create round in ${EMPTY_REGION}`, EMPTY_REGION);
  await propose(`propose split in ${EMPTY_REGION}`, roundId);
  await refused(`append me_earth payee to the ${EMPTY_REGION} round refused`, owner, [appendMsg(roundId, meEarthPayee)], regionWords("me_earth", EMPTY_REGION));
  const before = BigInt((await owner.client.getBalance(owner.address, DENOM)).amount);
  const cancelled = await exec(`cancel the ${EMPTY_REGION} round`, owner, [roundMsg(owner, { cancel_round: { round_id: roundId } })]);
  if (cancelled) {
    const after = BigInt((await owner.client.getBalance(owner.address, DENOM)).amount);
    const fee = BigInt(record.data.txs[`cancel the ${EMPTY_REGION} round`].fee_umec);
    check(after - before + fee === POOL, `the whole pool (${POOL} umec) returned to owner-a`);
  }
  const round = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
  check(round.status === "cancelled", `round ${roundId} is ${round.status}`);
}

// ---------------------------------------------------------------- 3. a round in chn

step(`a round in region ${OTHER_REGION} pays its own region's payee and refuses the me_earth payee`);
{
  const roundId = await createRound(`create round in ${OTHER_REGION}`, OTHER_REGION);
  await propose(`propose split in ${OTHER_REGION}`, roundId);
  const appended = await exec(`append the ${OTHER_REGION} payee to the ${OTHER_REGION} round`, owner, [appendMsg(roundId, otherPayee)]);
  if (appended) check(tabEvents(appended, "tab_lines_appended").length === 1, `the ${OTHER_REGION} payee's line is accepted (read live in the contract)`);
  await refused(`append me_earth payee to the ${OTHER_REGION} round refused`, owner, [appendMsg(roundId, meEarthPayee)], regionWords("me_earth", OTHER_REGION));
  const lines = (await smart(network, ROUNDS, { lines: { round_id: roundId } })).lines;
  check(lines.length === 1 && lines[0].address === otherPayee && lines[0].did === ids[OTHER_REGION].did, `the split holds exactly one line, for DID ${ids[OTHER_REGION].did}`);
  // Paying the line sends funds to a stranger's address, so a new run only
  // does it with --pay-other-region; otherwise the round is cancelled.
  const payLabel = `approve (quorum), pay and close the ${OTHER_REGION} round (approver-2)`;
  if (run.done(payLabel) || args.includes("--pay-other-region")) {
    await exec(`seal the ${OTHER_REGION} split`, owner, [roundMsg(owner, { seal_split: { round_id: roundId } })]);
    const sealed = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
    check(Boolean(sealed.split_hash), `split sealed (${sealed.split_hash})`);
    const [first, second] = approvers;
    await exec(`approve the ${OTHER_REGION} split (approver-1)`, first, [roundMsg(first, { approve_split: { round_id: roundId, split_hash: sealed.split_hash } })]);
    const before = {
      payee: BigInt((await owner.client.getBalance(otherPayee, DENOM)).amount),
      owner: BigInt((await owner.client.getBalance(owner.address, DENOM)).amount),
    };
    const done = await exec(payLabel, second, [
      roundMsg(second, { approve_split: { round_id: roundId, split_hash: sealed.split_hash } }),
      roundMsg(second, { pay: { round_id: roundId, limit: null } }),
      roundMsg(second, { close_round: { round_id: roundId } }),
    ]);
    if (done) {
      const paid = tabEvents(done, "tab_line_paid");
      check(paid.length === 1 && paid[0].address === otherPayee, `the ${OTHER_REGION} payee is paid (tab_line_paid)`);
      check(tabEvents(done, "tab_round_closed").length === 1, "the round closes in the same transaction");
      const after = {
        payee: BigInt((await owner.client.getBalance(otherPayee, DENOM)).amount),
        owner: BigInt((await owner.client.getBalance(owner.address, DENOM)).amount),
      };
      check(after.payee - before.payee === LINE, `the ${OTHER_REGION} payee received ${LINE} umec`);
      check(after.owner - before.owner === POOL - LINE, `refund_to (owner-a) received the rest, ${POOL - LINE} umec`);
      record.data.outcome = { round_id: roundId, paid_to: otherPayee, paid_umec: String(LINE), refunded_umec: String(POOL - LINE), at: new Date().toISOString() };
      record.save();
    }
    const closed = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
    check(closed.status === "closed", `round ${roundId} is ${closed.status}`);
  } else {
    await exec(`cancel the ${OTHER_REGION} round`, owner, [roundMsg(owner, { cancel_round: { round_id: roundId } })]);
    const round = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
    check(round.status === "cancelled", `round ${roundId} is ${round.status}`);
  }
}

// ---------------------------------------------------------------- 4. a me_earth round and a chn payee

step(`a round in region me_earth refuses a payee whose ME ID is in ${OTHER_REGION}`);
{
  const roundId = await createRound("create round in me_earth", "me_earth");
  await propose("propose split in me_earth", roundId);
  await refused(`append the ${OTHER_REGION} address to the me_earth round refused`, owner, [appendMsg(roundId, outsider)], regionWords(OTHER_REGION, "me_earth"));
  await exec("cancel the me_earth round", owner, [roundMsg(owner, { cancel_round: { round_id: roundId } })]);
  const round = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
  check(round.status === "cancelled", `round ${roundId} is ${round.status}`);
}

spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log(`\nregion rounds passed. Records: ${record.file}`);
process.exit(0);
