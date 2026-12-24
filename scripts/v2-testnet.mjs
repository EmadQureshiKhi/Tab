#!/usr/bin/env node
// Contract version 2 on testnet: every feature version 2 adds, proven with
// the smallest real transactions on the testnet main set once it runs the
// version 2 code (tab-book 0.6.0, tab-registry 0.3.0, tab-bond 0.4.0,
// tab-rounds 0.4.0 and the vault's new bytes).
//
//   node scripts/v2-testnet.mjs --dry            the plan: every message built and checked
//                                                against contracts/schema, offline, no keys
//   node scripts/v2-testnet.mjs --check          read only: is the set on version 2, the
//                                                windows, the roster's ME IDs and balances
//   node scripts/v2-testnet.mjs [--skip-growth]  the run
//
// The run refuses to start unless every contract of the set runs the code
// deploy/checksums.txt pins, at its crate's version, with the version 2
// config the migration set. Then, each step checked against its events and
// the state it should change (scripts/lib/v2-testnet-plan.mjs lists them):
//  - governance: curation's set_timelock under the registry's floor is refused
//    on chain; a protocol fee above 500 bps is refused (simulated as curation);
//    an unchanged set_book_terms applies through the timelock;
//  - the agent services allow-list: a narrowed agent may not authorise a
//    service outside its list, and a delivery through an earlier authorisation
//    of it is refused (17) while one inside it is recorded; a claim carrying a
//    request hash it was not signed over is refused (15);
//  - a claim version 2 bound to its request, through the gateway's own code
//    (assembleGateway in process, the SDK's claim signer, a stand-in for the
//    service's work): tab_delivery_request, the hash on the delivery;
//  - disputes: a refund lowers the agent's spent; an escalated dispute
//    curation lets expire is split 50/50 (tab_dispute_refunded); a loss
//    starts the lost-dispute cooldown, which refuses a dispute the exemption
//    would allow, and the same dispute opens once it has passed;
//  - the cover pool: funded, a tab made delinquent, cover claimed by the
//    curated service's operator, the covered tab settled with the pool paid
//    back first and the fee on the rest split between the pool and the
//    treasury (the curation multisig);
//  - credit growth counted by service owner, the person's own service left
//    out (three services registered for it, owned by approvers 1 to 3);
//  - a Bond withdrawal request still counting toward credit during the grace
//    and not after;
//  - calls served before a revocation or a freeze are still recorded;
//  - a Merkle round with a second funder, a version 2 tree sealed and
//    claimed, and the close returning the unpaid pool pro rata.
// Anything this run leaves open is settled at the end, and every temporary
// change (the narrowed list stays; the Bond request, the freeze and the
// delinquency are undone) is restored. The hosted keeper may send the
// anyone-may-send steps first; its transaction is found and recorded.
//
// Every transaction goes to deploy/records/testnet-v2.json and is never sent
// twice: a rerun continues from the record. Uses roster keys from
// keys/testnet (never printed) and creates agent keys in keys/testnet/v2/
// (mode 600). Pays nobody outside the roster and its own agent keys. Needs
// `pnpm build` and `pnpm install --ignore-workspace` in deploy/.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as plan from "./lib/v2-testnet-plan.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const DRY = args.includes("--dry");
const CHECK = args.includes("--check");
const SKIP_GROWTH = args.includes("--skip-growth");
const { DENOM, MEC, SERVICES, GROWTH_SERVICES, GROWTH_UNITS, GROWTH_BATCHES, AGENTS, ROUND } = plan;
const W = SERVICES.watch;
const G = SERVICES.grants;
const C = SERVICES.idcheck;
const X = SERVICES.explain;
const mec = (umec) => `${(Number(umec) / 1e8).toFixed(5)} MEC`;

// ================================================================ --dry

if (DRY) {
  const deployment = JSON.parse(readFileSync(join(REPO, "deploy/records/testnet-contracts.json"), "utf8"));
  const contracts = Object.fromEntries(["book", "registry", "bond", "rounds"].map((k) => [k, deployment.contracts[`tab-${k}`].address]));
  contracts.curation = deployment.contracts.curation.address;
  const { rows, failures } = plan.checkPlan(plan.standInContext({ contracts }));
  console.log("Contract version 2 on testnet: the plan (--dry: nothing read from the chain, no key used, nothing sent).");
  console.log("Signatures, consents, the tree and the request hash are stand-in bytes here; the run signs and builds them with @tabai/chain and @tabai/shared.");
  let phase;
  for (const row of rows) {
    if (row.step.phase !== phase) {
      phase = row.step.phase;
      console.log(`\n== ${phase}`);
    }
    const what = Object.keys(row.msg ?? {})[0] ?? "?";
    const funds = row.funds?.length ? ` with ${row.funds.map((f) => `${f.amount} ${f.denom}`).join(", ")}` : "";
    const kind = { tx: "", refused: " [meant to be refused]", anyone: " [anyone; the keeper may send it first]", inner: " [in a curation proposal]", gateway: " [sent by the gateway's code]", simulated: " [simulated only]" }[row.step.kind];
    console.log(`  ${row.ok ? "ok  " : "FAIL"} ${row.step.id}: ${row.step.signer} -> ${plan.SCHEMAS[row.step.contract]} ${what}${funds}${kind}`);
    console.log(`       ${row.step.proves}${row.step.template ? " (sent once per change or tab)" : ""}`);
    for (const e of row.errors) console.log(`       schema: ${e}`);
  }
  const sent = rows.filter((r) => r.step.kind !== "simulated" && r.step.kind !== "inner").length;
  console.log(`\n${rows.length} messages checked against contracts/schema, ${failures.length} failing.`);
  console.log("Not checked against a schema here: the bank sends that fund the roster, and the curation multisig's own propose, vote and execute (cw3-fixed-multisig 1.1.2 has no schema in contracts/schema); the messages its proposals carry are checked above.");
  console.log(
    `About ${sent + 20} transactions (with funding, curation votes and the changes they apply). Fees about 0.02 test MEC at testnet's 0.02 umec per gas. ` +
      `Value moved between roster accounts about 0.45 test MEC (approver-1's 0.32 MEC of growth settlements go to the services key, approvers 2 and 3 and back to approver-1). ` +
      `Kept, not spent: 0.09 test MEC in the three new services' Bonds (their owners may withdraw them after the 840 s notice) and ${mec(plan.COVER_FUND)} added to the cover pool (paid to the services key by the claim).`,
  );
  console.log("Run it: node scripts/v2-testnet.mjs --check, then node scripts/v2-testnet.mjs (from the main checkout, which has keys/).");
  // A pipe takes this much text only as fast as it is read, and `exit` would drop the rest.
  await new Promise((done) => process.stdout.write("", done));
  process.exit(failures.length === 0 ? 0 : 1);
}

// ================================================================ the live run

const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("v2: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep, waitForTx, minGasPrice } = await deployLib("chain.mjs");
const kit = await deployLib("kit.mjs");
const { Record, Run, signerFromFile, executeMsg, wasmExecuteCosmosMsg, smart, eventsOf, chainSeconds, untilChainTime, contractInfo, throughCuration, applyQueued } = kit;
const { cw2, codeHash, crateVersion, simulateAs } = await deployLib("upgrades.mjs");
const { V2_MIGRATE, resolveContracts } = await deployLib("params.mjs");
const { loadChecksums } = await import(pathToFileURL(join(REPO, "scripts/verify-onchain-code.mjs")).href);

const network = NETWORKS.testnet;

function die(message) {
  console.error(`\nv2 FAILED: ${message}`);
  process.exit(1);
}
function check(condition, what, detail = "") {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
}
const step = (title) => console.log(`\n== ${title}`);
/** A check whose failure is a finding to report, not a reason to stop half way with something left open. */
const findings = [];
function verdict(condition, what, detail = "") {
  if (condition) {
    console.log(`  ok   ${what}`);
    return true;
  }
  console.error(`  FAIL ${what}${detail ? `: ${detail}` : ""}`);
  findings.push({ what, detail: String(detail).slice(0, 400) });
  return false;
}

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const A = {
  book: deployment.contracts["tab-book"].address,
  registry: deployment.contracts["tab-registry"].address,
  bond: deployment.contracts["tab-bond"].address,
  rounds: deployment.contracts["tab-rounds"].address,
  curation: deployment.contracts.curation.address,
};
const book = (query) => smart(network, A.book, query);
const registry = (query) => smart(network, A.registry, query);
const bond = (query) => smart(network, A.bond, query);
const rounds = (query) => smart(network, A.rounds, query);

/** A REST read at `height` (`x-cosmos-block-height`), tried again on a dropped connection. */
async function restAt(path, height) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${network.rest}${path}`, { headers: { "x-cosmos-block-height": String(height) }, signal: AbortSignal.timeout(30_000) });
      const body = await response.json().catch(() => null);
      return { status: response.status, body };
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(2_000 * attempt);
    }
  }
}
async function smartAt(contract, query, height) {
  const { status, body } = await restAt(`/cosmwasm/wasm/v1/contract/${contract}/smart/${Buffer.from(JSON.stringify(query)).toString("base64")}`, height);
  if (status !== 200) throw new Error(`query ${JSON.stringify(query)} at ${height}: HTTP ${status} ${JSON.stringify(body)}`);
  return body.data;
}
async function balanceAt(address, height) {
  const { status, body } = await restAt(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${DENOM}`, height);
  if (status !== 200) throw new Error(`balance of ${address} at ${height}: HTTP ${status}`);
  return BigInt(body.balance?.amount ?? "0");
}
async function blockTime(height) {
  const { body } = await rest(network, `/cosmos/base/tendermint/v1beta1/blocks/${height}`);
  return Math.floor(Date.parse(body.block.header.time) / 1000);
}

// ---------------------------------------------------------------- 1. the version 2 gate

step("the testnet main set runs contract version 2");
const checksums = loadChecksums();
const gate = {};
let gateOk = true;
for (const [name, artifact] of Object.entries(plan.V2_CONTRACTS)) {
  const address = deployment.contracts[name]?.address;
  if (address === undefined) continue;
  const info = await contractInfo(network, address);
  const codeId = Number(info?.code_id);
  const hash = Number.isSafeInteger(codeId) ? await codeHash(network, codeId) : null;
  const stored = await cw2(network, address);
  const want = { sha256: checksums[artifact], version: crateVersion(name) };
  const ok = hash === want.sha256 && stored?.contract === name && stored?.version === want.version;
  gateOk &&= ok;
  gate[name] = { address, code_id: codeId, sha256: hash, cw2: stored, expected: want, ok };
  console.log(`  ${ok ? "ok  " : "NOT "} ${name} code ${codeId} ${hash?.slice(0, 12)} cw2 ${stored?.contract} ${stored?.version} (deploy/checksums.txt ${want.sha256?.slice(0, 12)}, crate ${want.version})`);
}
const bookConfig = await book({ config: {} });
const registryConfig = await registry({ config: {} });
const bondConfig = await bond({ config: {} });
{
  const v2 = resolveContracts(V2_MIGRATE.testnet, { curation: A.curation });
  const configChecks = {
    "tab-book treasury is the curation multisig": bookConfig.treasury === v2["tab-book"].treasury,
    "tab-book cover_share_bps": bookConfig.cover_share_bps === v2["tab-book"].cover_share_bps,
    "tab-book lost_dispute_cooldown_secs": bookConfig.lost_dispute_cooldown_secs === v2["tab-book"].lost_dispute_cooldown_secs,
    "tab-registry min_timelock_secs": registryConfig.min_timelock_secs === v2["tab-registry"].min_timelock_secs,
    "tab-bond credit_grace_secs": bondConfig.credit_grace_secs === v2["tab-bond"].credit_grace_secs,
  };
  for (const [what, ok] of Object.entries(configChecks)) {
    gateOk &&= ok;
    console.log(`  ${ok ? "ok  " : "NOT "} ${what}`);
  }
  gate.config = configChecks;
}
const windows = {
  response: bookConfig.response_window_secs,
  escalation: bookConfig.escalation_window_secs,
  ruling: bookConfig.ruling_window_secs,
  cooldown: bookConfig.lost_dispute_cooldown_secs,
  grace: bondConfig.credit_grace_secs,
  timelock: registryConfig.timelock_secs,
  floor: registryConfig.min_timelock_secs,
  claimAge: bookConfig.claim_max_age_secs,
};
console.log(`  windows: response ${windows.response} s, escalation ${windows.escalation} s, ruling ${windows.ruling} s, lost-dispute cooldown ${windows.cooldown} s, Bond credit grace ${windows.grace} s, timelock ${windows.timelock} s (floor ${windows.floor} s)`);
// --check goes on to show the roster and the budget either way; the run stops here.
if (!gateOk && !CHECK) {
  console.error("\nv2: the testnet main set does not run contract version 2 yet (see above); nothing was sent.");
  process.exit(2);
}

// ---------------------------------------------------------------- 2. who

const KYC = { KYC_LEVEL_NONE: 0, KYC_LEVEL_ONE: 1, KYC_LEVEL_TWO: 2, KYC_LEVEL_THREE: 3, KYC_LEVEL_FOUR: 4, KYC_LEVEL_FIVE: 5 };
async function meId(address) {
  const { status, body } = await rest(network, `/metaearth/did/did?address=${address}`);
  if (status === 200 && body?.info) return { found: true, did: body.info.did, active: body.info.status === "DID_STATUS_ACTIVE", kyc: KYC[body.info.kycLevel] ?? -1, region: body.info.regionId };
  if (/code 111/.test(JSON.stringify(body))) return { found: false };
  throw new Error(`ME ID read for ${address} failed: HTTP ${status}`);
}
const roster = JSON.parse(readFileSync(join(network.keysDir, "roster.json"), "utf8"));
const rosterAddress = Object.fromEntries(roster.map((r) => [r.role, r.address]));
const PEOPLE = { "owner-a": 2, "owner-b": 2, "approver-1": 2, "approver-2": 2, "approver-3": 2, services: 2, "payee-1": 1 };
step("roster ME IDs");
const roles = {};
for (const [role, kyc] of Object.entries(PEOPLE)) {
  const address = rosterAddress[role];
  if (!address) die(`roster.json has no ${role}`);
  const id = await meId(address);
  check(id.found && id.active && id.kyc >= kyc, `${role} ${address}: ME ID ${id.did}, KYC ${id.kyc}, region ${id.region}`);
  roles[role] = { address, did: id.did, kyc: id.kyc, region: id.region };
}
check(ROUND.payees.every((r) => roles[r].region === ROUND.region), `the round's payees are in ${ROUND.region}`);

// The budget: what each account needs and what the deployer tops up.
// approver-1 pays both growth batches (0.32 MEC) before its own service's part comes back, and bonds its service.
const NEEDS = { "owner-a": 12n * MEC / 100n, "owner-b": 6n * MEC / 100n, "approver-1": 38n * MEC / 100n, "approver-2": 5n * MEC / 100n, "approver-3": 5n * MEC / 100n, services: 5n * MEC / 100n, "steward-1": 2n * MEC / 100n, "steward-2": 2n * MEC / 100n };
const stewardAddress = Object.fromEntries((deployment.stewards ?? []).map((s, i) => [s.role ?? `steward-${i + 1}`, s.address]));
const addressOf = (role) => rosterAddress[role] ?? stewardAddress[role] ?? die(`no address for ${role} in roster.json or the deployment's stewards`);
const bankBalance = async (address) => {
  const { status, body } = await rest(network, `/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${DENOM}`);
  if (status !== 200) throw new Error(`balance of ${address}: HTTP ${status}`);
  return BigInt(body.balance?.amount ?? "0");
};
{
  step("balances");
  let topUp = 4n * plan.AGENT_GAS + plan.COVER_FUND;
  for (const [role, need] of Object.entries(NEEDS)) {
    const have = await bankBalance(addressOf(role));
    if (have < need) topUp += need - have;
    console.log(`  ${role.padEnd(11)} ${mec(have)}, needs ${mec(need)}`);
  }
  const have = await bankBalance(deployment.deployer);
  console.log(`  deployer    ${mec(have)}, tops the rest up with about ${mec(topUp)}`);
  (CHECK ? verdict : check)(have >= topUp + MEC / 20n, "the deployer can fund the run (with 0.05 MEC to spare for fees)", `has ${mec(have)}`);
}
if (CHECK) {
  console.log(gateOk ? "\nv2 --check: the set runs version 2 and the run can start; nothing was sent." : "\nv2 --check: the set does not run version 2 yet, so the run would refuse to start; nothing was sent.");
  process.exit(gateOk ? 0 : 2);
}

// ---------------------------------------------------------------- builds and keys

const DIST = {
  chain: join(REPO, "packages/chain/dist/node.js"),
  shared: join(REPO, "packages/shared/dist/index.js"),
  sdk: join(REPO, "packages/sdk/dist/index.js"),
  gateway: join(REPO, "apps/gateway/dist/index.js"),
};
for (const [name, file] of Object.entries(DIST)) if (!existsSync(file)) die(`${name} is not built (${file}); run pnpm build`);
const chainLib = await import(pathToFileURL(DIST.chain).href);
const shared = await import(pathToFileURL(DIST.shared).href);

const record = new Record(join(RECORDS_DIR, plan.RECORD_FILE), {
  network: "testnet",
  chain_id: network.chainId,
  what: "Contract version 2 on testnet, each feature proven with real transactions against the testnet main set (scripts/v2-testnet.mjs)",
});
const { data } = record;
data.contracts = A;
data.gate = gate;
data.windows = windows;
data.roles = Object.fromEntries(Object.entries(roles).map(([r, v]) => [r, { address: v.address, did: v.did, kyc: v.kyc, region: v.region }]));
data.seqs ??= {};
data.checks ??= {};
data.by_other ??= {};
data.refusals ??= {};
record.save();
const run = await new Run(network, record).init();

const deployer = await signerFromFile(network, network.mnemonicFile);
check(deployer.address === deployment.deployer, "the deployer key is the deployment's");
const signers = { deployer };
for (const role of Object.keys(NEEDS)) signers[role] = await signerFromFile(network, join(network.keysDir, `${role}.mnemonic`));
for (const role of Object.keys(NEEDS)) check(signers[role].address === addressOf(role), `${role}'s key is the roster's`);
{
  const voters = (await smart(network, A.curation, { list_voters: {} })).voters.map((v) => v.addr);
  check(voters.includes(signers["steward-1"].address) && voters.includes(signers["steward-2"].address), "stewards 1 and 2 vote in the curation multisig");
}

const agentDir = join(network.keysDir, "v2");
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const agents = {};
for (const [name, a] of Object.entries(AGENTS)) {
  const file = join(agentDir, `agent-${name}.mnemonic`);
  const key = existsSync(file) ? await chainLib.loadKey({ mnemonicFile: file }) : await chainLib.createMnemonicFile(file);
  if (!key.ok) die(`agent ${name}: ${key.error.message}`);
  const signer = await signerFromFile(network, file);
  check(signer.address === key.value.address, `agent ${name} key ${signer.address}`);
  agents[name] = { name, ...a, file, key: key.value, signer, address: signer.address };
}
const signerOf = (name) => signers[name] ?? agents[name]?.signer ?? die(`no signer ${name}`);

// ---------------------------------------------------------------- the context the plan reads

const now0 = await chainSeconds(network);
const c = {
  chainId: network.chainId,
  contracts: A,
  roles,
  agents: {},
  now: now0,
  authExpiry: data.auth_expiry ?? (data.auth_expiry = now0 + 14 * 86_400),
  windows: { settlement: 300, dispute: 240 },
  coverShareBps: bookConfig.cover_share_bps,
  coverFund: plan.COVER_FUND,
  seqs: data.seqs,
  amounts: {},
  items: {},
  settles: {},
  batches: {},
  round: {},
};
const S = plan.steps(c);
const CONTRACT = { book: A.book, registry: A.registry, bond: A.bond, rounds: A.rounds };

/** Events of a recorded transaction, read back by hash. */
async function eventsFor(label) {
  const hash = data.txs[label]?.hash ?? data.by_other[label]?.hash;
  if (!hash) throw new Error(`${label} is not recorded`);
  const { status, body } = await rest(network, `/cosmos/tx/v1beta1/txs/${hash}`);
  if (status !== 200) throw new Error(`${label}: tx read HTTP ${status}`);
  return body.tx_response.events.map((e) => ({ type: e.type, attributes: e.attributes }));
}
const ev = (events, kind) => eventsOf(events, `wasm-${kind}`);

/**
 * Sends plan step `id` (its messages checked against the schema first), or
 * returns the recorded transaction's events when it was sent before. A
 * transaction that failed on chain stays in the record under `failed`.
 */
async function send(id, { label = id, signer } = {}) {
  if (run.done(label)) return eventsFor(label);
  const s = plan.stepOf(S, id);
  const from = signer ?? signerOf(s.signer);
  const { list, funds } = plan.builtMessages(s);
  const messages = list.map((msg, i) => executeMsg(from.address, CONTRACT[s.contract], plan.checked(s.contract, msg), i === 0 ? funds : []));
  try {
    const result = await run.send(label, from, messages);
    return result.events;
  } catch (err) {
    const pending = data.pending[label];
    if (pending && /failed on chain/.test(err.message)) {
      data.failed ??= {};
      data.failed[`${label} ${new Date().toISOString()}`] = { hash: pending, expect_failure: true, error: err.message.slice(0, 300) };
      delete data.pending[label];
      record.save();
    }
    throw err;
  }
}

/** A fixed fee for a transaction simulation refuses, so it can still be sent and kept as a refusal. */
const fixedFee = async (gas) => {
  const price = await minGasPrice(network);
  const byPrice = (BigInt(gas) * price.numerator + price.denominator - 1n) / price.denominator;
  return { amount: [{ denom: DENOM, amount: String(byPrice > network.feeFloor ? byPrice : network.feeFloor) }], gas: String(gas) };
};

/**
 * A transaction meant to be refused: simulated first, which must fail with
 * `refusal`; then sent on chain with a fixed fee, where it must fail with the
 * same words, and kept with `expect_failure` (verify checks it failed).
 */
async function refusedOnChain(label, from, messages, refusal) {
  if (run.done(label)) return data.txs[label];
  let hash = data.pending[label];
  if (!hash) {
    const sim = await run.simulate(from, messages);
    check(!sim.ok, `${label}: the chain refuses it (simulated)`);
    check(sim.error.includes(refusal), `${label}: refused with "${refusal}"`, sim.error.slice(0, 400));
    hash = await from.client.signAndBroadcastSync(from.address, messages, await fixedFee(2_000_000), "");
    data.pending[label] = hash;
    record.save();
  }
  const tx = await waitForTx(from.client, hash);
  check(tx !== null, `${label}: the refused transaction is in a block`, hash);
  check(tx.code !== 0 && tx.rawLog.includes(refusal), `${label}: fails on chain with "${refusal}"`, `code ${tx.code}: ${tx.rawLog.slice(0, 300)}`);
  data.txs[label] = { hash, height: tx.height, signer: from.address, code: tx.code, log: tx.rawLog.slice(0, 600), refusal, expect_failure: true, gas_used: Number(tx.gasUsed), link: `${network.explorer}/en-US/transactions/${hash}`, at: new Date().toISOString() };
  delete data.pending[label];
  record.save();
  console.log(`  refused on chain: ${hash}`);
  return data.txs[label];
}
async function refused(id, { label = id } = {}) {
  const s = plan.stepOf(S, id);
  const from = signerOf(s.signer);
  const { list, funds } = plan.builtMessages(s);
  const messages = list.map((msg, i) => executeMsg(from.address, CONTRACT[s.contract], plan.checked(s.contract, msg), i === 0 ? funds : []));
  if (run.done(label)) return data.txs[label];
  return refusedOnChain(label, from, messages, s.refusal);
}

/** The first transaction RPC `tx_search` finds for `query` (the REST search refuses wasm event types). */
async function txSearch(query) {
  const url = `${network.rpc}/tx_search?query=${encodeURIComponent(`"${query}"`)}&per_page=5&order_by="desc"`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      const hit = (await response.json()).result?.txs?.find((t) => t.tx_result?.code === 0);
      if (!hit) return null;
      const { body } = await rest(network, `/cosmos/tx/v1beta1/txs/${hit.hash}`);
      return { hash: hit.hash, height: Number(hit.height), signer: body?.tx?.body?.messages?.[0]?.sender ?? null };
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(3_000 * attempt);
    }
  }
}

/**
 * A step anyone may send (the hosted keeper sends `mark_delinquent`,
 * `resolve_expired` and `close_round` too): sent unless `isDone()` says it
 * already happened, and then the transaction that did it is found with
 * `query` and recorded under `by_other`. Returns its events.
 */
async function anyone(stepId, { label = stepId, isDone, query }) {
  const id = label;
  if (run.done(id) || data.by_other[id]) return eventsFor(id);
  if (!(await isDone())) {
    try {
      return await send(stepId, { label });
    } catch (err) {
      if (!(await isDone())) throw err;
      console.log(`  ${id}: someone else sent it first`);
    }
  }
  let hit = null;
  for (let attempt = 1; attempt <= 10 && hit === null; attempt += 1) {
    hit = await txSearch(query);
    if (hit === null) await sleep(5_000);
  }
  if (hit === null) die(`${id} happened but no transaction was found for ${query}`);
  data.by_other[id] = { ...hit, note: "sent by another sender (the hosted keeper) before this run's own", link: `${network.explorer}/en-US/transactions/${hit.hash}` };
  record.save();
  console.log(`  ${id}: by ${hit.signer} in ${hit.hash}`);
  return eventsFor(id);
}

/** Tops `address` up to `amount` from the deployer when it holds less. */
async function fund(label, address, amount) {
  if (run.done(label)) return;
  const have = await bankBalance(address);
  if (have >= amount) return;
  await run.send(label, deployer, [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: deployer.address, toAddress: address, amount: [{ denom: DENOM, amount: String(amount - have) }] } }]);
}

// ---------------------------------------------------------------- claims

const prices = {};
async function priceOf(serviceId, tool) {
  const key = `${serviceId} ${tool}`;
  if (prices[key] === undefined) {
    const answer = await registry({ price: { service_id: serviceId, tool, denom: DENOM } });
    prices[key] = BigInt(answer.price?.unit_price ?? answer.unit_price);
  }
  return prices[key];
}
/** The service's tool (Tab's services one each, the growth services their one). */
const toolOf = (serviceId) => Object.values(SERVICES).find((s) => s.id === serviceId)?.tool ?? plan.GROWTH_TOOL;

/**
 * Signed `record_deliveries` items for `entries` ({ agent, serviceId, units,
 * issuedAt?, bind?: request hash hex to sign over, carry?: request hash hex
 * to put in the item without signing it }), with nonces above the book's.
 */
async function signItems(entries) {
  const now = await chainSeconds(network);
  const next = {};
  const out = [];
  for (const e of entries) {
    const a = agents[e.agent];
    const key = `${a.address} ${e.serviceId}`;
    next[key] ??= BigInt((await book({ nonce: { agent: a.address, service_id: e.serviceId } })).nonce) + 1n;
    const nonce = next[key];
    next[key] += 1n;
    const tool = toolOf(e.serviceId);
    const unitPrice = await priceOf(e.serviceId, tool);
    const issuedAt = e.issuedAt ?? now;
    const claim = { chainId: network.chainId, book: A.book, serviceId: e.serviceId, agent: a.address, denom: DENOM, tool, units: BigInt(e.units), unitPrice, issuedAt: BigInt(issuedAt), nonce, ...(e.bind ? { requestHash: Buffer.from(e.bind, "hex") } : {}) };
    const signature = chainLib.signClaim(claim, a.key);
    if (!signature.ok) die(signature.error.message);
    out.push(plan.deliveryItem({ agent: a.address, serviceId: e.serviceId, tool, units: e.units, unitPrice, issuedAt, nonce, signature: Buffer.from(signature.value).toString("base64"), requestHash: e.bind ?? e.carry }));
  }
  return out;
}

/**
 * Records `c.items[key]` (signed now) through plan step `id` and checks each
 * item's outcome: `"recorded"` or the reject code expected. Returns the
 * sequence number of each recorded item, by index, saved in the record.
 */
async function recordItems(id, key, entries, expected, { label = id } = {}) {
  if (!run.done(label)) c.items[key] = await signItems(entries);
  else c.items[key] = [];
  const events = await send(id, { label });
  const recorded = ev(events, "tab_delivery_recorded");
  const rejected = ev(events, "tab_delivery_rejected");
  expected.forEach((want, index) => {
    const r = recorded.find((e) => Number(e.index) === index);
    const j = rejected.find((e) => Number(e.index) === index);
    if (want === "recorded") check(r !== undefined, `${label}: item ${index} recorded (seq ${r?.seq})`, JSON.stringify(j ?? {}));
    else check(j !== undefined && Number(j.code) === want, `${label}: item ${index} refused with code ${want} (${j?.reason})`, JSON.stringify(r ?? j ?? {}));
  });
  const seqs = recorded.map((e) => ({ index: Number(e.index), seq: Number(e.seq), service_id: e.service_id, amount: e.amount }));
  data.batches ??= {};
  data.batches[label] = seqs;
  record.save();
  return seqs;
}

/** What owner `role` owes on `serviceId` through its last delivery. */
async function dueOf(role, serviceId) {
  const tab = (await book({ tab: { did: roles[role].did, service_id: serviceId, denom: DENOM } }).catch(() => null))?.tab;
  if (!tab || tab.last_seq === tab.settled_seq) return { did: roles[role].did, service_id: serviceId, through_seq: tab?.last_seq ?? 0, amount: 0n, tab };
  const answer = await book({ due: { did: roles[role].did, service_id: serviceId, denom: DENOM, through_seq: tab.last_seq } });
  return { did: roles[role].did, service_id: serviceId, through_seq: tab.last_seq, amount: BigInt(answer.due), tab };
}
/** Settles `role`'s tab on `serviceId` through plan step `id` (into `c.settles[key]`); events, or null when nothing was due. */
async function settleTab(id, key, role, serviceId, { label = id } = {}) {
  if (!run.done(label)) {
    c.settles[key] = await dueOf(role, serviceId);
    if (c.settles[key].amount === 0n) return null;
  } else c.settles[key] = { did: roles[role].did, service_id: serviceId, through_seq: 0, amount: 0n };
  const events = await send(id, { label });
  check(ev(events, "tab_settled").length === 1, `${label}: settled`);
  return events;
}
/** Every open tab of `role` without an open dispute, settled in one settle_batch under `label`; skipped when none. */
async function settleOpen(label, role, { stepId = "sweep", batch = "sweep", except = [], only } = {}) {
  if (run.done(label)) return;
  const { tabs } = await book({ tabs: { did: roles[role].did, limit: 100 } });
  const items = [];
  for (const t of tabs) {
    if (t.denom !== DENOM || t.last_seq === t.settled_seq || BigInt(t.open) === 0n) continue;
    if (except.includes(t.service_id) || (only !== undefined && !only.includes(t.service_id))) continue;
    const due = await dueOf(role, t.service_id);
    if (due.amount > 0n) items.push(due);
  }
  if (items.length === 0) return;
  c.batches[batch] = items;
  c.batches[`${batch}Total`] = items.reduce((sum, i) => sum + i.amount, 0n);
  await send(stepId, { label, signer: signers[role] });
  console.log(`  ${label}: settled ${items.length} tab(s), ${c.batches[`${batch}Total`]} umec`);
}

const agentSpent = async (name) => BigInt((await book({ agent: { agent: agents[name].address } })).agent.caps.find((x) => x.denom === DENOM)?.spent ?? "0");
const authSpent = async (name, serviceId) =>
  (await book({ authorisations: { agent: agents[name].address, start_after: null, limit: 30 } })).authorisations.find((x) => x.service_id === serviceId && x.denom === DENOM)?.spent ?? null;
const disputeOf = async (role, serviceId, seq) => (await book({ dispute: { did: roles[role].did, service_id: serviceId, denom: DENOM, seq } }).catch(() => null))?.dispute ?? null;
const LIVE = new Set(["open", "contested", "escalated"]);
/** Every dispute of `role`, all pages. */
async function disputesOf(role) {
  const out = [];
  let startAfter = null;
  for (;;) {
    const { disputes } = await book({ disputes: { did: roles[role].did, start_after: startAfter, limit: 100 } });
    out.push(...disputes);
    if (disputes.length < 100) return out;
    const last = disputes.at(-1);
    startAfter = { service_id: last.service_id, denom: last.denom, seq: last.seq };
  }
}
const ownerOf = async (role) => (await book({ owner: { did: roles[role].did } })).owner;
const coverPool = async (height) => BigInt((height === undefined ? await book({ cover_pool: { denom: DENOM } }) : await smartAt(A.book, { cover_pool: { denom: DENOM } }, height)).amount);
/** Coins the transaction paid `address` (bank `coin_received` events). */
const receivedBy = (events, address) =>
  eventsOf(events, "coin_received")
    .filter((e) => e.receiver === address)
    .reduce((sum, e) => sum + BigInt(/^(\d+)umec$/.exec(e.amount)?.[1] ?? "0"), 0n);

/**
 * A person's limit as the book computes it at one height, beside the
 * TypeScript port of tab-limit under four counting rules at that block's
 * time: by service owner or by service, the person's own services left out
 * or counted. Records written before 0.6.0 carry no owner: filled from the
 * registry as the book fills them.
 */
async function limitRules(role) {
  const did = roles[role].did;
  const height = Number((await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest")).body.block.header.height);
  const at = await blockTime(height);
  const limit = await smartAt(A.book, { credit_limit: { did, denom: DENOM } }, height);
  const history = [];
  for (let startAfter = null; ; ) {
    const page = (await smartAt(A.book, { history: { did, denom: DENOM, start_after: startAfter, limit: 100 } }, height)).records;
    history.push(...page.map((r) => r.record));
    if (page.length < 100) break;
    startAfter = page.at(-1).index;
  }
  const serviceIds = [...new Set(history.map((r) => r.service_id))].slice(0, 32);
  const credit = serviceIds.length === 0 ? [] : (await smartAt(A.bond, { free_sum: { service_ids: serviceIds, denom: DENOM } }, height)).entries;
  const owners = {};
  for (const id of serviceIds) owners[id] = (await smartAt(A.registry, { service: { service_id: id } }, height).catch(() => null))?.service?.owner_did ?? null;
  const records = chainLib.fillOwners(
    history.map((r) => ({ serviceId: r.service_id, ownerDid: r.owner_did ?? null, denom: r.denom, amount: BigInt(r.amount), settledAt: BigInt(r.settled_at), firstDeliveryAt: BigInt(r.first_delivery_at), curated: r.curated, bonded: r.bonded, onTime: r.on_time })),
    (id) => owners[id] ?? null,
  );
  const bonds = credit.map((e) => ({ serviceId: e.service_id, denom: DENOM, amount: BigInt(e.credit) }));
  const terms = bookConfig.credit.find((x) => x.denom === DENOM);
  const params = { denom: DENOM, terms: { baseline: BigInt(terms.tier_two.baseline), ceiling: BigInt(terms.tier_two.ceiling) }, growthFactorBps: BigInt(bookConfig.growth_factor_bps), rampSecs: BigInt(bookConfig.ramp_secs), evaluatedAt: BigInt(at), minCounterpartyContribution: terms.min_counterparty_contribution ? BigInt(terms.min_counterparty_contribution) : BigInt(terms.tier_two.baseline) / 10n };
  const value = (result) => (result.ok ? result.value.toString() : `refused: ${result.error.message}`);
  const notOwn = records.filter((r) => r.ownerDid !== did);
  return {
    role,
    did,
    height,
    evaluated_at: at,
    computed: limit.computed,
    effective: limit.effective,
    cached: limit.cached ?? null,
    variants: {
      by_owner_own_left_out: value(chainLib.creditLimit(records, bonds, { ...params, countBy: "owner", personDid: did })),
      by_owner_own_counted: value(chainLib.creditLimit(records, bonds, { ...params, countBy: "owner" })),
      by_service_own_left_out: value(chainLib.creditLimit(notOwn, bonds, { ...params, countBy: "service" })),
      by_service_own_counted: value(chainLib.creditLimit(records, bonds, { ...params, countBy: "service" })),
    },
    owners,
  };
}

// ================================================================ 3. funding, owners, agents

step("owner-a's limit, counted by service owner from the first read after the upgrade");
{
  // Every one of Tab's testnet services has one owner, the services key's ME ID, so
  // the four services owner-a's growth came from under 0.5.0 are one counterparty now.
  data.observations ??= {};
  data.observations.owner_a_limit ??= await limitRules("owner-a");
  record.save();
  const o = data.observations.owner_a_limit;
  console.log(`  owner-a at height ${o.height}: the book computes ${o.computed} (cached ${o.cached?.value ?? "none"}, by_owner ${o.cached?.by_owner ?? false}); the port gives ${JSON.stringify(o.variants)}`);
  verdict(o.computed === o.variants.by_owner_own_left_out, "the book's limit for owner-a is the one counted by service owner");
}

step("funding (only what each account lacks)");
for (const [role, need] of Object.entries(NEEDS)) await fund(`fund ${role}`, signers[role].address, need);
for (const name of Object.keys(AGENTS)) await fund(`fund agent ${name}`, agents[name].address, plan.AGENT_GAS);

// A run that stopped part way may have left a delivery open: settle it before anything lapses.
// The dispute and cooldown tabs are left to their own steps, which handle a lapsed window.
await settleOpen(`settle owner-a before the run ${new Date().toISOString().slice(0, 16)}`, "owner-a", { except: [W.id, G.id] });

step("owners and agents");
if ((await book({ owner_by_address: { address: roles["approver-1"].address } }).catch(() => null))?.owner?.did !== roles["approver-1"].did) {
  const events = await send("register_owner approver-1");
  check(ev(events, "tab_owner_registered").length === 1, "approver-1 is an owner (tab_owner_registered)");
}
for (const [name, a] of Object.entries(agents)) {
  const consent = chainLib.signAddAgentConsent({ chainId: network.chainId, book: A.book, ownerDid: roles[a.owner].did }, a.key);
  if (!consent.ok) die(consent.error.message);
  data.agents ??= {};
  data.agents[name] ??= { address: a.address, owner: a.owner, for: a.for, expiry: now0 + 30 * 86_400 };
  c.agents[name] = { address: a.address, pubkey: Buffer.from(a.key.pubkey).toString("base64"), consent: Buffer.from(consent.value).toString("base64"), expiry: data.agents[name].expiry, label: a.label };
  const existing = (await book({ agent: { agent: a.address } }).catch(() => null))?.agent;
  if (existing && !run.done(`add_agent ${name}`)) {
    check(existing.did === roles[a.owner].did, `${name} is already ${a.owner}'s agent`);
    continue;
  }
  const events = await send(`add_agent ${name}`);
  check(ev(events, "tab_agent_added").length === 1, `${name} added for ${a.owner} (tab_agent_added)`);
}
record.save();
for (const [name, serviceId] of [["v2-a", X.id], ["v2-a", W.id], ["v2-a", C.id], ["v2-a", G.id], ["v2-r", X.id], ["v2-b", W.id], ["v2-b", G.id]]) {
  const events = await send(`authorise ${name} ${serviceId}`);
  check(ev(events, "tab_authorised").length === 1, `${name} authorised ${serviceId}`);
}

// ================================================================ 4. governance

step("governance: the timelock floor, the fee cap, a book terms change");
const curationSigners = { proposer: signers["steward-1"], voter: signers["steward-2"] };
{
  // The floor: a proposal whose execution queues set_timelock below it fails.
  const key = "v2 timelock below the floor";
  data.changes ??= {};
  const entry = (data.changes[key] ??= { title: "Set the registry timelock below its floor (meant to be refused)" });
  const inner = plan.checked("registry", plan.builtMessages(plan.stepOf(S, "queue set_timelock below the floor")).list[0]);
  if (entry.proposal_id === undefined) {
    const result = await run.send(`curation propose ${key}`, curationSigners.proposer, [
      executeMsg(curationSigners.proposer.address, A.curation, { propose: { title: entry.title, description: `Queues set_timelock ${plan.BELOW_FLOOR_SECS} s; the registry's floor is ${windows.floor} s, so executing it must fail.`, msgs: [wasmExecuteCosmosMsg(A.registry, inner)], latest: null } }),
    ]);
    entry.proposal_id = Number(eventsOf(result?.events ?? (await eventsFor(`curation propose ${key}`)), "wasm").map((x) => x.proposal_id).find(Boolean));
    record.save();
  }
  const proposal = await smart(network, A.curation, { proposal: { proposal_id: entry.proposal_id } });
  if (proposal.status === "open") {
    await run.send(`curation vote ${key}`, curationSigners.voter, [executeMsg(curationSigners.voter.address, A.curation, { vote: { proposal_id: entry.proposal_id, vote: "yes" } })]);
  }
  await refusedOnChain(`curation execute ${key} (refused)`, curationSigners.proposer, [executeMsg(curationSigners.proposer.address, A.curation, { execute: { proposal_id: entry.proposal_id } })], plan.stepOf(S, "queue set_timelock below the floor").refusal);
  const after = await registry({ config: {} });
  check(after.timelock_secs === windows.timelock && after.min_timelock_secs === windows.floor, `the timelock is still ${after.timelock_secs} s over its ${after.min_timelock_secs} s floor`);
}
{
  // The fee cap, simulated as the curation multisig itself.
  const label = "queue set_book_terms above the fee cap";
  const s = plan.stepOf(S, label);
  const msg = plan.checked("registry", plan.builtMessages(s).list[0]);
  const sim = await simulateAs(network, [executeMsg(A.curation, A.registry, msg)]);
  check(!sim.ok && sim.error.includes(s.refusal), `${label}: refused when queued ("${s.refusal}")`, sim.ok ? "accepted" : sim.error.slice(0, 300));
  data.refusals[label] = { simulated: true, as: A.curation, msg, error: sim.error.slice(0, 400), at: new Date().toISOString() };
  record.save();
}
// An unchanged book terms change through the timelock, and (unless skipped) the growth services' tiers, in one proposal.
if (!SKIP_GROWTH) {
  step("growth services: registered, bonded, curated");
  for (const s of GROWTH_SERVICES) {
    const existing = (await registry({ service: { service_id: s.id } }).catch(() => null))?.service;
    if (existing) check(existing.owner_did === roles[s.owner].did, `${s.id} is registered by ${s.owner}`);
    else check(ev(await send(`register_service ${s.id}`), "tab_service_registered").length === 1, `${s.owner} registered ${s.id}`);
    const position = (await bond({ ledger: { service_id: s.id } })).positions.find((p) => p.denom === DENOM);
    if (BigInt(position?.staked ?? "0") < plan.GROWTH_BOND) check(ev(await send(`bond ${s.id}`), "tab_bond_deposited").length === 1, `${s.owner} bonded ${s.id}`);
  }
}
const termsKey = "v2 book terms and growth tiers";
{
  const msgsOf = (id) => plan.builtMessages(plan.stepOf(S, id)).list.map((m) => wasmExecuteCosmosMsg(A.registry, plan.checked("registry", m)));
  // The tiers first: a book terms change the book refused at apply would then leave them applied.
  const inner = [];
  if (!SKIP_GROWTH) for (const s of GROWTH_SERVICES) if ((await registry({ service: { service_id: s.id } })).service.tier !== "curated") inner.push(...msgsOf(`queue set_tier ${s.id}`));
  inner.push(...msgsOf("queue set_book_terms unchanged"));
  await throughCuration(run, { key: termsKey, title: "Contract version 2 run: an unchanged book terms change, and curate the proof services", description: "set_book_terms with cover_share_bps as it is, and set_tier curated for the services the version 2 run registered.", msgs: inner, curation: A.curation, proposer: curationSigners.proposer, voter: curationSigners.voter });
}

// ================================================================ 5. the cover pool starts

step("cover pool: funded, and owner-b's delivery left unpaid");
{
  const before = await coverPool();
  const events = await send("fund_cover");
  const [funded] = ev(events, "tab_cover_funded");
  check(funded?.amount === String(plan.COVER_FUND) && funded.by === deployer.address, `tab_cover_funded: ${funded?.amount} by the deployer, pool ${funded?.pool}`);
  if (!data.checks.fund_cover) data.checks.fund_cover = { pool_before: String(before), pool_after: funded.pool };
  record.save();
}
if (data.seqs.cover === undefined) {
  const [cover] = await recordItems("record v2-b for cover", "cover", [{ agent: "v2-b", serviceId: W.id, units: plan.COVER_UNITS }], ["recorded"]);
  data.seqs.cover = cover.seq;
  const delivery = (await book({ deliveries: { did: roles["owner-b"].did, service_id: W.id, denom: DENOM, start_after: cover.seq - 1, limit: 1 } })).deliveries[0];
  data.cover = { seq: cover.seq, amount: delivery.amount, settle_by: delivery.settle_by, dispute_by: delivery.dispute_by };
  record.save();
}
console.log(`  owner-b's delivery ${data.cover.seq} (${data.cover.amount} umec) is overdue after ${data.cover.settle_by}`);

// ================================================================ 6. the allow-list

step("agent services allow-list");
{
  const events = await send("update_agent v2-a services");
  const [listed] = ev(events, "tab_agent_services");
  check(listed?.services === plan.NARROWED.join(","), `tab_agent_services: ${listed?.services}`);
  const info = (await book({ agent: { agent: agents["v2-a"].address } })).agent;
  check(JSON.stringify(info.services) === JSON.stringify(plan.NARROWED), `the agent query lists ${info.services?.join(", ")}`);
}
await refused(`authorise v2-a ${X.id} after narrowing`);
async function ensureDisputeDeliveries() {
  data.dispute_attempt ??= 1;
  const label = data.dispute_attempt === 1 ? "record v2-a allow-list batch" : `record v2-a dispute deliveries attempt ${data.dispute_attempt}`;
  if (!run.done(label)) {
    // The first batch also proves the allow-list and the request-hash refusal; a later one only replaces the three deliveries.
    const watch = [1, 2, 3].map(() => ({ agent: "v2-a", serviceId: W.id, units: 1 }));
    const entries = data.dispute_attempt === 1 ? [{ agent: "v2-a", serviceId: X.id, units: 1 }, ...watch, { agent: "v2-a", serviceId: W.id, units: 1, carry: plan.sha256Hex("a request this claim was not signed over") }] : watch;
    const expected = data.dispute_attempt === 1 ? [17, "recorded", "recorded", "recorded", 15] : ["recorded", "recorded", "recorded"];
    const seqs = await recordItems("record v2-a allow-list batch", "allowList", entries, expected, { label });
    // The third is settled while the split dispute is open; the loss goes on a tab of its own (see the plan).
    const [refund, split, spare] = seqs.filter((s) => s.service_id === W.id);
    Object.assign(data.seqs, { refund: refund.seq, split: split.seq, spare: spare.seq });
    data.amounts = { ...data.amounts, refund: refund.amount, split: split.amount };
    record.save();
  }
}
// A record from before the loss moved to its own tab names the third tab.watch delivery `loss`.
if (data.seqs.loss !== undefined && data.loss_service === undefined && data.seqs.spare === undefined) {
  data.seqs.spare = data.seqs.loss;
  delete data.seqs.loss;
  if (data.amounts) delete data.amounts.loss;
  record.save();
}
await ensureDisputeDeliveries();
const disputeLabel = (id) => (data.dispute_attempt > 1 ? `${id} attempt ${data.dispute_attempt}` : id);
// A rerun after the dispute window closed records three fresh deliveries (the old ones are settled first).
{
  const first = (await book({ deliveries: { did: roles["owner-a"].did, service_id: W.id, denom: DENOM, start_after: data.seqs.refund - 1, limit: 1 } })).deliveries[0];
  if (!run.done(disputeLabel("open_dispute refund")) && (await chainSeconds(network)) > first.dispute_by - 20) {
    await settleOpen(`settle stale dispute deliveries ${data.dispute_attempt}`, "owner-a", { only: [W.id] });
    data.dispute_attempt += 1;
    record.save();
    await ensureDisputeDeliveries();
  }
}
// Each dispute escrows exactly its delivery's amount, as the book recorded it.
for (const name of ["refund", "split"]) c.amounts[name] = BigInt(data.amounts[name]);

// ================================================================ 7. refund, split, loss

step("a refund lowers the agent's spent");
{
  const spentBefore = data.checks.refund?.spent_before ?? String(await agentSpent("v2-a"));
  const authBefore = data.checks.refund?.authorisation_spent_before ?? (await authSpent("v2-a", W.id));
  data.checks.refund ??= { spent_before: spentBefore, authorisation_spent_before: authBefore };
  record.save();
  await send("open_dispute refund", { label: disputeLabel("open_dispute refund") });
  const events = await send("accept_dispute refund", { label: disputeLabel("accept_dispute refund") });
  const [accepted] = ev(events, "tab_dispute_accepted");
  const [refunded] = ev(events, "tab_dispute_refunded");
  check(accepted !== undefined, "tab_dispute_accepted, its attributes as before 0.6.0");
  check(refunded?.agent === agents["v2-a"].address && refunded.amount === accepted.amount, `tab_dispute_refunded: ${refunded?.amount} umec back for agent v2-a`);
  const spentAfter = await agentSpent("v2-a");
  if (data.checks.refund.spent_after === undefined) {
    check(BigInt(spentBefore) - spentAfter === BigInt(refunded.amount), `v2-a's spent fell by the refund (${spentBefore} -> ${spentAfter})`);
    check((await authSpent("v2-a", W.id)) === authBefore, "the authorisation's spent is unchanged");
    data.checks.refund.spent_after = String(spentAfter);
    record.save();
  }
}
step("an escalated dispute starts its ruling window; a contested one its escalation window");
for (const id of ["open_dispute split", "contest_dispute split", "escalate_dispute split"]) {
  const events = await send(id, { label: disputeLabel(id) });
  if (id === "escalate_dispute split") data.split_deadline = Number(ev(events, "tab_dispute_escalated")[0].deadline);
  record.save();
}
// The dispute cap: a tab with an open dispute opens another only within 20 percent of what the
// person has unsettled, so the third tab.watch delivery is settled now, past the escalated dispute.
{
  const events = await settleTab("settle owner-a past the escalated dispute", "spare", "owner-a", W.id, { label: disputeLabel("settle owner-a past the escalated dispute") });
  if (events) {
    const [settled] = ev(events, "tab_settled");
    check(settled.due === String(data.amounts.spare ?? W.price) || BigInt(settled.due) === BigInt(c.settles.spare.amount), `only the undisputed delivery was due (${settled.due} umec, through seq ${settled.through_seq})`);
  }
  const split = await disputeOf("owner-a", W.id, data.seqs.split);
  check(LIVE.has(split.status) || split.status === "split", `the split dispute is still ${split.status} after the settlement`);
}
step("a dispute owner-a will lose, on a tab with no open dispute");
if (data.seqs.loss === undefined) {
  const [d] = await recordItems("record v2-a for the loss", "loss", [{ agent: "v2-a", serviceId: G.id, units: 1 }], ["recorded"], { label: disputeLabel("record v2-a for the loss") });
  data.seqs.loss = d.seq;
  data.loss_service = G.id;
  data.amounts = { ...data.amounts, loss: d.amount };
  record.save();
}
c.amounts.loss = BigInt(data.amounts.loss);
for (const id of ["open_dispute loss", "contest_dispute loss"]) {
  const events = await send(id, { label: disputeLabel(id) });
  if (id === "contest_dispute loss") data.loss_deadline = Number(ev(events, "tab_dispute_contested")[0].deadline);
  record.save();
}

// ================================================================ 8. claim v2 through the gateway's code

step("a claim bound to its request, through the gateway's own code");
const GATEWAY_LABEL = "record_deliveries by the gateway";
if (!run.done(GATEWAY_LABEL) && data.pending[GATEWAY_LABEL]) {
  // The gateway sent it and this run stopped before it landed: find it, never call again.
  const tx = await waitForTx(deployer.client, data.pending[GATEWAY_LABEL]);
  if (!tx || tx.code !== 0) die(`the gateway's record_deliveries ${data.pending[GATEWAY_LABEL]} did not land; look it up before running again`);
  const [bound] = eventsOf(tx.events, "wasm-tab_delivery_request");
  data.txs[GATEWAY_LABEL] = { hash: data.pending[GATEWAY_LABEL], height: tx.height, signer: roles.services.address, gas_used: Number(tx.gasUsed), sent_by: "the gateway's own code (assembleGateway in process)", request_hash_bound: bound?.request_hash, link: `${network.explorer}/en-US/transactions/${data.pending[GATEWAY_LABEL]}`, at: new Date().toISOString() };
  delete data.pending[GATEWAY_LABEL];
  record.save();
}
if (!run.done(GATEWAY_LABEL)) {
  const gw = await import(pathToFileURL(DIST.gateway).href);
  const sdk = await import(pathToFileURL(DIST.sdk).href);
  const publicUrl = "http://gateway.v2-run.invalid";
  const config = gw.loadGatewayConfig({ ME_CHAIN_ID: network.chainId, TAB_BOOK_ADDRESS: A.book, TAB_REGISTRY_ADDRESS: A.registry, GATEWAY_SERVICES_FILE: join(REPO, "apps/services/services.json"), GATEWAY_PUBLIC_URL: publicUrl });
  if (!config.ok) die(`gateway config: ${config.error.message}`);
  const chainConfig = chainLib.chainConfig(network.chainId, { rpcUrl: network.rpc, restUrl: network.rest });
  if (!chainConfig.ok) die(chainConfig.error.message);
  const chain = await chainLib.MeChainClient.connect(chainConfig.value);
  if (!chain.ok) die(chain.error.message);
  const operatorKey = await chainLib.loadKey({ mnemonicFile: join(network.keysDir, "services.mnemonic") });
  if (!operatorKey.ok) die(operatorKey.error.message);
  const operator = new chainLib.MeSigningClient(chain.value, chainLib.keySigner(operatorKey.value));
  check(operator.address === roles.services.address, "the gateway records with the services key, the operator of Tab's services");
  // The gateway's own sender signs; the hash is saved before it is polled, so a rerun finds it.
  let sentMsg;
  const signing = {
    address: operator.address,
    executeContract: (contract, msg, funds, options = {}) => {
      sentMsg = msg;
      plan.checked("book", msg);
      return operator.executeContract(contract, msg, funds, { ...options, onHash: (hash) => { data.pending[GATEWAY_LABEL] = hash; record.save(); options.onHash?.(hash); } });
    },
  };
  const served = [];
  const gateway = gw.assembleGateway({
    network: config.value.network,
    denom: DENOM,
    services: config.value.services,
    publicUrl,
    tabBook: A.book,
    tabRegistry: A.registry,
    chain: chain.value,
    signing,
    flushIntervalMs: 60_000,
    flushMaxItems: 20,
    log: gw.memoryLogger(),
    // The service's work is answered by a stand-in: what is proven is the metering, the claim checks and the recording.
    deliver: async (service, tool, body) => {
      served.push({ service: service.serviceId, tool, body });
      return new Response(JSON.stringify({ ok: true, note: "answered by the version 2 run's stand-in for the service's work", tool }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const clocked = await gateway.clock.refresh();
  if (!clocked.ok) die(`gateway clock: ${clocked.error.message}`);
  const agentKey = agents["v2-a"].key;
  const signer = sdk.createMeClaimSigner({
    key: agentKey,
    chainId: network.chainId,
    book: A.book,
    terms: sdk.registryClaimTerms({ chain: chain.value, registry: A.registry, defaultDenom: DENOM }),
    nonces: sdk.timeNonces({ book: new chainLib.TabBook(chain.value, A.book) }),
    bindRequests: sdk.bookTakesRequestHashes(chain.value, A.book),
  });
  const url = `${publicUrl}/${C.id}/meter/${C.tool}`;
  const body = JSON.stringify({ address: roles["owner-a"].address, network: "testnet" });
  const call = async (sentBody) => {
    const headers = await signer({ agent: agents["v2-a"].address, serviceId: C.id, tool: C.tool, units: 1, method: "POST", url, body });
    if (!headers.ok) die(`claim signer: ${headers.error.message}`);
    const response = await gateway.app.request(url, { method: "POST", headers: { "content-type": "application/json", "Tab-Agent": agents["v2-a"].address, ...headers.value }, body: sentBody });
    return { headers: headers.value, status: response.status, answer: await response.json().catch(() => null) };
  };
  // A claim bound to one body, sent with another, is refused before any work.
  const tampered = await call(JSON.stringify({ address: roles["owner-b"].address, network: "testnet" }));
  check(tampered.answer?.error?.code === "CLAIM_REQUEST_MISMATCH" && served.length === 0, `the gateway refuses a bound claim sent with another body (${tampered.status} ${tampered.answer?.error?.code}), nothing served`);
  const real = await call(body);
  const hash = real.headers["Tab-Claim-Request-Hash"];
  check(/^[0-9a-f]{64}$/.test(hash ?? ""), "the SDK bound the claim to its request, since the book's cw2 version takes request hashes");
  check(real.status === 200 && served.length === 1, `the gateway served the call (${real.status})`, JSON.stringify(real.answer));
  const expectedHash = chainLib.requestHash({ method: "POST", path: `/${C.id}/meter/${C.tool}`, body: new TextEncoder().encode(body) });
  check(expectedHash.ok && Buffer.from(expectedHash.value).toString("hex") === hash, "the request hash is SHA-256 of tab-on-me/request/v1, the method, the path and the body");
  const flushed = await gateway.queue.flush();
  if (!flushed.ok || flushed.value === undefined) die(`the gateway's flush failed: ${flushed.ok ? "nothing queued" : flushed.error.message}`);
  const landed = await waitForTx(deployer.client, flushed.value.txHash);
  if (!landed || landed.code !== 0) die(`the gateway's record_deliveries ${flushed.value.txHash} is not in a block with code 0`);
  data.txs[GATEWAY_LABEL] = {
    hash: flushed.value.txHash,
    height: landed.height,
    signer: operator.address,
    gas_used: Number(landed.gasUsed),
    sent_by: "the gateway's own code (assembleGateway in process, its queue and operator sender), for a call signed by the SDK's createMeClaimSigner",
    request_hash_bound: hash,
    request: { method: "POST", path: `/${C.id}/meter/${C.tool}`, body },
    item: sentMsg?.record_deliveries?.items?.[0],
    tampered_call: { status: tampered.status, code: tampered.answer?.error?.code },
    link: `${network.explorer}/en-US/transactions/${flushed.value.txHash}`,
    at: new Date().toISOString(),
  };
  delete data.pending[GATEWAY_LABEL];
  record.save();
  chain.value.disconnect?.();
}
{
  const events = await eventsFor(GATEWAY_LABEL);
  const [recorded] = ev(events, "tab_delivery_recorded");
  const [bound] = ev(events, "tab_delivery_request");
  const hash = data.txs[GATEWAY_LABEL].request_hash_bound;
  check(recorded?.service_id === C.id && recorded.agent === agents["v2-a"].address, `tab_delivery_recorded seq ${recorded?.seq} on ${C.id}`);
  check(bound?.request_hash === hash && bound.seq === recorded.seq, `tab_delivery_request carries the request hash ${hash.slice(0, 16)}...`);
  const delivery = (await book({ deliveries: { did: roles["owner-a"].did, service_id: C.id, denom: DENOM, start_after: Number(recorded.seq) - 1, limit: 1 } })).deliveries[0];
  check(delivery.request_hash === hash, "the deliveries query shows the request hash on the delivery");
  data.seqs.gateway = Number(recorded.seq);
  record.save();
}
await settleTab("settle owner-a after the gateway call", "gateway", "owner-a", C.id);

// ================================================================ 9. revocation

step("a call served before its agent was revoked is still recorded");
if (!run.done("record v2-r around its revocation")) {
  const before = data.revocation?.before_issued_at ?? (await chainSeconds(network)) - 2;
  data.revocation = { before_issued_at: before };
  record.save();
  await send("revoke_agent v2-r");
  const info = (await book({ agent: { agent: agents["v2-r"].address } })).agent;
  check(info.revoked && Number.isSafeInteger(info.revoked_at) && info.revoked_at > before, `v2-r revoked at ${info.revoked_at}`);
  data.revocation.revoked_at = info.revoked_at;
  record.save();
  await recordItems("record v2-r around its revocation", "revocation", [{ agent: "v2-r", serviceId: X.id, units: 1, issuedAt: before }, { agent: "v2-r", serviceId: X.id, units: 1, issuedAt: info.revoked_at }], ["recorded", 2]);
}
await settleTab("settle owner-a after the revocation", "revocation", "owner-a", X.id);

// ================================================================ 10. the loss, the cooldown

step("a lost dispute starts the cooldown");
await untilChainTime(network, data.loss_deadline + 1, "the loss dispute's escalation window");
{
  const seq = data.seqs.loss;
  const events = await anyone("resolve_expired loss", {
    label: disputeLabel("resolve_expired loss"),
    isDone: async () => !LIVE.has((await disputeOf("owner-a", G.id, seq))?.status),
    query: `wasm-tab_dispute_expired._contract_address='${A.book}' AND wasm-tab_dispute_expired.did='${roles["owner-a"].did}' AND wasm-tab_dispute_expired.service_id='${G.id}' AND wasm-tab_dispute_expired.seq='${seq}'`,
  });
  const [expired] = ev(events, "tab_dispute_expired");
  check(expired?.outcome === "upheld", `the owner stayed silent after a contest: outcome ${expired?.outcome}, released to ${expired?.to}`);
  check(ev(events, "tab_dispute_refunded").length === 0, "nothing went back to the payer, so no tab_dispute_refunded");
  const owner = await ownerOf("owner-a");
  check(Number.isSafeInteger(owner.lost_dispute_at), `owner-a lost a dispute at ${owner.lost_dispute_at}; the cooldown runs to ${owner.lost_dispute_at + windows.cooldown}`);
  data.lost_dispute_at = owner.lost_dispute_at;
  record.save();
}
step("the cooldown refuses a dispute the exemption would allow");
data.cooldown_attempt ??= 1;
const cooldownLabel = (id) => (data.cooldown_attempt > 1 ? `${id} attempt ${data.cooldown_attempt}` : id);
if (!run.done(cooldownLabel("open_dispute refused in the cooldown"))) {
  // The cap is exact only over what this run knows is unsettled: settle owner-a's other open tabs first.
  if (!run.done("settle owner-a before the cooldown check")) {
    const { tabs } = await book({ tabs: { did: roles["owner-a"].did, limit: 100 } });
    const items = [];
    for (const t of tabs) {
      if (t.denom !== DENOM || BigInt(t.open) === 0n) continue;
      const due = await dueOf("owner-a", t.service_id);
      if (due.amount > 0n) items.push(due);
    }
    if (items.length > 0) {
      c.batches.beforeCooldown = items;
      c.batches.beforeCooldownTotal = items.reduce((sum, i) => sum + i.amount, 0n);
      await send("settle owner-a before the cooldown check");
    }
  }
  if (data.seqs.cooldown !== undefined) {
    const d = (await book({ deliveries: { did: roles["owner-a"].did, service_id: G.id, denom: DENOM, start_after: data.seqs.cooldown - 1, limit: 1 } })).deliveries[0];
    if (d.state !== "open" || d.settled || (await chainSeconds(network)) > d.dispute_by - 20) {
      await settleOpen(`settle stale cooldown delivery ${data.cooldown_attempt}`, "owner-a", { only: [G.id] });
      data.cooldown_attempt += 1;
      delete data.seqs.cooldown;
      record.save();
    }
  }
  if (data.seqs.cooldown === undefined) {
    const [d] = await recordItems("record v2-a for the cooldown", "cooldown", [{ agent: "v2-a", serviceId: G.id, units: 1 }], ["recorded"], { label: cooldownLabel("record v2-a for the cooldown") });
    data.seqs.cooldown = d.seq;
    data.amounts = { ...data.amounts, cooldown: d.amount };
    record.save();
  }
  {
    const disputes = await disputesOf("owner-a");
    check(disputes.filter((d) => d.service_id === G.id && d.denom === DENOM).every((d) => !LIVE.has(d.status)), `owner-a's ${G.id} tab holds no open dispute, so before the loss the exemption would let this dispute open`);
  }
  const now = await chainSeconds(network);
  check(now < data.lost_dispute_at + windows.cooldown, `still within the cooldown (${data.lost_dispute_at + windows.cooldown - now} s left)`);
  c.amounts.cooldown = BigInt(data.amounts.cooldown);
  data.checks.cooldown = { delivery_seq: data.seqs.cooldown, lost_dispute_at: data.lost_dispute_at, cooldown_ends: data.lost_dispute_at + windows.cooldown, tried_at: now, note: "the tab has no open dispute, so before the loss the exemption would have let this dispute open whatever the cap" };
  record.save();
  await refused("open_dispute refused in the cooldown", { label: cooldownLabel("open_dispute refused in the cooldown") });
}
if (data.cooldown_attempt === 1) await settleTab("settle owner-a after the refused dispute", "cooldown", "owner-a", G.id);
else await settleOpen(cooldownLabel("settle owner-a after the refused dispute"), "owner-a", { only: [G.id] });

// ================================================================ 11. growth by owner

/** Applies the proposal's queued changes; a book terms change that fails to apply is a finding, not a stop. */
async function applyTermsAndTiers() {
  try {
    await applyQueued(run, { key: termsKey, registry: A.registry, sender: curationSigners.proposer });
  } catch (err) {
    const tiersApplied = data.changes[termsKey].queued.filter((q) => q.kind === "set_tier").every((q) => run.done(`apply ${termsKey} ${q.change_id}`));
    if (!tiersApplied) throw err;
    verdict(false, "the unchanged set_book_terms applies", err.message);
  }
}
if (!SKIP_GROWTH) {
  step("credit growth counted by service owner");
  await applyTermsAndTiers();
  for (const s of GROWTH_SERVICES) check((await registry({ service: { service_id: s.id } })).service.tier === "curated", `${s.id} is curated`);
  for (const serviceId of Object.keys(GROWTH_UNITS)) check(ev(await send(`authorise v2-g ${serviceId}`), "tab_authorised").length === 1, `v2-g authorised ${serviceId}`);
  for (const [i, batch] of GROWTH_BATCHES.entries()) {
    const n = i + 1;
    await recordItems(`record v2-g growth batch ${n}`, `growth${n}`, batch.map((serviceId) => ({ agent: "v2-g", serviceId, units: GROWTH_UNITS[serviceId] })), batch.map(() => "recorded"));
    if (!run.done(`settle_batch approver-1 growth batch ${n}`)) {
      const items = [];
      for (const serviceId of batch) items.push(await dueOf("approver-1", serviceId));
      c.batches[`growth${n}`] = items;
      c.batches[`growth${n}Total`] = items.reduce((sum, x) => sum + x.amount, 0n);
    }
    const events = await send(`settle_batch approver-1 growth batch ${n}`);
    check(ev(events, "tab_settled").every((s) => s.on_time === "true"), `batch ${n}: every settlement on time`);
    const history = ev(events, "tab_history_recorded");
    check(history.length === batch.length && history.every((h) => h.curated === "true" && h.bonded === "true"), `batch ${n}: ${history.length} settlements on time with curated, bonded services`);
  }
  data.growth ??= await limitRules("approver-1");
  record.save();
  const g = data.growth;
  console.log(`  at height ${g.height}: the book computes ${g.computed}; the TypeScript port gives ${JSON.stringify(g.variants)}`);
  verdict(g.computed === g.variants.by_owner_own_left_out, "the book's limit is the one counted by service owner with the person's own service left out", JSON.stringify(g));
  for (const [rule, v] of Object.entries(g.variants)) if (rule !== "by_owner_own_left_out") verdict(v !== g.computed, `and differs from the rule ${rule.replaceAll("_", " ")} (${v})`);
  const events = await send("refresh_limit approver-1");
  const [refreshed] = ev(events, "tab_limit_refreshed");
  check(refreshed !== undefined, `refresh_limit: tab_limit_refreshed ${JSON.stringify(refreshed)}`);
  const cached = (await book({ credit_limit: { did: g.did, denom: DENOM } })).cached;
  verdict(cached?.by_owner === true, "the cached limit is marked by_owner", JSON.stringify(cached));
} else {
  step("credit growth by owner skipped (--skip-growth); the unchanged book terms change still applies");
  await applyTermsAndTiers();
}

// ================================================================ 12. the cover pool ends

step("cover: delinquent, claimed, repaid first, the fee split");
await untilChainTime(network, Math.max(data.cover.settle_by, data.cover.dispute_by) + 1, "owner-b's delivery to be overdue");
{
  const seq = data.seqs.cover;
  await anyone("mark_delinquent owner-b", {
    isDone: async () => (await book({ tab: { did: roles["owner-b"].did, service_id: W.id, denom: DENOM } })).tab.delinquent_seq != null || run.done("settle owner-b covered tab"),
    query: `wasm-tab_delinquent_marked._contract_address='${A.book}' AND wasm-tab_delinquent_marked.did='${roles["owner-b"].did}' AND wasm-tab_delinquent_marked.service_id='${W.id}'`,
  });
  if (!run.done("claim_cover owner-b")) {
    check((await ownerOf("owner-b")).delinquent_tabs > 0, "owner-b is delinquent");
    // tab-book refuses cover to a service its own person owns (cover_own_service).
    const watch = (await registry({ service: { service_id: W.id } })).service;
    check(watch.owner_did !== roles["owner-b"].did, `${W.id} is owned by ME ID ${watch.owner_did}, not owner-b's, so it may claim cover for owner-b's tab`);
  }
  const claimed = await send("claim_cover owner-b");
  const [paid] = ev(claimed, "tab_cover_paid");
  const expectAmount = [BigInt(data.cover.amount), BigInt(bookConfig.credit.find((x) => x.denom === DENOM).tier_two.baseline), BigInt(paid.pool) + BigInt(paid.amount)].reduce((a, b) => (a < b ? a : b));
  check(BigInt(paid.amount) === expectAmount && paid.by === roles.services.address && paid.covered === paid.amount, `tab_cover_paid: ${paid.amount} umec (min of the overdue ${data.cover.amount}, the baseline and the pool) to ${paid.to}, claimed by the operator`);
  check(receivedBy(claimed, paid.to) === BigInt(paid.amount), "the service's collection address received it");
  data.checks.cover_paid = paid;
  record.save();
  const height = (data.txs["settle owner-b covered tab"]?.height) ?? null;
  if (!run.done("settle owner-b covered tab")) c.settles.cover = await dueOf("owner-b", W.id);
  else c.settles.cover = { did: roles["owner-b"].did, service_id: W.id, through_seq: seq, amount: 0n };
  const events = await send("settle owner-b covered tab");
  void height;
  const h = data.txs["settle owner-b covered tab"].height;
  const [settled] = ev(events, "tab_settled");
  const [refilled] = ev(events, "tab_cover_refilled");
  const fee = BigInt(settled.fee);
  const poolShare = (fee * BigInt(bookConfig.cover_share_bps)) / 10_000n;
  const toCover = BigInt(refilled?.amount ?? "0");
  check(toCover === BigInt(paid.amount) && refilled.covered === "0", `tab_cover_refilled: the pool is paid back ${toCover} umec first, nothing left covered`);
  check(BigInt(settled.due) === toCover + BigInt(settled.to_service) + fee + BigInt(settled.to_vault), `due ${settled.due} = to the pool ${toCover} + to the service ${settled.to_service} + fee ${fee}`);
  check(fee === ((BigInt(settled.due) - toCover) * BigInt(bookConfig.protocol_fee_bps)) / 10_000n, `the fee is ${bookConfig.protocol_fee_bps} bps of the part not paid back to the pool`);
  const treasuryGot = receivedBy(events, A.curation);
  check(treasuryGot === fee - poolShare, `the treasury, the curation multisig, received ${treasuryGot} umec: the fee less the pool's ${bookConfig.cover_share_bps} bps share (${poolShare})`);
  const poolBefore = await coverPool(h - 1);
  const poolAfter = await coverPool(h);
  // The pool's fee share has no event: read the pool at the block before and the block of the settlement.
  const grew = poolAfter - poolBefore;
  const ours = toCover + poolShare;
  const shared = grew === ours ? false : (await txSearch(`wasm._contract_address='${A.book}' AND tx.height=${h}`)) !== null;
  verdict(grew === ours || shared, `the pool grew by ${grew}: ${toCover} paid back plus the ${poolShare} fee share${grew === ours ? "" : `, and ${grew - ours} from another book transaction in block ${h}`}`);
  verdict(BigInt(refilled.pool) === poolBefore + ours || shared, `tab_cover_refilled says the pool holds ${refilled.pool} afterwards`);
  check(ev(events, "tab_delinquent_cleared").length === 1 && (await ownerOf("owner-b")).delinquent_tabs === 0, "settling cleared owner-b's delinquency");
  data.checks.cover_settled = { height: h, due: settled.due, to_cover: String(toCover), to_service: settled.to_service, fee: String(fee), pool_share: String(poolShare), treasury_received: String(treasuryGot), treasury: A.curation, pool_before: String(poolBefore), pool_after: String(poolAfter) };
  record.save();
}

// ================================================================ 13. the split

step("curation stays silent: the escalated dispute is split 50/50");
await untilChainTime(network, data.split_deadline + 1, "the split dispute's ruling window");
{
  const seq = data.seqs.split;
  const spentBefore = data.checks.split?.spent_before ?? String(await agentSpent("v2-a"));
  data.checks.split ??= { spent_before: spentBefore };
  record.save();
  const events = await anyone("resolve_expired split", {
    label: disputeLabel("resolve_expired split"),
    isDone: async () => !LIVE.has((await disputeOf("owner-a", W.id, seq))?.status),
    query: `wasm-tab_dispute_expired._contract_address='${A.book}' AND wasm-tab_dispute_expired.did='${roles["owner-a"].did}' AND wasm-tab_dispute_expired.service_id='${W.id}' AND wasm-tab_dispute_expired.seq='${seq}'`,
  });
  const [expired] = ev(events, "tab_dispute_expired");
  const [refunded] = ev(events, "tab_dispute_refunded");
  const escrow = BigInt(expired.amount);
  const released = escrow / 2n;
  check(expired.outcome === "split", `tab_dispute_expired outcome ${expired.outcome}, escrow ${escrow}`);
  check(refunded?.amount === String(escrow - released) && refunded.agent === agents["v2-a"].address, `tab_dispute_refunded: ${refunded?.amount} umec back to owner-a (the odd unit, if any, with it)`);
  const fee = (released * BigInt(bookConfig.protocol_fee_bps)) / 10_000n;
  check(receivedBy(events, roles["owner-a"].address) === escrow - released, "owner-a received half the escrow");
  check(receivedBy(events, expired.to) === released - fee, `the service received the other half less the fee (${released - fee})`);
  const dispute = await disputeOf("owner-a", W.id, seq);
  check(dispute.status === "split", `the dispute's status is ${dispute.status}`);
  if (!data.checks.split.spent_after && !data.by_other[disputeLabel("resolve_expired split")]) {
    const after = await agentSpent("v2-a");
    data.checks.split.spent_after = String(after);
    check(BigInt(spentBefore) - after === escrow - released, `v2-a's spent fell by the refunded half (${spentBefore} -> ${after})`);
  }
  check((await ownerOf("owner-a")).lost_dispute_at === data.lost_dispute_at, "a split is no loss: lost_dispute_at is unchanged");
  record.save();
}

// ================================================================ 14. the Bond credit grace

step("a Bond withdrawal request counts toward credit for the grace, and not after");
{
  const position = async () => (await bond({ ledger: { service_id: G.id } })).positions.find((p) => p.denom === DENOM);
  const free = async () => bond({ free: { service_id: G.id, denom: DENOM } });
  if (!run.done(`request_withdraw ${G.id}`)) {
    if (data.seqs.graceBefore === undefined) {
      const [d] = await recordItems("record v2-b before the withdrawal request", "graceBefore", [{ agent: "v2-b", serviceId: G.id, units: 1 }], ["recorded"]);
      data.seqs.graceBefore = d.seq;
    }
    const required = BigInt((await smart(network, deployment.contracts["tab-vault"].address, { required_bond: { service_id: G.id, denom: DENOM } })).required);
    const p = await position();
    c.graceAmount = BigInt(p.free) - required;
    check(required === 0n && c.graceAmount > 0n, `${G.id}: ${p.free} umec free, none held for the vault, so all of it is requested`);
    data.grace = { amount: String(c.graceAmount) };
    record.save();
  } else c.graceAmount = BigInt(data.grace.amount);
  const requested = await send(`request_withdraw ${G.id}`);
  const [req] = ev(requested, "tab_bond_withdraw_requested");
  const p = await position();
  data.grace = { ...data.grace, notice_ends: p.notice_ends ?? data.grace.notice_ends, credit_ends: p.credit_ends ?? data.grace.credit_ends, requested_at_height: data.txs[`request_withdraw ${G.id}`].height };
  record.save();
  check(req?.free === "0", `tab_bond_withdraw_requested: free Bond now ${req?.free}, pending ${req?.pending}`);
  if (!run.done("settle owner-b during the grace")) {
    const f = await free();
    check(f.free === "0" && f.credit === data.grace.amount, `during the grace the bond answers free ${f.free}, credit ${f.credit} (counts until ${data.grace.credit_ends})`);
    data.grace.during = f;
  }
  const during = await settleTab("settle owner-b during the grace", "graceBefore", "owner-b", G.id);
  const [h1] = ev(during ?? (await eventsFor("settle owner-b during the grace")), "tab_history_recorded");
  check(h1?.bonded === "true", "a settlement during the grace is bonded");
  await untilChainTime(network, Number(data.grace.credit_ends) + 1, "the Bond's credit grace to end");
  if (!run.done("settle owner-b after the grace")) {
    const f = await free();
    check(f.free === "0" && f.credit === "0", `after the grace the bond answers free ${f.free}, credit ${f.credit}`);
    data.grace.after = f;
    if (data.seqs.graceAfter === undefined) {
      const [d] = await recordItems("record v2-b after the grace", "graceAfter", [{ agent: "v2-b", serviceId: G.id, units: 1 }], ["recorded"]);
      data.seqs.graceAfter = d.seq;
    }
    record.save();
  }
  const after = await settleTab("settle owner-b after the grace", "graceAfter", "owner-b", G.id);
  const [h2] = ev(after ?? (await eventsFor("settle owner-b after the grace")), "tab_history_recorded");
  check(h2?.bonded === "false", "a settlement after the grace is not bonded: the request no longer counts");
}
{
  // Restored: the Bond is free again.
  const events = await send(`cancel_withdraw ${G.id}`);
  const [cancelled] = ev(events, "tab_bond_withdraw_cancelled");
  check(cancelled?.free === data.grace.amount, `tab_bond_withdraw_cancelled: free Bond back to ${cancelled?.free}`);
}

// ================================================================ 15. the freeze

step("a call served before a freeze is still recorded");
if (!run.done("record v2-b around the freeze")) {
  const before = data.freeze?.before_issued_at ?? (await chainSeconds(network)) - 2;
  data.freeze = { before_issued_at: before };
  record.save();
  await send("freeze owner-b");
  const owner = await ownerOf("owner-b");
  check(owner.frozen && owner.frozen_at > before, `owner-b frozen at ${owner.frozen_at}`);
  data.freeze.frozen_at = owner.frozen_at;
  record.save();
  await recordItems("record v2-b around the freeze", "freeze", [{ agent: "v2-b", serviceId: G.id, units: 1, issuedAt: before }, { agent: "v2-b", serviceId: G.id, units: 1, issuedAt: owner.frozen_at }], ["recorded", 4]);
}
if ((await ownerOf("owner-b")).frozen) await send("unfreeze owner-b");
check(!(await ownerOf("owner-b")).frozen, "owner-b is unfrozen");
await settleTab("settle owner-b after the freeze", "freeze", "owner-b", G.id);

// ================================================================ 16. the round

step("a Merkle round: a second funder, a version 2 tree, a pro rata return");
{
  const roundsConfig = await rounds({ config: {} });
  check(shared.preferredTreeVersion(roundsConfig) === 2, `tab-rounds offers tree versions ${JSON.stringify(roundsConfig.tree_versions)}`);
  if (data.round?.id === undefined) {
    const now = await chainSeconds(network);
    c.round = { approvers: ROUND.approvers.map((r) => roles[r].address), approveBy: now + ROUND.approveWindowSecs, payBy: now + ROUND.approveWindowSecs + ROUND.payWindowSecs, refundTo: roles[ROUND.creator].address };
    const events = await send("create_round");
    const id = Number(ev(events, "tab_round_created")[0].round_id);
    const [contribution] = ev(events, "tab_round_contribution");
    check(contribution?.funder === roles[ROUND.creator].address && contribution.funders === "1", `round ${id} created; tab_round_contribution for the creator's ${contribution?.amount}`);
    data.round = { id, approve_by: c.round.approveBy, pay_by: c.round.payBy };
    record.save();
  }
  c.round = { ...c.round, id: data.round.id };
  const roundNow = async () => (await rounds({ round: { round_id: data.round.id } })).round;
  {
    const events = await send("fund the round");
    const [contribution] = ev(events, "tab_round_contribution");
    check(contribution?.funder === roles[ROUND.funder].address && contribution.funders === "2" && contribution.amount === String(ROUND.contribution), `${ROUND.funder} added ${contribution?.amount}: ${contribution?.funders} funders`);
  }
  await send("propose_split");
  const round = await roundNow();
  const lines = ROUND.payees.map((role) => ({ address: roles[role].address, did: roles[role].did, amount: String(ROUND.leaf), note_hash: plan.sha256Hex(`v2 round ${data.round.id}: ${role}`) }));
  const built = shared.buildMerkleTree({ roundId: data.round.id, splitVersion: data.round.split_version ?? round.split_version, lines, version: 2 });
  if (!built.ok) die(`buildMerkleTree: ${built.error.message}`);
  const tree = built.value;
  data.round.split_version ??= round.split_version;
  data.round.tree = { tree_version: tree.version, root: tree.rootHex, top: tree.topHex, total: tree.total.toString(), line_count: tree.lineCount, split: tree.splitHashHex, document: shared.treeDocument(tree) };
  record.save();
  c.round.seal = shared.sealTreeMessage(tree);
  c.round.splitHash = tree.splitHashHex;
  c.round.claims = lines.map((_, i) => shared.claimInput(tree, i));
  {
    const events = await send("seal_tree version 2");
    const [version] = ev(events, "tab_tree_version");
    check(version?.tree_version === "2", `tab_tree_version ${version?.tree_version}`);
    check(ev(events, "tab_tree_sealed")[0]?.split_hash === tree.splitHashHex, "the sealed split hash is the builder's");
  }
  await send("approve_split approver-1");
  {
    const events = await send("approve_split approver-2 and claim every leaf");
    const paid = ev(events, "tab_line_paid");
    check(ev(events, "tab_split_approved").some((e) => e.quorum_reached === "true"), "approver-2 reaches quorum");
    check(paid.length === ROUND.payees.length && paid.every((p) => p.amount === String(ROUND.leaf)), `every leaf paid with its version 2 proof (${paid.length})`);
  }
  const events = await anyone("close_round", {
    isDone: async () => (await roundNow()).status === "closed",
    query: `wasm-tab_round_closed._contract_address='${A.rounds}' AND wasm-tab_round_closed.round_id='${data.round.id}'`,
  });
  const [closed] = ev(events, "tab_round_closed");
  const returns = ev(events, "tab_contribution_returned");
  const pool = ROUND.pool + ROUND.contribution;
  const returned = pool - BigInt(ROUND.payees.length) * ROUND.leaf;
  const funderShare = (ROUND.contribution * returned) / pool;
  check(closed?.returned === String(returned), `tab_round_closed: ${closed?.returned} umec returned`);
  const toFunder = returns.find((r) => r.funder === roles[ROUND.funder].address);
  const toCreator = returns.find((r) => r.funder === roles[ROUND.creator].address);
  check(toFunder?.amount === String(funderShare) && toFunder.to === roles[ROUND.funder].address, `${ROUND.funder} got back ${toFunder?.amount} (floor(${ROUND.contribution} x ${returned} / ${pool}))`);
  check(toCreator?.amount === String(returned - funderShare) && toCreator.to === roles[ROUND.creator].address, `the creator's part, ${toCreator?.amount}, went to refund_to`);
  const after = await roundNow();
  data.round.outcome = { status: after.status, pool: after.pool, paid: after.paid, refunded: after.refunded, contributions: after.contributions };
  record.save();
}

// ================================================================ 17. after the cooldown

step("once the cooldown has passed, the same dispute opens");
await untilChainTime(network, data.lost_dispute_at + windows.cooldown + 1, "the lost-dispute cooldown to pass");
{
  if (data.seqs.afterCooldown === undefined) {
    const [d] = await recordItems("record v2-a after the cooldown", "afterCooldown", [{ agent: "v2-a", serviceId: G.id, units: 1 }], ["recorded"]);
    data.seqs.afterCooldown = d.seq;
    data.amounts = { ...data.amounts, afterCooldown: d.amount };
    record.save();
  }
  c.amounts.afterCooldown = BigInt(data.amounts.afterCooldown);
  const opened = await send("open_dispute after the cooldown");
  check(ev(opened, "tab_dispute_opened").length === 1, "the dispute opened: the exemption is back");
  const accepted = await send("accept_dispute after the cooldown");
  check(ev(accepted, "tab_dispute_refunded").length === 1, "the service accepted it and the escrow came back");
}

// ================================================================ 18. nothing left open

step("nothing this run recorded is left open");
for (const role of ["owner-a", "owner-b", "approver-1"]) {
  await settleOpen(`sweep ${role}`, role);
  const owner = await ownerOf(role);
  check(owner.delinquent_tabs === 0 && !owner.frozen, `${role} is neither delinquent nor frozen`);
}

step("the book terms change applied through the timelock");
{
  const change = data.changes[termsKey].queued.find((q) => q.kind === "set_book_terms");
  const applied = run.done(`apply ${termsKey} ${change.change_id}`);
  const events = applied ? await eventsFor(`apply ${termsKey} ${change.change_id}`) : [];
  if (applied) check(ev(events, "tab_change_applied").some((e) => e.kind === "set_book_terms"), `change ${change.change_id} (set_book_terms) applied after the ${windows.timelock} s timelock`);
  const [terms] = ev(events, "tab_book_terms_set");
  verdict(terms?.terms === "none", `tab-book reported it: tab_book_terms_set names ${terms?.terms} (no value changed)`);
  const after = await book({ config: {} });
  verdict(JSON.stringify({ ...after, vault: null }) === JSON.stringify({ ...bookConfig, vault: null }), "the book's config is as before", JSON.stringify(after));
}

data.findings = findings;
data.done_at = new Date().toISOString();
data.outcome = { ok: findings.length === 0, transactions: Object.keys(data.txs).length, refused_on_chain: Object.values(data.txs).filter((t) => t.expect_failure).length, by_other: Object.keys(data.by_other).length };
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
if (findings.length > 0) {
  console.error(`\nv2 finished with ${findings.length} finding(s), kept in the record:`);
  for (const f of findings) console.error(`  ${f.what}${f.detail ? `: ${f.detail}` : ""}`);
  process.exit(1);
}
console.log(`\nv2 passed: ${data.outcome.transactions} transactions (${data.outcome.refused_on_chain} refused by design), ${data.outcome.by_other} sent first by another sender. Records: ${record.file}`);
process.exit(0);
