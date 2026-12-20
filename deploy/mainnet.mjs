// Tab's mainnet launch, and each later move to new contract code, in batches
// the owner approves one at a time (lib/mainnet-batches.mjs builds them; this
// script plans, checks and sends).
//
//   deploy     curation (2 of 3), rounds, registry, bond and book, by
//              instantiate2 at predicted addresses, with MAINNET parameters
//              (1 h registry timelock at launch, 35-day migrate delay), read back
//   services   the service owner registers Tab's services in ME Pass; the
//              deployer posts each Bond; curation takes the Curated tier
//   owner      the owner registers and adds Tab's agent in ME Pass; the agent
//              authorises the services, the operator records one call each,
//              the owner settles; delegated settlement through an authz grant
//   usdt       a USDT Bond, calls billed in USDT, settled in USDT
//   exit       the service owner asks for one service's whole Bond back in
//              ME Pass; the notice (11.5 days) then runs on chain, and the
//              service owner withdraws it in the app once it ends
//   round      a payout round in Merkle mode: created, sealed and approved in
//              ME Pass, claimed and closed by the deployer
//   harden     curation raises the registry's timelock to 48 h
//
// Contract version 2 (V2_MIGRATE in lib/params.mjs; the targets are the
// deployed addresses in deploy/records/mainnet-contracts.json, never predicted):
//   upgrade          store the new tab-book, tab-bond, tab-rounds and tab-registry
//                    codes (hashes checked against deploy/checksums.txt), simulate
//                    every migration together as the registry against live state,
//                    and have curation queue the registry's `migrate` of each in one
//                    proposal (steward-1 proposes, steward-2 votes); read back queued
//   upgrade-apply    once the 35-day migrate delay has passed, within the 7-day apply
//                    window: every change applies in one transaction; read back
//   upgrade-cancel   curation cancels the queued migrations, should review find a
//                    problem while they wait
// The launch batches keep the artifacts mainnet was launched with (from the
// deployment record), so their ids and addresses do not move with new code.
//
// Nothing is ever sent without `--approved-batch <id>`, the id `plan` prints
// for exactly that batch (SHA-256 of its canonical JSON: every signer,
// message, coin, parameter and date, and a fee ceiling). Human steps are
// never sent by this script: it prints them for the app, then checks their
// effect on chain before the next scripted step. A run stops (exit 4) at a
// human step not done yet; run it again (or with `--wait <minutes>`) to go on.
// Every transaction is recorded in deploy/records/mainnet-launch.json before
// it is polled, and a rerun never sends a recorded step again.
//
// `--rehearse` runs the same code path on testnet with its own keys
// (keys/testnet/rehearsal/), roster keys standing in for the people (they
// sign the human steps), smaller Bonds, region me_earth and no USDT batch,
// into deploy/records/testnet-rehearsal-launch.json. It needs its own
// approval id too. The rehearsal set has mainnet's 35-day migrate delay, so
// there `upgrade` queues, `upgrade-cancel` runs at once and `upgrade-apply`
// waits as long as on mainnet.
//
// Usage:
//   node mainnet.mjs keys [--rehearse]                       create missing keys (mode 600, never printed)
//   node mainnet.mjs plan [--batch <name>] [--json] [--write <file>] [--rehearse]
//   node mainnet.mjs run --batch <name> --approved-batch <id> [--wait <minutes>] [--rehearse]
// An upgrade batch's run stops with exit 4 before its changes' eta (saying
// when); `--wait <minutes>` waits for an eta that close.
// People: --owner <me1...> --service-owner <me1...>, or the git-ignored
// deploy/mainnet-inputs.json ({ "owner", "service_owner", "treasury",
// "services", "delegation", "exit_service" }); --no-delegation leaves
// delegated settlement out; "exit_service" names the service whose MEC Bond
// the exit batch takes back (tab.watch unless named).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { toBase64, toHex } from "@cosmjs/encoding";
import { artifactOf, findBuiltFrom } from "../scripts/verify-onchain-code.mjs";
import { KEYS_DIR, NETWORKS, RECORDS_DIR, REPO_DIR, mainCheckout, txLink } from "./lib/networks.mjs";
import { feeFor, minGasPrice, rest, sleep } from "./lib/chain.mjs";
import { Record, Run, chainSeconds, contractInfo, eventsOf, signerFromFile, smart, untilChainTime, writeContractViews } from "./lib/kit.mjs";
import { MAINNET, V2_RELEASE } from "./lib/params.mjs";
import { lockRecord } from "./lib/record-lock.mjs";
import { readServicesFile } from "./lib/services.mjs";
import { CONTRACTS, FATES, FUNDING_UMEC, GAS_PRICE, UPGRADE_BATCHES, approvalError, buildBatches, costs, differenceFromPlan, prepare, resolvePlaceholders, roundLines } from "./lib/mainnet-batches.mjs";
import { encodeDeferred, registerAuthzTypes, toCosmos } from "./lib/mainnet-send.mjs";
import {
  APPLY_GRACE_SECS,
  codeHash,
  codeHistory,
  compareVersions,
  cw2,
  failedChecks,
  inApplyOrder,
  lastCodeId,
  launchArtifacts,
  migrateMsg,
  migrationChecks,
  queuedAsPlanned,
  queuedChange,
  queuedChanges,
  recordApplied,
  recordCancelled,
  recordQueued,
  simulateAs,
  storeMsg,
  v2Migrations,
} from "./lib/upgrades.mjs";
import { claimDigest, consentDigest, merkleTree, noteHashHex, rawKeyFromFile, signDigest, treeSplitHash } from "./lib/signing.mjs";

const args = process.argv.slice(2);
const command = args[0];
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const rehearse = args.includes("--rehearse");
const network = rehearse ? NETWORKS.testnet : NETWORKS.mainnet;
const KEY_ROLES = ["steward-1", "steward-2", "steward-3", "operator", "agent", "delegate"];
const keysDir = rehearse ? resolve(KEYS_DIR, "testnet", "rehearsal") : network.keysDir;
const recordFile = resolve(RECORDS_DIR, rehearse ? "testnet-rehearsal-launch.json" : "mainnet-launch.json");
/** Blocks before a scheduled upgrade inside which no batch starts (about two hours at 5.1 s). */
const UPGRADE_GUARD_BLOCKS = 1_500;

if (!["keys", "plan", "run", "records"].includes(command)) {
  console.error("usage: node mainnet.mjs keys|plan|run|records [--batch <name>] [--approved-batch <id>] [--rehearse] [--out <dir>]");
  process.exit(1);
}

// ---------------------------------------------------------------- keys

const keyFile = (role) => resolve(keysDir, `${role}.mnemonic`);

if (command === "keys") {
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  for (const role of KEY_ROLES) {
    const file = keyFile(role);
    if (!existsSync(file)) {
      const wallet = await DirectSecp256k1HdWallet.generate(24, { prefix: network.prefix });
      writeFileSync(file, `${wallet.mnemonic}\n`, { flag: "wx", mode: 0o600 });
      console.log(`created ${file} (mode 600)`);
    }
    const { address } = await rawKeyFromFile(file);
    console.log(`${role.padEnd(10)} ${address}`);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- inputs

const fmt = (denom, amount) => {
  const decimals = denom === "umec" ? 8 : denom === "uusdt" ? 6 : 0;
  const unit = denom === "umec" ? "MEC" : denom === "uusdt" ? "USDT" : denom;
  const v = BigInt(amount);
  const whole = v / 10n ** BigInt(decimals);
  const frac = (v % 10n ** BigInt(decimals)).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ${unit}`;
};
const seconds = (text) => Math.floor(Date.parse(text) / 1000);

/** The live ME ID of an address, or null. */
async function meId(address) {
  const { body } = await rest(network, `/metaearth/did/did?address=${address}`);
  const info = body?.info;
  if (!info || info.status !== "DID_STATUS_ACTIVE") return null;
  const level = { KYC_LEVEL_ONE: 1, KYC_LEVEL_TWO: 2 }[info.kycLevel] ?? 0;
  return { did: info.did, level, region: info.regionId };
}

async function person(address, what) {
  const id = await meId(address);
  if (!id) throw new Error(`${what} ${address} has no active ME ID on ${network.name}`);
  return { address, did: id.did, level: id.level, region: id.region };
}

function readInputsFile() {
  // This checkout's copy, else the main checkout's (worktrees share it).
  const here = resolve(REPO_DIR, "deploy/mainnet-inputs.json");
  const file = option("--inputs") ?? (existsSync(here) ? here : resolve(mainCheckout(REPO_DIR), "deploy/mainnet-inputs.json"));
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

const checksums = Object.fromEntries(
  readFileSync(resolve(REPO_DIR, "deploy/checksums.txt"), "utf8")
    .split("\n")
    .map((line) => line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/))
    .filter(Boolean)
    .map((m) => [m[2], m[1]]),
);
const artifactBytes = (artifact) => readFileSync(resolve(REPO_DIR, "contracts/artifacts", artifact));

/** The commit whose deploy/checksums.txt first lists this hash (verify-onchain-code checks it). */
function builtFrom(artifact, sha256) {
  const commit = findBuiltFrom(artifact, sha256);
  if (commit === undefined) throw new Error(`${artifact} (${sha256}) is listed in no committed deploy/checksums.txt; commit the rebuilt checksums first`);
  return commit;
}

/** An artifact in contracts/artifacts: its hash (checked against deploy/checksums.txt) and size. */
function currentArtifact(artifact) {
  const bytes = artifactBytes(artifact);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (checksums[artifact] !== sha256) throw new Error(`${artifact} (${sha256}) does not match deploy/checksums.txt; rebuild`);
  return { sha256, bytes: bytes.length };
}

const DEPLOYMENT_FILE = resolve(RECORDS_DIR, "mainnet-contracts.json");
const launchRecord = () => (existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null);

/** Size and build commit of a code by its hash, from any deployment record that stored it. */
function knownCode(sha256) {
  for (const file of ["mainnet-contracts.json", "testnet-contracts.json"]) {
    const path = resolve(RECORDS_DIR, file);
    if (!existsSync(path)) continue;
    const doc = JSON.parse(readFileSync(path, "utf8"));
    const found = [...Object.values(doc.codes ?? {}), ...(doc.superseded_codes ?? [])].find((c) => c.sha256 === sha256 && Number.isSafeInteger(c.bytes) && c.built_from);
    if (found) return { sha256, bytes: found.bytes, built_from: found.built_from };
  }
  return null;
}

/**
 * The deployment an upgrade moves, or null before the deploy batch ran: its
 * addresses, what each contract runs, and the code each was launched with.
 * Mainnet reads deploy/records/mainnet-contracts.json. The rehearsal has no
 * deployment file: its addresses come from its launch record, what it runs
 * and was launched with from the chain (each launch code's size and build
 * commit from the record of a deployment that stored the same hash).
 */
async function deployedSet() {
  if (!rehearse) {
    if (!existsSync(DEPLOYMENT_FILE)) return null;
    const doc = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
    return {
      addresses: Object.fromEntries(Object.entries(doc.contracts).map(([k, v]) => [k, v.address])),
      running: Object.fromEntries(Object.entries(doc.codes).map(([k, v]) => [k, { code_id: v.code_id, sha256: v.sha256 }])),
      launch: launchArtifacts(doc),
    };
  }
  const launch = launchRecord();
  if (!launch?.batches?.deploy?.finished_at) return null;
  const running = {};
  for (const [name, address] of Object.entries(launch.contracts)) {
    const info = await contractInfo(network, address);
    if (!info) throw new Error(`the rehearsal's ${name} at ${address} holds no contract`);
    running[name] = { code_id: Number(info.code_id), sha256: await codeHash(network, Number(info.code_id)) };
  }
  const pinned = {};
  for (const c of CONTRACTS) {
    const stored = launch.refs?.[`store ${c.name}#code_id`];
    const code = stored === undefined ? null : knownCode(await codeHash(network, stored));
    if (code) pinned[c.name] = code;
  }
  return { addresses: { ...launch.contracts }, running, launch: Object.keys(pinned).length === CONTRACTS.length ? pinned : null };
}

/**
 * The version-2 upgrade of a deployed set (lib/upgrades.mjs, V2_MIGRATE.mainnet;
 * the rehearsal takes the mainnet messages too): for each Tab contract in
 * apply order, the new artifact, the code it moves from, its message, version
 * and config fields; and every problem that keeps the upgrade batches
 * provisional.
 */
function upgradeInput(deployed) {
  const names = inApplyOrder(Object.keys(deployed.addresses).filter((n) => n !== "curation"));
  const problems = [];
  // The tree may be mid-rebuild: what is wrong with it is a problem of the
  // batches that move code, never an error, so cancel can always be planned.
  let migrations;
  try {
    migrations = v2Migrations("mainnet", names, deployed.addresses);
  } catch (error) {
    problems.push(error.message);
    migrations = names.map((name) => ({ name, msg: null, config: {}, version: null, problems: [] }));
  }
  const contracts = migrations.map((m) => {
    const artifact = artifactOf(m.name);
    let found = { sha256: null, bytes: 0 };
    try {
      found = currentArtifact(artifact);
    } catch (error) {
      problems.push(error.message);
    }
    const built = found.sha256 ? findBuiltFrom(artifact, found.sha256) : undefined;
    const from = deployed.running[m.name];
    problems.push(...m.problems);
    if (found.sha256 === from.sha256) problems.push(`${m.name}: ${artifact} is the code it runs already (${found.sha256.slice(0, 12)}); rebuild the new code`);
    if (found.sha256 && built === undefined) problems.push(`${artifact} (${found.sha256.slice(0, 12)}) is listed in no committed deploy/checksums.txt yet; commit the rebuilt checksums`);
    return { name: m.name, artifact, sha256: found.sha256, bytes: found.bytes, ...(built ? { built_from: built } : {}), from_code_id: from.code_id, msg: m.msg, version: m.version, config: m.config };
  });
  // Once the upgrade batch has run, apply follows the plan it queued.
  const queued = launchRecord()?.batches?.[`upgrade ${V2_RELEASE}`];
  return {
    release: V2_RELEASE,
    addresses: deployed.addresses,
    migrate_delay_secs: MAINNET.registry_migrate_delay_secs,
    names,
    contracts,
    problems,
    queued: queued?.finished_at && queued.plan ? queued.plan : null,
  };
}

async function inputs() {
  const file = rehearse ? {} : readInputsFile();
  for (const role of KEY_ROLES) {
    if (!existsSync(keyFile(role))) {
      console.error(`error: ${keyFile(role)} is missing; run: node mainnet.mjs keys${rehearse ? " --rehearse" : ""}`);
      process.exit(1);
    }
  }
  const signers = { deployer: { address: (await rawKeyFromFile(network.mnemonicFile)).address } };
  for (const role of KEY_ROLES) signers[role] = { address: (await rawKeyFromFile(keyFile(role))).address };

  // The launch batches keep the code mainnet was launched with, so their ids
  // and predicted addresses stay those of the launch once the artifacts move
  // on; a deployment not made yet (or the rehearsal) takes the artifacts.
  const deployed = await deployedSet();
  const artifacts = {};
  for (const c of CONTRACTS) {
    if (deployed?.launch) {
      artifacts[c.name] = deployed.launch[c.name];
      continue;
    }
    const a = currentArtifact(c.artifact);
    artifacts[c.name] = { ...a, built_from: builtFrom(c.artifact, a.sha256) };
  }

  const roster = rehearse ? JSON.parse(readFileSync(resolve(KEYS_DIR, "testnet", "roster.json"), "utf8")) : null;
  const rosterAddress = (role) => roster.find((r) => r.role === role).address;
  const ownerAddress = option("--owner") ?? (rehearse ? rosterAddress("owner-a") : file.owner);
  if (!ownerAddress) throw new Error("name the owner: --owner <me1...> or deploy/mainnet-inputs.json");
  const owner = await person(ownerAddress, "the owner");
  const serviceOwnerAddress = option("--service-owner") ?? (rehearse ? rosterAddress("services") : file.service_owner);
  const serviceOwner = serviceOwnerAddress ? await person(serviceOwnerAddress, "the service owner") : null;

  const file$ = readServicesFile();
  const ids = file.services ?? ["tab.explain", "tab.watch", "tab.grants"];
  const services = ids.map((id) => {
    const s = file$.services.find((v) => v.serviceId === id);
    if (!s) throw new Error(`${id} is not in apps/services/services.json`);
    // A USDT price a tenth of the umec figure, the ratio of mainnet's Bonds and baselines (0.25 MEC and 2.5 USDT): a 0.01 MEC call is 0.1 USDT.
    return { service_id: id, tools: s.tools.map((t) => ({ tool: t.tool, umec: t.unitPrice, uusdt: String(BigInt(t.unitPrice) / 10n) })) };
  });

  const region = rehearse ? "me_earth" : "pak";
  const payees = [owner, ...(serviceOwner ? [serviceOwner] : [])];
  for (const p of payees) {
    if (p.region !== region) console.warn(`warning: ${p.address} is in region ${p.region}, the round pays region ${region} only`);
  }

  // Each service's MEC Bond. At the denom's min_bond (0.25 MEC) its
  // settlements count as bonded toward credit growth; any smaller Bond still
  // backs the 0.05 MEC baseline (95% of the Bonds must cover it).
  const bondUmec = String(file.bond_umec ?? (rehearse ? "2000000" : MAINNET.credit[0].min_bond));
  const base = {
    network: { name: network.name, chainId: network.chainId, prefix: network.prefix, feeFloor: network.feeFloor },
    rehearsal: rehearse,
    generation: 1,
    params: MAINNET,
    signers,
    artifacts,
    people: { owner, serviceOwner },
    treasury: file.treasury ?? owner.address,
    services,
    delegation: !args.includes("--no-delegation") && file.delegation !== false,
    usdt: rehearse ? null : { service_id: services[0].service_id },
    // One service's whole MEC Bond, taken back after the owner run settled with it.
    exit: { service_id: file.exit_service ?? "tab.watch", denom: "umec", amount: bondUmec },
    amounts: {
      bondUmec,
      bondUusdt: String(file.bond_uusdt ?? MAINNET.credit[1].min_bond),
      agentCapUmec: "6000000",
      agentCapUusdt: "500000",
      authoriseUmec: "3000000",
      authoriseUusdt: "300000",
      delegateBudgetUmec: "1500000",
    },
    // The agent's expiry and the round's deadlines the launch used: the ones the owner signed
    // in ME Pass, which every batch id depends on. The rehearsal has its own.
    dates: rehearse
      ? { agentExpiry: seconds("2027-01-31T00:00:00Z"), grantExpiry: "2026-12-20T00:00:00Z", approveBy: seconds("2026-12-18T12:00:00Z"), payBy: seconds("2026-12-19T12:00:00Z") }
      : { agentExpiry: seconds("2027-02-28T07:23:00Z"), grantExpiry: "2026-12-20T00:00:00Z", approveBy: seconds("2026-12-18T07:28:00Z"), payBy: seconds("2026-12-19T07:28:00Z") },
    round: {
      region,
      minKyc: 1,
      title: "Tab launch round",
      purpose: "Thanks to the people who launched Tab on ME Network.",
      payees: payees.map((p, i) => ({ address: p.address, did: p.did, amount: "100000", note: i === 0 ? "Launch round: Tab's owner" : "Launch round: Tab's service owner" })),
    },
  };
  // The agent's consent names the predicted book address and the owner's DID.
  const agentKey = await rawKeyFromFile(keyFile("agent"));
  const predicted = prepare(base).addresses;
  // On mainnet the launch artifacts must predict exactly the deployed addresses.
  if (deployed?.launch) {
    for (const [name, address] of Object.entries(deployed.addresses)) {
      if (predicted[name] !== address) throw new Error(`the launch artifacts predict ${name} at ${predicted[name]}; ${DEPLOYMENT_FILE} says ${address}`);
    }
  }
  const consent = await signDigest(consentDigest({ chainId: network.chainId, book: predicted["tab-book"], ownerDid: owner.did }), agentKey.privkey);
  return {
    ...base,
    agent: { pubkey: toBase64(agentKey.pubkey), consent: toBase64(consent), label: "Tab launch agent" },
    ...(deployed ? { upgrade: upgradeInput(deployed) } : {}),
  };
}

const input = await inputs();
const { batches, prepared } = buildBatches(input);
const chosen = option("--batch");
if (chosen && !batches[chosen]) {
  console.error(`error: --batch takes one of ${Object.keys(batches).join(", ")}`);
  process.exit(1);
}

// ---------------------------------------------------------------- chain status (keyless)

async function chainStatus() {
  const [latest, plan, node] = await Promise.all([
    rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest"),
    rest(network, "/cosmos/upgrade/v1beta1/current_plan"),
    rest(network, "/cosmos/base/tendermint/v1beta1/node_info"),
  ]);
  const height = Number(latest.body?.block?.header?.height ?? 0);
  const time = latest.body?.block?.header?.time ?? null;
  const upgrade = plan.body?.plan ?? null;
  return {
    height,
    time,
    app_version: node.body?.application_version?.version ?? null,
    chain_id: node.body?.default_node_info?.network ?? null,
    upgrade: upgrade ? { name: upgrade.name, height: Number(upgrade.height), blocks_left: Number(upgrade.height) - height } : null,
  };
}

async function balance(address, denom) {
  const { body } = await rest(network, `/cosmos/bank/v1beta1/balances/${address}`);
  return BigInt(body?.balances?.find((c) => c.denom === denom)?.amount ?? "0");
}

// ---------------------------------------------------------------- plan

function describe(m) {
  switch (m.type) {
    case "store":
      return `store ${m.artifact} (${m.bytes} bytes, sha256 ${m.sha256.slice(0, 12)}${m.built_from ? `, built from ${m.built_from.slice(0, 12)}` : ""})`;
    case "instantiate2":
      return `instantiate2 ${m.contract} -> ${m.address}, admin ${m.admin || "none"}`;
    case "execute": {
      const [name] = Object.keys(m.msg);
      return `${m.contract}.${name}${m.sender ? ` as ${m.sender}` : ""}`;
    }
    case "send":
      return `MsgSend to ${m.role}`;
    case "multi_send":
      return `MsgMultiSend to ${m.outputs.map((o) => o.role).join(", ")}`;
    case "authz_exec":
      return `MsgExec of ${m.msgs.map(describe).join(", ")}`;
    case "authz_grant":
      return "MsgGrant (settle_own, settle_batch_own on tab-book)";
    case "authz_revoke":
      return "MsgRevoke of the settlement grant";
    default:
      return m.type;
  }
}

function fundsOf(step) {
  const list = step.msgs.flatMap((m) => m.funds ?? m.amount ?? (m.outputs ? m.outputs.flatMap((o) => o.coins) : []).concat((m.msgs ?? []).flatMap((i) => i.funds ?? [])));
  return list.length === 0 ? "-" : list.map((c) => fmt(c.denom, c.amount)).join(" + ");
}

/**
 * Live simulated gas of the deploy batch's stores, and of each upgrade store
 * together with its migration sent as the registry (one simulated
 * transaction each, against today's state: the run simulates every migration
 * together once the codes are stored). Reads only; nothing after 90 s.
 */
async function simulateStores(batch) {
  if (batch.name !== "deploy" && batch.name !== "upgrade") return {};
  const out = {};
  const simulate = async () => {
    const deployer = await signerFromFile(network, network.mnemonicFile);
    if (batch.name === "upgrade") {
      const u = prepared.upgrade;
      for (const c of u.contracts) {
        const next = (await lastCodeId(network)) + 1;
        const store = storeMsg(deployer.address, gzipSync(artifactBytes(c.artifact), { level: 9 }));
        const sim = await simulateAs(network, [store, migrateMsg(u.addresses["tab-registry"], u.addresses[c.name], next, c.msg)]);
        out[`store ${c.name} ${u.release}`] = sim.ok ? `${sim.gas.toLocaleString("en-US")} for the store and its migration` : `REFUSED: ${sim.error}`;
      }
      return;
    }
    for (const s of batch.steps.filter((v) => v.id.startsWith("store "))) {
      const msg = toCosmos(s.msgs[0], deployer.address, { artifactBytes });
      out[s.id] = await deployer.client.simulate(deployer.address, [msg], "").catch((err) => `failed: ${err.message.slice(0, 80)}`);
    }
  };
  let timer;
  const timeout = new Promise((done) => {
    timer = setTimeout(() => done("timeout"), 90_000);
  });
  const outcome = await Promise.race([simulate().then(() => "done", (err) => err.message), timeout]);
  clearTimeout(timer);
  if (outcome !== "done") console.log(`   (live store simulation unavailable: ${outcome})`);
  return out;
}

/** Which batch sends each Tab key its gas money from the deployer. */
const FUNDED_BY = { "steward-1": "deploy", "steward-2": "deploy", operator: "services", agent: "owner", delegate: "owner" };
/** The upgrade batch tops the stewards up for itself and for a cancellation. */
const fundedBy = (batchName, role) => (UPGRADE_BATCHES.includes(batchName) && role.startsWith("steward") ? "upgrade" : FUNDED_BY[role]);

async function printPlan(name, { batch, id }) {
  const c = costs(batch);
  console.log(`\n== batch ${name}  id ${id}  ${batch.title}`);
  if (batch.provisional.length > 0) console.log(`   PROVISIONAL (cannot be sent):\n     ${batch.provisional.join("\n     ")}`);
  if (batch.release) {
    for (const c of prepared.upgrade.contracts) console.log(`   ${c.name.padEnd(13)} code ${c.from_code_id} -> ${c.artifact} ${c.sha256.slice(0, 12)} (${c.version}); migrate message ${JSON.stringify(c.msg)}`);
  }
  const sims = await simulateStores(batch);
  let n = 0;
  for (const s of batch.steps) {
    n += 1;
    if (s.kind === "wait") {
      console.log(`${String(n).padStart(3)}  ${s.id.padEnd(34)} wait: ${s.why}`);
      continue;
    }
    if (s.kind === "check") {
      console.log(`${String(n).padStart(3)}  ${s.id.padEnd(34)} read only: ${s.what}`);
      continue;
    }
    const who = s.kind === "human" ? `${s.signer.role} in ${s.signer.human}` : `${s.signer.role} (script)`;
    const sim = sims[s.id] === undefined ? "" : `; ${network.name} simulation now: ${String(sims[s.id]).startsWith("REFUSED") ? sims[s.id] : `gas ${sims[s.id]}`}`;
    console.log(`${String(n).padStart(3)}  ${s.id.padEnd(34)} ${who}`);
    console.log(`       ${s.msgs.map(describe).join("; ")}`);
    console.log(`       funds ${fundsOf(s)}; gas about ${s.est.gas.toLocaleString("en-US")}, fee about ${fmt("umec", s.est.fee_umec)}${sim}`);
    for (const mv of s.moves ?? []) console.log(`       moves ${fmt(mv.denom, mv.amount)} ${mv.from} -> ${mv.to}: ${mv.fate}`);
    if (s.where) console.log(`       where: ${s.where}`);
  }
  console.log(`   fees: ${fmt("umec", c.fees_umec)} in all (testnet gas), of which scripted ${fmt("umec", c.scripted_fees_umec)}; scripted fee ceiling ${fmt("umec", batch.fee_ceiling_umec)}`);
  for (const [fate, byDenom] of Object.entries(c.moved_by_fate)) {
    console.log(`   ${fate}: ${Object.entries(byDenom).map(([d, a]) => fmt(d, a)).join(" + ")} (${FATES[fate]})`);
  }
  for (const [role, byDenom] of Object.entries(c.needs_by_signer)) {
    const address = role === "owner (Keplr)" ? prepared.signers.owner.address : prepared.signers[role]?.address;
    if (fundedBy(name, role)) {
      const have = address ? await balance(address, "umec") : null;
      console.log(`   ${role} needs ${Object.entries(byDenom).map(([d, a]) => fmt(d, a)).join(", ")} in fees, from the ${fmt("umec", FUNDING_UMEC[role])} the ${fundedBy(name, role)} batch sends it${have === null ? "" : ` (holds ${fmt("umec", have)})`}`);
      continue;
    }
    const parts = [];
    for (const [denom, amount] of Object.entries(byDenom)) {
      const have = address && !address.startsWith("<") ? await balance(address, denom) : null;
      const short = have === null ? null : BigInt(amount) - have;
      parts.push(`${fmt(denom, amount)}${have === null ? "" : ` (holds ${fmt(denom, have)}${short > 0n ? `; send ${fmt(denom, short)} first` : ""})`}`);
    }
    console.log(`   ${role} needs ${parts.join(", ")}`);
  }
}

if (command === "plan") {
  const status = await chainStatus().catch((err) => ({ error: err.message }));
  console.log(`${network.name} (${network.chainId}): height ${status.height}, ${status.time}, app ${status.app_version}`);
  if (status.upgrade) console.log(`scheduled upgrade ${status.upgrade.name} at height ${status.upgrade.height} (${status.upgrade.blocks_left} blocks away): no batch starts within ${UPGRADE_GUARD_BLOCKS} blocks of it`);
  console.log(`contracts (instantiate2): ${Object.entries(prepared.addresses).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  const names = chosen ? [chosen] : Object.keys(batches);
  if (args.includes("--json")) {
    console.log(JSON.stringify(Object.fromEntries(names.map((k) => [k, batches[k]])), null, 2));
  } else {
    for (const k of names) await printPlan(k, batches[k]);
    const total = {};
    for (const k of names) {
      const c = costs(batches[k].batch);
      total.fees = (BigInt(total.fees ?? 0n) + BigInt(c.fees_umec)).toString();
      for (const [fate, byDenom] of Object.entries(c.moved_by_fate)) {
        total[fate] ??= {};
        for (const [d, a] of Object.entries(byDenom)) total[fate][d] = (BigInt(total[fate][d] ?? 0n) + BigInt(a)).toString();
      }
    }
    console.log(`\n== all batches: fees about ${fmt("umec", total.fees)}`);
    for (const [fate, byDenom] of Object.entries(total)) if (fate !== "fees") console.log(`   ${fate}: ${Object.entries(byDenom).map(([d, a]) => fmt(d, a)).join(" + ")}`);
    console.log("\nids:");
    for (const k of names) console.log(`   ${k.padEnd(15)} ${batches[k].id}${batches[k].batch.provisional.length ? "  (provisional)" : ""}`);
  }
  const out = option("--write");
  if (out) {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    const totals = Object.fromEntries(names.map((k) => [k, costs(batches[k].batch)]));
    writeFileSync(resolve(out), `${JSON.stringify({ network: network.name, planned_at: new Date().toISOString(), chain: status, addresses: prepared.addresses, ids: Object.fromEntries(names.map((k) => [k, batches[k].id])), costs: totals, batches: Object.fromEntries(names.map((k) => [k, batches[k].batch])) }, null, 2)}\n`);
    console.log(`wrote ${resolve(out)}`);
  }
  console.log("\nNothing was signed or sent.");
  process.exit(0);
}

// ---------------------------------------------------------------- records (no chain writes)

// Rewrites <network>-contracts.json and the per-contract views from the
// launch record, into --out (a rehearsal: never deploy/records, whose testnet
// files belong to the live testnet deployment).
if (command === "records") {
  const file = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, "utf8")) : null;
  if (!file?.batches?.deploy?.finished_at) {
    console.error(`error: ${recordFile} holds no finished deploy batch`);
    process.exit(1);
  }
  const out = option("--out") ?? (rehearse ? undefined : RECORDS_DIR);
  if (!out) {
    console.error("error: a rehearsal writes its deployment records only with --out <dir>");
    process.exit(1);
  }
  writeDeployment(file, resolve(out));
  console.log(`wrote ${network.name}-contracts.json and the contract views into ${resolve(out)}`);
  process.exit(0);
}

// ---------------------------------------------------------------- run: the gate

if (!chosen) {
  console.error("error: run needs --batch <name>");
  process.exit(1);
}
const { batch, id } = batches[chosen];
const refusal = approvalError(batch, option("--approved-batch"));
if (refusal) {
  console.error(`error: ${refusal}`);
  process.exit(1);
}

const status = await chainStatus();
if (status.chain_id !== network.chainId) throw new Error(`the node is on ${status.chain_id}, not ${network.chainId}`);
if (status.upgrade && status.upgrade.blocks_left < UPGRADE_GUARD_BLOCKS) {
  console.error(`error: upgrade ${status.upgrade.name} is ${status.upgrade.blocks_left} blocks away; start no batch across the halt`);
  process.exit(1);
}
if (Date.now() - Date.parse(status.time) > 120_000) {
  console.error(`error: the latest block is from ${status.time}; the chain looks halted`);
  process.exit(1);
}
const livePrice = await minGasPrice(network);
if (livePrice.numerator * GAS_PRICE.denominator !== GAS_PRICE.numerator * livePrice.denominator) {
  console.error(`error: the node's minimum gas price is ${livePrice.text}, the batch was approved at ${GAS_PRICE.text}`);
  process.exit(1);
}
console.log(`batch ${chosen} (${id}) approved; ${network.name} height ${status.height}`);

// ---------------------------------------------------------------- run: signers and record

// Two runs at once would each write the record back over the other's steps.
try {
  lockRecord(recordFile);
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
const record = new Record(recordFile, { network: network.name, chain_id: network.chainId });
const { data } = record;
data.batches ??= {};
data.refs ??= {};
data.humans ??= {};
data.contracts ??= prepared.addresses;
// An upgrade batch is recorded under its release too ("upgrade v2"), so a later release starts afresh.
const entryKey = batch.release ? `${chosen} ${batch.release}` : chosen;
const entry = (data.batches[entryKey] ??= { id, started_at: new Date().toISOString() });
if (entry.id !== id) {
  console.error(`error: the record ran batch ${entryKey} as ${entry.id}; it is planned now as ${id}. Investigate before sending anything.`);
  process.exit(1);
}
if (batch.release && entry.finished_at) {
  console.log(`batch ${entryKey} finished at ${entry.finished_at}; nothing to do`);
  process.exit(0);
}
// The plan the upgrade batch queues, which its apply batch is built from afterwards.
if (chosen === "upgrade") entry.plan ??= batch.upgrade;
record.save();

const run = await new Run(network, record).init();
// Only scripted steps count against the ceiling; a person pays their own fees.
const scriptedLabels = new Set(batch.steps.filter((s) => s.kind === "tx").map((s) => `${chosen}: ${s.id}`));
const spent = Object.entries(data.txs)
  .filter(([label]) => scriptedLabels.has(label))
  .reduce((n, [, t]) => n + BigInt(t.fee_umec ?? 0), 0n);
run.feeBudget = { left: BigInt(batch.fee_ceiling_umec) - spent };

const signers = {};
async function signerFor(role) {
  if (signers[role]) return signers[role];
  const standIns = { owner: "owner-a", "owner (Keplr)": "owner-a", "service owner": "services" };
  const file = role === "deployer" ? network.mnemonicFile : standIns[role] ? resolve(KEYS_DIR, "testnet", `${standIns[role]}.mnemonic`) : keyFile(role);
  const s = await signerFromFile(network, file);
  const planned = role === "owner (Keplr)" ? prepared.signers.owner.address : prepared.signers[role].address;
  if (s.address !== planned) throw new Error(`the key for ${role} is ${s.address}, the batch names ${planned}`);
  registerAuthzTypes(s.client.registry);
  signers[role] = s;
  return s;
}

// Scripted signers must hold what their steps need (testnet gas, so a high figure).
{
  const c = costs(batch);
  for (const [role, byDenom] of Object.entries(c.needs_by_signer)) {
    const human = batch.steps.some((s) => s.signer?.role === role && s.kind === "human");
    if (human && !rehearse) continue;
    const address = role === "owner (Keplr)" ? prepared.signers.owner.address : prepared.signers[role].address;
    for (const [denom, amount] of Object.entries(byDenom)) {
      const have = await balance(address, denom);
      // Keys this batch funds itself are checked after their funding step.
      const fundedHere = batch.steps.some((s) => s.kind === "tx" && s.msgs.some((m) => m.to === address || m.outputs?.some((o) => o.address === address)));
      if (have < BigInt(amount) && !fundedHere) {
        console.error(`error: ${role} ${address} holds ${fmt(denom, have)}; this batch needs about ${fmt(denom, amount)}. Send ${fmt(denom, BigInt(amount) - have)} to it first.`);
        process.exit(2);
      }
    }
  }
}

// ---------------------------------------------------------------- run: runtime values

const book = prepared.addresses["tab-book"];

async function claimValues(step) {
  const agent = await rawKeyFromFile(keyFile("agent"));
  const issuedAt = await chainSeconds(network);
  const items = step.msgs[0].msg.record_deliveries.items;
  const next = {};
  const out = [];
  for (const item of items) {
    if (next[item.service_id] === undefined) {
      const { nonce } = await smart(network, book, { nonce: { agent: item.agent, service_id: item.service_id } });
      next[item.service_id] = BigInt(nonce) + 1n;
    }
    const nonce = next[item.service_id];
    next[item.service_id] += 1n;
    const digest = claimDigest({ chainId: network.chainId, book, serviceId: item.service_id, agent: item.agent, denom: item.denom, tool: item.tool, units: item.units, unitPrice: item.expected_unit_price, issuedAt, nonce });
    out.push({ issued_at: issuedAt, nonce: Number(nonce), signature: toBase64(await signDigest(digest, agent.privkey)) });
  }
  return out;
}

const roundId = () => data.refs["create round#round_id"];
/**
 * The tree a round is sealed with: the planned lines, or, with `--tree
 * <file>`, the tree document the app published for the round (`{v, round_id,
 * split_version, root, line_count, total, lines}`). Either is checked against
 * the root on chain before anything is claimed.
 */
function plannedTree(round) {
  const file = option("--tree");
  let lines = roundLines(prepared);
  if (file) {
    const doc = JSON.parse(readFileSync(resolve(file), "utf8"));
    if (Number(doc.round_id) !== Number(round.id) || Number(doc.split_version) !== Number(round.split_version)) throw new Error(`${file} is round ${doc.round_id} version ${doc.split_version}, not round ${round.id} version ${round.split_version}`);
    lines = doc.lines.map((l) => ({ address: l.address, did: l.did, amount: String(l.amount), note_hash: String(l.note_hash).toLowerCase() }));
  }
  const tree = merkleTree(round.id, round.split_version, lines);
  if (round.root && toHex(tree.root) !== String(round.root).toLowerCase()) {
    throw new Error(
      `round ${round.id} is sealed with root ${round.root}, but ${file ? file : "the planned lines"} give ${toHex(tree.root)}.` +
        (file ? "" : " Download the round's published tree from its page in the app and run again with --tree <file>."),
    );
  }
  return { lines, tree };
}

/** Fills `$runtime` placeholders of a scripted step. */
async function filler(step) {
  const msg = step.msgs[0]?.msg ?? {};
  if (msg.record_deliveries) {
    const values = await claimValues(step);
    return (what, path) => {
      const i = path[path.indexOf("items") + 1];
      return values[i][path.at(-1)];
    };
  }
  if (msg.claim) {
    const { round } = await smart(network, prepared.addresses["tab-rounds"], { round: { round_id: roundId() } });
    const { lines, tree } = plannedTree(round);
    if (lines.length !== round.line_count || tree.total.toString() !== round.total) throw new Error(`round ${round.id} holds ${round.line_count} lines and ${round.total}; the tree has ${lines.length} and ${tree.total}`);
    const claims = lines.map((l, index) => ({ index, address: l.address, did: l.did, amount: l.amount, note_hash: l.note_hash, proof: tree.proofs[index].map(toHex) }));
    return () => claims;
  }
  return () => undefined;
}

/** `$app` values a stand-in fills in a rehearsal (the app computes them for a person). */
async function rehearsalAppValues(step) {
  const msg = step.msgs[0].msg ?? {};
  const lines = roundLines(prepared);
  const linesHash = toHex(createHash("sha256").update(JSON.stringify(lines)).digest());
  if (msg.propose_split) return { "SHA-256 of the records the split was built from": linesHash, "SHA-256 of the draft as reviewed": noteHashHex("no AI draft in the rehearsal") };
  if (msg.seal_tree || msg.approve_split) {
    const { round } = await smart(network, prepared.addresses["tab-rounds"], { round: { round_id: roundId() } });
    const { tree } = plannedTree(round);
    const rootHex = toHex(tree.root);
    const split = toHex(treeSplitHash({ roundId: round.id, splitVersion: round.split_version, rootHex, lineCount: lines.length, total: tree.total }));
    return { "the root of the lines below for this round id and split version": rootHex, "the tree split hash the app shows": split };
  }
  return {};
}

function fillApp(value, values) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Object.keys(value).length === 1 && value.$app !== undefined) {
      if (!(value.$app in values)) throw new Error(`no rehearsal value for ${value.$app}`);
      return values[value.$app];
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillApp(v, values)]));
  }
  if (Array.isArray(value)) return value.map((v) => fillApp(v, values));
  return value;
}

// ---------------------------------------------------------------- run: outputs and checks

function captureOutputs(step, events) {
  const label = step.id;
  for (const out of step.outputs ?? []) {
    if (out === "code_id") {
      const id = Number(eventsOf(events, "store_code")[0]?.code_id);
      if (!Number.isSafeInteger(id)) throw new Error(`${label}: no store_code.code_id`);
      data.refs[`${label}#code_id`] = id;
    }
    if (out === "proposal_id") {
      const id = eventsOf(events, "wasm").map((a) => a.proposal_id).find(Boolean);
      if (!id) throw new Error(`${label}: no proposal_id`);
      data.refs[`${label}#proposal_id`] = Number(id);
    }
    if (out === "change_id") {
      const queued = eventsOf(events, "wasm-tab_change_queued");
      if (queued.length === 0) throw new Error(`${label}: no tab_change_queued`);
      queued.forEach((q, i) => {
        data.refs[`${label}#change_id[${i}]`] = Number(q.change_id);
      });
      data.refs[`${label}#eta`] = Math.max(...queued.map((q) => Number(q.eta)));
    }
  }
  record.save();
}

/** Whether two lists hold the same items in any order. */
const sameSet = (a, b) => JSON.stringify(a.map((v) => JSON.stringify(v)).sort()) === JSON.stringify(b.map((v) => JSON.stringify(v)).sort());

/** Whether a human step's effect is on chain; fills its outputs. */
async function humanDone(step) {
  const m = step.msgs[0];
  const msg = m.msg ?? {};
  const o = prepared.people.owner;
  const at = (contract, q) => smart(network, prepared.addresses[contract], q);
  if (msg.register_service) {
    const r = msg.register_service;
    const s = await at("tab-registry", { service: { service_id: r.service_id } }).then((v) => v.service).catch(() => null);
    if (!s) return false;
    const same = s.owner === step.signer.address && s.operator === r.operator && s.settlement_window_secs === r.settlement_window_secs && s.dispute_window_secs === r.dispute_window_secs && sameSet(s.collections, r.collections);
    if (!same) throw new Error(`${r.service_id} is registered, but not as planned: ${JSON.stringify(s)}`);
    for (const denom of ["umec", "uusdt"]) {
      const want = r.prices.filter((p) => p.denom === denom);
      const billing = await at("tab-registry", { billing: { service_id: r.service_id, denom, tools: want.map((p) => p.tool) } });
      const got = JSON.stringify(billing.prices ?? billing);
      for (const p of want) if (!got.includes(p.unit_price)) throw new Error(`${r.service_id} ${p.tool} ${denom}: the registry's price is not ${p.unit_price} (${got})`);
    }
    return true;
  }
  if (msg.register_owner) {
    const r = await at("tab-book", { owner_by_address: { address: o.address } }).catch(() => null);
    return r?.owner?.did === o.did;
  }
  if (msg.add_agent) {
    const r = await at("tab-book", { agent: { agent: msg.add_agent.agent } }).catch(() => null);
    if (!r) return false;
    const a = r.agent ?? r;
    if (a.did !== o.did || a.revoked) throw new Error(`the agent ${msg.add_agent.agent} belongs to ${a.did} or is revoked`);
    // The caps and expiry the batch counts on; a different agent needs update_agent first.
    const caps = Object.fromEntries(a.caps.map((c) => [c.denom, c.max_spend]));
    const wantCaps = Object.fromEntries(msg.add_agent.caps.map((c) => [c.denom, c.max_spend]));
    if (JSON.stringify(caps, Object.keys(wantCaps).sort()) !== JSON.stringify(wantCaps, Object.keys(wantCaps).sort()) || Number(a.expiry) !== msg.add_agent.expiry) {
      throw new Error(`the agent was added with caps ${JSON.stringify(caps)} and expiry ${a.expiry}, the batch plans ${JSON.stringify(wantCaps)} and ${msg.add_agent.expiry}; update the agent in the app (Agents) to match, then run again`);
    }
    return true;
  }
  if (msg.settle_batch || msg.settle) {
    const items = msg.settle_batch ? msg.settle_batch.items : [msg.settle];
    for (const it of items) {
      const { tab } = await at("tab-book", { tab: { did: it.did, service_id: it.service_id, denom: it.denom } });
      if (Number(tab.settled_seq) < it.through_seq) return false;
    }
    return true;
  }
  if (msg.open_dispute) {
    const { did, service_id, denom, seq } = msg.open_dispute;
    return Boolean(await at("tab-book", { dispute: { did, service_id, denom, seq } }).catch(() => null));
  }
  if (msg.deposit) {
    const ledger = await at("tab-bond", { ledger: { service_id: msg.deposit.service_id } });
    const p = ledger.positions.find((v) => v.denom === m.funds[0].denom);
    return Boolean(p) && BigInt(p.staked) >= BigInt(m.funds[0].amount);
  }
  if (msg.request_withdraw) {
    const r = msg.request_withdraw;
    const ledger = await at("tab-bond", { ledger: { service_id: r.service_id } });
    const p = ledger.positions.find((v) => v.denom === r.denom);
    if (!p || BigInt(p.pending) === 0n) return false;
    if (BigInt(p.pending) !== BigInt(r.amount)) throw new Error(`${r.service_id}'s Bond has ${p.pending} ${r.denom} pending, the batch plans ${r.amount}; cancel the withdrawal in the app (Services, ${r.service_id}, Bond) and request the whole Bond again`);
    data.refs[`${step.id}#notice_ends`] = Number(p.notice_ends);
    record.save();
    return true;
  }
  if (m.type === "authz_grant" || m.type === "authz_revoke") {
    const { body } = await rest(network, `/cosmos/authz/v1beta1/grants?granter=${m.granter}&grantee=${m.grantee}`);
    const held = (body?.grants ?? []).some((g) => String(g.authorization?.["@type"] ?? "").endsWith("ContractExecutionAuthorization"));
    return m.type === "authz_grant" ? held : !held;
  }
  if (msg.create_round) {
    const { rounds } = await at("tab-rounds", { rounds: { start_after: null, limit: 100 } });
    const mine = rounds.filter((r) => r.creator === o.address && r.title === msg.create_round.title && r.mode === "merkle" && r.status !== "cancelled");
    if (mine.length === 0) return false;
    const r = mine.at(-1);
    const c = msg.create_round;
    const got = { region: r.region, min_kyc: r.min_kyc, denom: r.denom, pool: r.pool, approvers: r.approvers.map((v) => v.address), quorum: r.quorum, approve_by: Number(r.approve_by), pay_by: Number(r.pay_by), refund_to: r.refund_to };
    const want = { region: c.region, min_kyc: c.min_kyc, denom: c.denom, pool: m.funds[0].amount, approvers: c.approvers, quorum: c.quorum, approve_by: c.approve_by, pay_by: c.pay_by, refund_to: c.refund_to };
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`round ${r.id} is not the planned round: ${JSON.stringify(got)} against ${JSON.stringify(want)}; cancel it in the app and create it again`);
    data.refs["create round#round_id"] = r.id;
    record.save();
    return true;
  }
  const round = roundId() === undefined ? null : (await at("tab-rounds", { round: { round_id: roundId() } })).round;
  if (msg.propose_split) return Boolean(round) && round.split_version >= 1 && round.status !== "open";
  if (msg.seal_tree) {
    if (!round || !round.root) return false;
    plannedTree(round); // throws, with what to do, when the sealed root is not the tree in use
    if (round.line_count !== msg.seal_tree.line_count || round.total !== msg.seal_tree.total) {
      throw new Error(`round ${round.id} is sealed with ${round.line_count} lines and ${round.total}, the batch plans ${msg.seal_tree.line_count} and ${msg.seal_tree.total}; cancel it in the app and start again`);
    }
    return true;
  }
  if (msg.approve_split) {
    const { approvals } = await at("tab-rounds", { approvals: { round_id: roundId() } });
    return JSON.stringify(approvals).includes(step.signer.address) || round?.status === "approved" || round?.status === "closed";
  }
  throw new Error(`no check for human step ${step.id}`);
}

/**
 * The transaction a person signed for a human step: the latest successful one
 * from the step's signer to the step's contract whose message is the step's
 * kind (RPC tx_search by signer, then the decoded body over REST), not already recorded
 * under another label. Recorded like a scripted one, marked as signed by a
 * person, so the run records list every launch transaction.
 */
async function humanTx(step, label) {
  const m = step.msgs[0];
  const kind = Object.keys(m.msg ?? {})[0];
  if (m.type !== "execute" || !kind) return undefined;
  const contract = m.address;
  // By signer only: the node does not index contract addresses; the decoded body is matched below.
  const query = encodeURIComponent(`"message.sender='${step.signer.address}'"`);
  const response = await fetch(`${network.rpc}/tx_search?query=${query}&per_page=100&order_by=%22desc%22`, { signal: AbortSignal.timeout(30_000) });
  const found = (await response.json())?.result?.txs ?? [];
  const taken = new Set(Object.entries(data.txs).filter(([other]) => other !== label).map(([, t]) => t.hash));
  for (const t of found) {
    if (t.tx_result?.code !== 0 || taken.has(t.hash)) continue;
    const { body } = await rest(network, `/cosmos/tx/v1beta1/txs/${t.hash}`);
    const msgs = body?.tx?.body?.messages ?? [];
    if (!msgs.some((v) => v.contract === contract && v.msg && Object.keys(v.msg)[0] === kind)) continue;
    const fee = (body.tx.auth_info?.fee?.amount ?? []).find((c) => c.denom === "umec")?.amount ?? "0";
    return {
      hash: t.hash,
      height: Number(t.height),
      signer: step.signer.address,
      signed_by: `${step.signer.role} in ${step.signer.human}`,
      gas_wanted: Number(t.tx_result.gas_wanted),
      gas_used: Number(t.tx_result.gas_used),
      fee_umec: fee,
      link: txLink(network, t.hash),
      at: body.tx_response?.timestamp ?? new Date().toISOString(),
    };
  }
  return undefined;
}

/** Whether `got` holds everything `want` says, at every depth. */
function covers(got, want) {
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((item, i) => covers(got[i], item));
  if (want && typeof want === "object") return got !== null && typeof got === "object" && Object.keys(want).every((k) => covers(got[k], want[k]));
  return JSON.stringify(got) === JSON.stringify(want);
}

async function readBack(step) {
  let afterChecks;
  const checks = {};
  const expect = (what, got, want) => {
    checks[what] = JSON.stringify(got) === JSON.stringify(want) ? "ok" : { got, want };
  };
  const A = prepared.addresses;
  if (chosen === "deploy") {
    const deploySteps = batch.steps.filter((s) => s.id.startsWith("instantiate "));
    for (const s of deploySteps) {
      const m = s.msgs[0];
      const info = await contractInfo(network, m.address);
      expect(`${m.contract} code`, Number(info?.code_id), data.refs[`store ${m.contract}#code_id`]);
      expect(`${m.contract} admin`, info?.admin ?? "", m.admin);
      expect(`${m.contract} creator`, info?.creator, prepared.signers.deployer.address);
      const code = await rest(network, `/cosmwasm/wasm/v1/code/${info?.code_id}`);
      expect(`${m.contract} code hash`, String(code.body?.code_info?.data_hash ?? "").toLowerCase(), prepared.artifacts[m.contract].sha256);
      if (m.contract === "curation") {
        expect("curation threshold", await smart(network, m.address, { threshold: {} }), { absolute_count: { weight: 2, total_weight: 3 } });
        const voters = (await smart(network, m.address, { list_voters: {} })).voters.map((v) => [v.addr, v.weight]).sort();
        expect("curation voters", voters, ["steward-1", "steward-2", "steward-3"].map((r) => [prepared.signers[r].address, 1]).sort());
      } else {
        const config = await smart(network, m.address, { config: {} });
        const got = Object.fromEntries(Object.keys(m.msg).map((k) => [k, config[k]]));
        // A field a later code version defaults inside an entry is allowed.
        checks[`${m.contract} config`] = covers(got, m.msg) ? "ok" : { got, want: m.msg };
      }
    }
  } else if (chosen === "services") {
    for (const s of prepared.services) {
      const svc = (await smart(network, A["tab-registry"], { service: { service_id: s.service_id } })).service;
      expect(`${s.service_id} tier`, svc.tier, "curated");
      expect(`${s.service_id} owner`, svc.owner, prepared.people.serviceOwner.address);
      const ledger = await smart(network, A["tab-bond"], { ledger: { service_id: s.service_id } });
      const p = ledger.positions.find((v) => v.denom === "umec");
      expect(`${s.service_id} Bond`, p?.staked, prepared.amounts.bondUmec);
    }
  } else if (chosen === "owner" || chosen === "usdt") {
    const o = prepared.people.owner;
    const { owner } = await smart(network, A["tab-book"], { owner_by_address: { address: o.address } });
    expect("owner delinquent tabs", owner.delinquent_tabs, 0);
    const { tabs } = await smart(network, A["tab-book"], { tabs: { did: o.did, start_after: null, limit: 30 } });
    for (const t of tabs) expect(`tab ${t.service_id} ${t.denom}: nothing open`, t.open, "0");
    if (chosen === "owner" && prepared.delegation) {
      const { body } = await rest(network, `/cosmos/authz/v1beta1/grants?granter=${o.address}&grantee=${prepared.signers.delegate.address}`);
      expect("settlement grant revoked", (body?.grants ?? []).length, 0);
    }
  } else if (chosen === "exit") {
    const e = prepared.exit;
    const o = prepared.people.owner;
    if (step.id === "before the request") {
      // The owner run's settlement with this service was paid while its whole Bond was free.
      const { records } = await smart(network, A["tab-book"], { history: { did: o.did, denom: e.denom, start_after: null, limit: 100 } });
      const mine = records.filter((r) => r.record.service_id === e.service_id);
      expect(`a settlement with ${e.service_id} on chain`, mine.length > 0, true);
      // Bonded only at the denom's min_bond (a rehearsal's small Bonds are below it).
      const minBond = prepared.params.credit.find((c) => c.denom === e.denom)?.min_bond ?? "0";
      if (BigInt(prepared.amounts.bondUmec) >= BigInt(minBond)) expect(`every settlement with ${e.service_id} recorded as bonded`, mine.every((r) => r.record.bonded), true);
    } else {
      const ledger = await smart(network, A["tab-bond"], { ledger: { service_id: e.service_id } });
      const p = ledger.positions.find((v) => v.denom === e.denom);
      expect(`${e.service_id} Bond pending`, p?.pending, e.amount);
      expect(`${e.service_id} Bond free`, p?.free, "0");
      const ends = data.refs["request withdrawal#notice_ends"];
      expect(`${e.service_id} notice ends as recorded`, p?.notice_ends, ends);
      if (ends) console.log(`${e.service_id}: ${fmt(e.denom, e.amount)} is under notice; the service owner may withdraw it from ${new Date(ends * 1000).toISOString()} (Services, ${e.service_id}, Bond, Withdraw)`);
    }
  } else if (chosen === "round") {
    const { round } = await smart(network, A["tab-rounds"], { round: { round_id: roundId() } });
    expect("round status", round.status, "closed");
    expect("round paid", round.paid, round.total);
  } else if (chosen === "harden") {
    const config = await smart(network, A["tab-registry"], { config: {} });
    expect("registry timelock", config.timelock_secs, MAINNET.registry_timelock_secs);
  } else if (UPGRADE_BATCHES.includes(chosen)) {
    const outcome = await upgradeCheck(step, checks, expect);
    if (outcome === "done before") return;
    afterChecks = outcome;
  }
  // Each check step keeps its own result (the exit batch reads before and after its request).
  const entry = data.batches[entryKey];
  if (batch.steps.filter((s) => s.kind === "check").length > 1) entry.readbacks = { ...entry.readbacks, [step.id]: { at: new Date().toISOString(), checks } };
  else entry.readback = { at: new Date().toISOString(), checks };
  record.save();
  const bad = Object.entries(checks).filter(([, v]) => v !== "ok");
  for (const [what, v] of bad) console.error(`MISMATCH ${what}: ${JSON.stringify(v)}`);
  if (bad.length > 0) process.exit(1);
  console.log(`${step.id}: ${Object.keys(checks).length} checks ok`);
  if (typeof afterChecks === "function") afterChecks();
}

// ---------------------------------------------------------------- run: upgrade checks

/** Rewrites mainnet-contracts.json through `change` (never on a rehearsal, which has no deployment file). */
function updateDeployment(change, { views = false } = {}) {
  if (rehearse) return;
  const doc = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
  change(doc);
  writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(doc, null, 2)}\n`);
  if (views) writeContractViews(network, doc);
  console.log(`updated ${DEPLOYMENT_FILE}`);
}

const when = (secs) => new Date(secs * 1000).toISOString();
/**
 * A generous allowance for what one apply_change adds around the migration it
 * sends: on testnet a tab-book apply used about 280,000 gas, and the same
 * migration simulated alone as the registry about 267,000.
 */
const APPLY_CHANGE_OVERHEAD_GAS = 150_000;

/**
 * The checks of an upgrade batch's check step, added to `checks`. Returns
 * "done before" for a check whose step's transaction this record already
 * holds (it passed then; the state has moved on since), or a function to run
 * once every check passed (it records the outcome in mainnet-contracts.json).
 * Before the changes' eta the apply check stops the run with exit 4 and says
 * when to run again.
 */
async function upgradeCheck(step, checks, expect) {
  // The approved batch's own plan (its id names exactly this), with each code's
  // size and build commit from the tree when the tree holds that same code.
  const fromTree = (c) => prepared.upgrade.contracts.find((p) => p.name === c.name && p.sha256 === c.sha256) ?? {};
  const u = { ...batch.upgrade, contracts: batch.upgrade.contracts.map((c) => ({ ...fromTree(c), ...c })) };
  const r = batch.release;
  const A = batch.contracts;
  const registry = A["tab-registry"];
  const entry = data.batches[entryKey];
  const codeOf = (c) => data.refs[`store ${c.name} ${r}#code_id`];
  const changeOf = (i) => data.refs[`curation execute upgrade ${r}#change_id[${i}]`];
  if (chosen !== "upgrade" && u.contracts.some((c, i) => changeOf(i) === undefined || (chosen === "upgrade-apply" && codeOf(c) === undefined))) {
    throw new Error(`${recordFile} holds no change ids for ${r}: run batch upgrade first`);
  }
  // Broadcast counts as sent: a transaction still unconfirmed may already have acted.
  const sent = (stepId) => run.done(`${chosen}: ${stepId}`) || Boolean(data.pending[`${chosen}: ${stepId}`]);
  const ok = (what, pass, got) => {
    checks[what] = pass ? "ok" : { got };
  };

  if (step.id === `before queueing ${r}`) {
    if (sent(`curation propose upgrade ${r}`)) return "done before";
    const queued = await queuedChanges(network, registry);
    for (const c of u.contracts) {
      expect(`${c.name} stored code ${codeOf(c)} hash`, await codeHash(network, codeOf(c)), c.sha256);
      const info = await contractInfo(network, A[c.name]);
      expect(`${c.name} runs code ${c.from_code_id}`, Number(info?.code_id), c.from_code_id);
      expect(`${c.name} admin is the registry`, info?.admin, registry);
      const v = await cw2(network, A[c.name]);
      expect(`${c.name} cw2 name`, v?.contract, c.name);
      ok(`${c.name} cw2 version no newer than ${c.version}`, Boolean(v) && compareVersions(v.version, c.version) <= 0, v?.version);
      expect(`${c.name}: no migrate queued already`, queued.filter((q) => q.kind === "migrate" && q.contract === A[c.name]).map((q) => q.id), []);
    }
    const sim = await simulateAs(network, u.contracts.map((c) => migrateMsg(registry, A[c.name], codeOf(c), c.msg)));
    ok("every migration, simulated together as the registry", sim.ok, sim.error);
    if (sim.ok) {
      entry.simulated_migrations_gas = sim.gas;
      // The apply batch's ceiling is part of its id: queue nothing it could not pay to apply.
      const applyCeiling = BigInt(batches["upgrade-apply"].batch.fee_ceiling_umec);
      const applyGas = sim.gas + APPLY_CHANGE_OVERHEAD_GAS * u.contracts.length;
      const fee = BigInt(feeFor(network, run.price, applyGas).amount[0].amount);
      // Half the ceiling at most: state grows during the wait, and so does the migrations' gas.
      ok(`upgrade-apply's fee ceiling (${applyCeiling} umec) covers twice the apply as simulated (about ${fee} umec)`, 2n * fee <= applyCeiling, { gas: applyGas, fee: fee.toString() });
    }
    return undefined;
  }

  if (step.id === `read back queued ${r}`) {
    const { migrate_delay_secs: delay } = await smart(network, registry, { config: {} });
    const entries = [];
    for (const [i, c] of u.contracts.entries()) {
      const change = await queuedChange(network, registry, changeOf(i));
      for (const [k, pass] of Object.entries(queuedAsPlanned(change, { contract: A[c.name], code_id: codeOf(c), msg: c.msg }, delay))) ok(`${c.name} change ${changeOf(i)}: ${k.replaceAll("_", " ")}`, pass, change);
      if (change) entries.push({ name: c.name, code_id: codeOf(c), artifact: c.artifact, sha256: c.sha256, built_from: c.built_from, bytes: c.bytes, change_id: change.id, eta: change.eta, expires_at: change.expires_at, msg: c.msg, reason: `${r} upgrade, batch upgrade ${id}`, at: new Date().toISOString() });
    }
    return () => {
      const eta = Math.max(...entries.map((e) => e.eta));
      const expires = Math.min(...entries.map((e) => e.expires_at));
      entry.window = { eta, expires_at: expires };
      record.save();
      console.log(`queued: changes ${entries.map((e) => e.change_id).join(", ")} apply from ${when(eta)} until ${when(expires)}: run batch upgrade-apply inside that window`);
      updateDeployment((doc) => recordQueued(doc, entries));
    };
  }

  if (step.id === `before applying ${r}`) {
    if (sent(`apply ${r}`)) return "done before";
    const changes = [];
    for (const [i, c] of u.contracts.entries()) {
      const change = await queuedChange(network, registry, changeOf(i));
      changes.push(change);
      const q = queuedAsPlanned(change, { contract: A[c.name], code_id: codeOf(c), msg: c.msg }, u.migrate_delay_secs);
      for (const k of ["queued", "migrates_contract", "to_code", "with_message"]) ok(`${c.name} change ${changeOf(i)}: ${k.replaceAll("_", " ")}`, q[k], change);
      const info = await contractInfo(network, A[c.name]);
      expect(`${c.name} still runs code ${c.from_code_id}`, Number(info?.code_id), c.from_code_id);
    }
    if (Object.values(checks).some((v) => v !== "ok")) return undefined;
    const eta = Math.max(...changes.map((c) => c.eta));
    const expires = Math.min(...changes.map((c) => c.expires_at));
    let now = await chainSeconds(network);
    if (now > expires) {
      ok(`inside the apply window (it closed at ${when(expires)}: cancel or prune the changes and queue the migrations again)`, false, when(now));
      return undefined;
    }
    if (now <= eta) {
      if (eta - now > waitMinutes * 60) {
        console.log(`\nnot yet: the changes apply from ${when(eta)} until ${when(expires)} (chain time now ${when(now)}); run this again then, or with --wait <minutes>`);
        process.exit(4);
      }
      now = await untilChainTime(network, eta + 1, `the migrate delay of changes ${changes.map((c) => c.id).join(", ")}`);
    }
    // The state each migration starts from, for the read-back.
    entry.before = {};
    for (const c of u.contracts) {
      const info = await contractInfo(network, A[c.name]);
      entry.before[c.name] = { at: new Date().toISOString(), code_id: Number(info.code_id), admin: info.admin, cw2: await cw2(network, A[c.name]), config: await smart(network, A[c.name], { config: {} }) };
    }
    ok(`inside the apply window (${when(eta)} to ${when(expires)})`, now > eta && now <= expires, when(now));
    return undefined;
  }

  if (step.id === `read back ${r}`) {
    const applied = [];
    for (const c of u.contracts) {
      const before = entry.before?.[c.name];
      if (!before) throw new Error(`the record keeps no state from before ${c.name}'s migration; it was applied outside this batch`);
      const history = await codeHistory(network, A[c.name]);
      const got = migrationChecks({
        planned: { code_id: codeOf(c), admin: before.admin, msg: c.msg, version: c.version, config: c.config },
        info: await contractInfo(network, A[c.name]),
        history,
        cw2Before: before.cw2,
        cw2After: await cw2(network, A[c.name]),
        configBefore: before.config,
        configAfter: await smart(network, A[c.name], { config: {} }),
      });
      for (const [k, pass] of Object.entries(got)) ok(`${c.name} ${k.replaceAll("_", " ")}`, pass, k.startsWith("config") ? undefined : history.at(-1));
      applied.push(c);
    }
    return () =>
      updateDeployment(
        (doc) => {
          const at = new Date().toISOString();
          for (const c of applied) {
            // Size and build commit as recorded when the code was stored and queued.
            const q = doc.queued_upgrades?.[c.name] ?? {};
            recordApplied(doc, { name: c.name, code: { artifact: c.artifact, sha256: c.sha256, built_from: q.built_from ?? c.built_from, bytes: q.bytes ?? c.bytes, code_id: codeOf(c) }, reason: `${r} upgrade, batch upgrade-apply ${id}`, config: c.config, at });
          }
        },
        { views: true },
      );
  }

  if (step.id === `before cancelling ${r}`) {
    if (sent(`curation propose cancel ${r}`)) return "done before";
    entry.before = {};
    for (const [i, c] of u.contracts.entries()) {
      const change = await queuedChange(network, registry, changeOf(i));
      ok(`${c.name} change ${changeOf(i)}: queued`, change !== null, changeOf(i));
      ok(`${c.name} change ${changeOf(i)}: a migrate of ${c.name}`, change?.kind === "migrate" && change.contract === A[c.name], change);
      entry.before[c.name] = { code_id: Number((await contractInfo(network, A[c.name]))?.code_id) };
    }
    return undefined;
  }

  if (step.id === `read back cancelled ${r}`) {
    for (const [i, c] of u.contracts.entries()) {
      ok(`${c.name} change ${changeOf(i)} no longer queued`, (await queuedChange(network, registry, changeOf(i))) === null, changeOf(i));
      expect(`${c.name} still runs the code it ran`, Number((await contractInfo(network, A[c.name]))?.code_id), entry.before?.[c.name]?.code_id);
    }
    return () => updateDeployment((doc) => recordCancelled(doc, u.contracts.map((c) => c.name), { at: new Date().toISOString(), reason: `cancelled by curation, batch upgrade-cancel ${id}` }));
  }
  throw new Error(`no check for upgrade step ${step.id}`);
}

/**
 * After the deploy batch: deploy/records/mainnet-contracts.json in the shape
 * testnet's deploy.mjs writes (so `pnpm verify:chain` and verify-onchain-code
 * read mainnet back the same way), and the per-contract views the app's
 * deployments generator reads. A registry change applied through the
 * timelock since instantiation (the harden batch) is kept under
 * `parameters.applied`, which `verify:chain` lays over the instantiation.
 */
function writeDeployment(data, dir = RECORDS_DIR) {
  // Rebuilt from the launch alone, it would drop every upgrade recorded since.
  const file = resolve(dir, `${network.name}-contracts.json`);
  if (existsSync(file)) {
    const old = JSON.parse(readFileSync(file, "utf8"));
    if ((old.superseded_codes ?? []).length > 0 || old.queued_upgrades || old.cancelled_upgrades) {
      throw new Error(`${file} records upgrades since the launch; it is kept as it is (the upgrade batches update it themselves)`);
    }
  }
  const batch = batches.deploy.batch;
  const deployment = {
    network: network.name,
    chain_id: network.chainId,
    about: `Tab's ${network.name} deployment, written by deploy/mainnet.mjs from the approved deploy batch ${data.batches.deploy.id}; every launch step is in ${network.name}-launch.json.`,
    generation: prepared.generation,
    deployer: prepared.signers.deployer.address,
    deployer_link: `${network.explorer}/en-US/accountDetails/${prepared.signers.deployer.address}`,
    stewards: ["steward-1", "steward-2", "steward-3"].map((role) => ({ role, address: prepared.signers[role].address })),
    codes: {},
    contracts: {},
    parameters: { mainnet: MAINNET, instantiate: {} },
    txs: {},
    pending: {},
  };
  for (const c of CONTRACTS) {
    const m = batch.steps.find((v) => v.id === `instantiate ${c.name}`).msgs[0];
    const codeId = data.refs[`store ${c.name}#code_id`];
    deployment.codes[c.name] = { artifact: c.artifact, sha256: prepared.artifacts[c.name].sha256, built_from: prepared.artifacts[c.name].built_from, bytes: prepared.artifacts[c.name].bytes, code_id: codeId };
    deployment.contracts[c.name] = {
      address: m.address,
      salt: m.salt,
      code_id: codeId,
      instantiated_code_id: codeId,
      instantiated_sha256: prepared.artifacts[c.name].sha256,
      admin: m.admin || null,
      label: c.label,
      link: `${network.explorer}/en-US/accountDetails/${m.address}`,
    };
    deployment.parameters.instantiate[c.name] = m.msg;
    for (const kind of ["store", "instantiate"]) deployment.txs[`${kind} ${c.name}`] = data.txs[`deploy: ${kind} ${c.name}`];
  }
  if (data.batches.harden?.finished_at) deployment.parameters.applied = { "tab-registry": { timelock_secs: MAINNET.registry_timelock_secs } };
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, `${network.name}-contracts.json`), `${JSON.stringify(deployment, null, 2)}\n`);
  writeContractViews(network, deployment, dir);
}

// ---------------------------------------------------------------- run: the steps

const waitMinutes = Number(option("--wait") ?? 0);

for (const step of batch.steps) {
  const label = `${chosen}: ${step.id}`;
  if (step.kind === "wait") {
    await untilChainTime(network, resolvePlaceholders(step.until, data.refs) + 1, step.why);
    continue;
  }
  if (step.kind === "check") {
    await readBack(step);
    continue;
  }
  if (step.kind === "human") {
    if (data.humans[label]) continue;
    if (rehearse) {
      // A roster key stands in for the person and signs exactly the planned message.
      const s = await signerFor(step.signer.role);
      const msgs = fillApp(resolvePlaceholders(step.msgs, data.refs), await rehearsalAppValues(step));
      const diff = differenceFromPlan(step.msgs, msgs);
      if (diff) throw new Error(`${label}: not the planned message (${diff})`);
      const saved = run.feeBudget;
      run.feeBudget = undefined; // a person pays their own fees, outside the batch's ceiling
      await run.send(label, s, msgs.map((m) => toCosmos(m, s.address, { artifactBytes, registry: s.client.registry })));
      run.feeBudget = saved;
    }
    for (let waited = 0; !(await humanDone(step)); waited += 1) {
      if (waited === 0) {
        console.log(`\nWAITING ON ${step.signer.role} (${step.signer.address}) in ${step.signer.human}: ${step.id}`);
        if (step.where) console.log(`  where: ${step.where}`);
        console.log(`  message: ${JSON.stringify(step.msgs, null, 2).split("\n").join("\n  ")}`);
      }
      if (waited >= waitMinutes * 2) {
        console.log(`\nnot done yet; run this again (or with --wait <minutes>) once it is signed`);
        process.exit(4);
      }
      await sleep(30_000);
    }
    data.humans[label] = { checked_at: new Date().toISOString(), signer: step.signer.address };
    if (!rehearse && !data.txs[label]) {
      const found = await humanTx(step, label);
      if (found) data.txs[label] = found;
      else console.warn(`warning: ${label} is done on chain, but its transaction was not found to record`);
    }
    record.save();
    console.log(`${label.padEnd(44)} done on chain (${step.signer.role})${data.txs[label] ? `  ${data.txs[label].link}` : ""}`);
    continue;
  }
  // A scripted transaction: exactly the planned messages, placeholders filled.
  const s = await signerFor(step.signer.role);
  if (run.done(label)) {
    // Sent by an earlier run that stopped before keeping its outputs.
    const missing = (step.outputs ?? []).some((out) => !Object.keys(data.refs).some((k) => k.startsWith(`${step.id}#${out}`)));
    if (missing) captureOutputs(step, (await s.client.getTx(data.txs[label].hash)).events);
    continue;
  }
  let result;
  if (data.pending[label]) {
    result = await run.send(label, s, []); // resumes the saved hash; sends nothing
  } else {
    const msgs = resolvePlaceholders(step.msgs, data.refs, await filler(step));
    const diff = differenceFromPlan(step.msgs, msgs);
    if (diff) throw new Error(`${label}: not the planned message (${diff})`);
    result = await run.send(label, s, msgs.map((m) => toCosmos(m, s.address, { artifactBytes, registry: s.client.registry })));
  }
  captureOutputs(step, result.events);
  for (const m of step.msgs.filter((v) => v.type === "instantiate2")) {
    const made = eventsOf(result.events, "instantiate")[0]?._contract_address;
    if (made !== m.address) throw new Error(`${label}: the chain made ${made}, the batch predicted ${m.address}`);
  }
}

data.batches[entryKey].finished_at = new Date().toISOString();
record.save();
if ((chosen === "deploy" || chosen === "harden") && !rehearse) writeDeployment(data);
console.log(`\nbatch ${chosen} done; record ${record.file}`);
for (const [label, t] of Object.entries(data.txs)) if (label.startsWith(`${chosen}: `)) console.log(`  ${label.padEnd(44)} ${txLink(network, t.hash)}`);
