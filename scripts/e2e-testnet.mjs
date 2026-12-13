#!/usr/bin/env node
// The end-to-end path on testnet, against the deployed contracts.
//
//   node scripts/e2e-testnet.mjs [--pg-data <dir>] [--no-indexer] [--preflight-only] [--run-dir <dir>]
//
// It first reads every roster key's ME ID (keys/testnet/roster.json) and lists
// exactly which steps wait on which missing ID. Then:
//
// Preflight (no ME ID needed):
//   - the deployment reads back from chain (`scripts/verify.mjs --chain`);
//   - Tab's services, the gateway and the indexer start locally on
//     their ports (44011-44013 and 44015, 44010, 44020) and answer; the indexer catches
//     up and serves the registry's applied changes and config;
//   - a wallet with no ME ID is refused by `register_owner` on chain (a failed
//     transaction kept as a run record) and by `register_service` (simulated).
// The run (every role needs its ID; otherwise it stops after the preflight
// with the list and exit code 3):
//   Tab's services registered, bonded and curated; owners registered; agents
//   added with their consent; authorisations; the MCP demo agent calling the
//   services on credit through the gateway until a 402, then prepaying;
//   a dispute accepted and one released after the owner stays silent; settle
//   and settle_batch; revoke and a refused call; a lapsed tab marked delinquent
//   blocking both of that person's agents, then cleared; the level-1 person
//   refused credit, then served from prepaid credit; credit refreshed; a
//   payout round created, split, sealed, approved, paid and closed.
//   Gas is measured for `record_deliveries` of 1, 20 and 50 items, `settle`,
//   `settle_batch` of 5, and `append_lines` and `pay` of the roster's payees.
//
// Every transaction is recorded in deploy/records/testnet-e2e.json (resumable:
// nothing recorded is sent again). Any unexpected outcome stops the run with
// exit code 1 and says what was expected. Processes it started are stopped by
// PID on exit. Needs `pnpm build` and `pnpm install --ignore-workspace` in
// deploy/. Keys are read from keys/ and never printed; agent keys it creates
// go to keys/testnet/e2e/ (mode 600).

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("e2e: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep, waitForTx, minGasPrice } = await deployLib("chain.mjs");
const kit = await deployLib("kit.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds, untilChainTime } = kit;

const network = NETWORKS.testnet;
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const preflightOnly = args.includes("--preflight-only");
// Run the steps whose roles have their ME IDs (the services key and
// owner-a are always needed) and list the rest; a later run does what is left.
const partial = args.includes("--partial");
const noIndexer = args.includes("--no-indexer");
const runDir = resolve(option("--run-dir") ?? join(tmpdir(), `tab-e2e-${Date.now()}`));
mkdirSync(runDir, { recursive: true });

const DENOM = "umec";
const MEC = 100_000_000n;
const PORTS = { gateway: 44010, indexer: 44020, postgres: 44050 };

// ---------------------------------------------------------------- outcome helpers

const children = [];
let postgresDir;

function cleanup() {
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
  if (postgresDir) spawnSync("pg_ctl", ["-D", postgresDir, "stop", "-m", "fast"], { stdio: "ignore" });
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

function die(message) {
  console.error(`\ne2e FAILED: ${message}`);
  process.exit(1);
}
function check(condition, what, detail = "") {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
}
const step = (title) => console.log(`\n== ${title}`);

// ---------------------------------------------------------------- deployment and roster

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const addr = Object.fromEntries(Object.entries(deployment.contracts).map(([k, v]) => [k, v.address]));
const BOOK = addr["tab-book"];
const REGISTRY = addr["tab-registry"];
const ROUNDS = addr["tab-rounds"];
const startHeight = Math.min(...Object.keys(deployment.contracts).map((k) => deployment.txs[`instantiate ${k}`].height));
const services = JSON.parse(readFileSync(join(REPO, "apps/services/services.json"), "utf8"));

const roster = JSON.parse(readFileSync(join(network.keysDir, "roster.json"), "utf8"));
const rosterAddress = Object.fromEntries(roster.map((r) => [r.role, r.address]));
const KYC = { KYC_LEVEL_NONE: 0, KYC_LEVEL_ONE: 1, KYC_LEVEL_TWO: 2, KYC_LEVEL_THREE: 3, KYC_LEVEL_FOUR: 4, KYC_LEVEL_FIVE: 5 };

async function meId(address) {
  const { status, body } = await rest(network, `/metaearth/did/did?address=${address}`);
  if (status === 200 && body?.info) {
    return { found: true, did: body.info.did, active: body.info.status === "DID_STATUS_ACTIVE", kyc: KYC[body.info.kycLevel] ?? -1, region: body.info.regionId };
  }
  if (/code 111/.test(JSON.stringify(body))) return { found: false };
  throw new Error(`ME ID read for ${address} failed: HTTP ${status} ${JSON.stringify(body)}`);
}

// Who the run needs, and for what.
const NEEDS = [
  { role: "services", kyc: 2, for: "registers and operates Tab's services; answers disputes" },
  { role: "owner-a", kyc: 2, for: "the main owner: agents on credit, dispute, settle, revoke; creates the payout round" },
  { role: "owner-b", kyc: 2, for: "the person whose lapsed tab blocks both of their agents" },
  { role: "owner-c", kyc: 1, exact: true, for: "the level-1 person: refused credit, served from prepaid credit" },
  { role: "approver-1", kyc: 1, for: "round approver" },
  { role: "approver-2", kyc: 1, for: "round approver" },
  { role: "approver-3", kyc: 1, for: "round approver" },
  ...[1, 2, 3, 4, 5].map((n) => ({ role: `payee-${n}`, kyc: 1, payee: true, for: "round payee, in the round's region" })),
  { role: "noid", none: true, for: "the refused attempt: must have no ME ID" },
];

step("roster ME IDs (keys/testnet/roster.json)");
const ids = {};
const missing = [];
for (const need of NEEDS) {
  const address = rosterAddress[need.role];
  if (!address) die(`roster.json has no ${need.role}`);
  const id = await meId(address);
  ids[need.role] = id;
  let problem;
  if (need.none) {
    if (id.found) problem = "must have NO ME ID, but has one";
  } else if (!id.found) {
    problem = `no ME ID (needs an active ID at KYC level ${need.kyc}${need.exact ? " exactly" : " or more"})`;
  } else if (!id.active) {
    problem = "ME ID is inactive";
  } else if (need.exact ? id.kyc !== need.kyc : id.kyc < need.kyc) {
    problem = `KYC level ${id.kyc}, needs ${need.kyc}${need.exact ? " exactly" : " or more"}`;
  }
  const state = id.found ? `DID ${id.did}, ${id.active ? "active" : "inactive"}, KYC ${id.kyc}, region ${id.region || "(empty)"}` : "no ME ID";
  console.log(`  ${problem ? "MISSING" : "ok     "} ${need.role.padEnd(11)} ${address}  ${state}${problem ? `  -> ${problem}` : ""}`);
  if (problem) missing.push({ ...need, address, problem });
}
const payeeRegions = [...new Set(NEEDS.filter((n) => n.payee && ids[n.role].found).map((n) => ids[n.role].region))];
if (payeeRegions.length > 1) missing.push({ role: "payees", address: "-", problem: `payees span regions ${payeeRegions.join(", ")}; a round pays one region`, for: "round payees" });

// ---------------------------------------------------------------- records

const record = new Record(join(RECORDS_DIR, "testnet-e2e.json"), { network: "testnet", chain_id: network.chainId });
record.data.deployment = { book: BOOK, registry: REGISTRY, bond: addr["tab-bond"], rounds: ROUNDS };
const run = await new Run(network, record).init();
const deployer = await signerFromFile(network, network.mnemonicFile);
const keyOf = (role) => signerFromFile(network, join(network.keysDir, `${role}.mnemonic`));

// ================================================================ preflight

step("deployment reads back from chain");
{
  // This run's own earlier transactions are in deploy/records: list them first.
  spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "ignore" });
  const result = spawnSync(process.execPath, [join(REPO, "scripts/verify.mjs"), "--chain"], { cwd: REPO, encoding: "utf8" });
  check(result.status === 0, "verify --chain passes", result.stdout + result.stderr);
}

step("builds");
const DIST = {
  chain: join(REPO, "packages/chain/dist/node.js"),
  services: join(REPO, "apps/services/dist/main.js"),
  gateway: join(REPO, "apps/gateway/dist/main.js"),
  indexer: join(REPO, "apps/indexer/dist/main.js"),
  sdk: join(REPO, "packages/sdk/bin/tab.mjs"),
};
for (const [name, file] of Object.entries(DIST)) check(existsSync(file), `${name} is built`, `${file} is missing; run pnpm build`);
const chainLib = await import(DIST.chain);

function startProcess(name, file, env) {
  // The child writes its log file itself, so nothing is lost when this run exits.
  const log = openSync(join(runDir, `${name}.log`), "a");
  const child = spawn(process.execPath, [file], { cwd: REPO, env: { ...process.env, ...env }, stdio: ["ignore", log, log] });
  children.push(child);
  console.log(`  started ${name} (pid ${child.pid}), log ${join(runDir, `${name}.log`)}`);
  return child;
}

async function waitHttp(url, accept = (r) => r.ok, seconds = 90) {
  const until = Date.now() + seconds * 1000;
  let last = "";
  while (Date.now() < until) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      const body = await response.json().catch(() => null);
      if (accept(response, body)) return body;
      last = `HTTP ${response.status} ${JSON.stringify(body)}`;
    } catch (err) {
      last = err.message;
    }
    await sleep(1_500);
  }
  throw new Error(`${url} did not answer as expected in ${seconds}s (${last})`);
}

const common = { ME_CHAIN_ID: network.chainId, TAB_BOOK_ADDRESS: BOOK, TAB_REGISTRY_ADDRESS: REGISTRY, TAB_BOND_ADDRESS: addr["tab-bond"], TAB_ROUNDS_ADDRESS: ROUNDS };
const demoToken = randomBytes(24).toString("hex");

step("services and gateway");
startProcess("services", DIST.services, { DEMO_SERVICES_TOKEN: demoToken, DEMO_SERVICES_HOST: "127.0.0.1" });
for (const s of services.services) {
  const health = await waitHttp(`http://127.0.0.1:${s.port}/healthz`).catch((e) => die(e.message));
  check(health.serviceId === s.serviceId, `${s.serviceId} answers on ${s.port}`);
}
startProcess("gateway", DIST.gateway, {
  ...common,
  GATEWAY_HOST: "127.0.0.1",
  GATEWAY_PORT: String(PORTS.gateway),
  GATEWAY_PUBLIC_URL: `http://127.0.0.1:${PORTS.gateway}`,
  GATEWAY_DATA_DIR: join(runDir, "gateway"),
  GATEWAY_OPERATOR_MNEMONIC_FILE: join(network.keysDir, "services.mnemonic"),
  DEMO_SERVICES_TOKEN: demoToken,
  GATEWAY_FLUSH_INTERVAL_MS: "10000",
  GATEWAY_FLUSH_MAX_ITEMS: "20",
});
await waitHttp(`http://127.0.0.1:${PORTS.gateway}/healthz`).catch((e) => die(`gateway: ${e.message}`));
{
  const directory = await waitHttp(`http://127.0.0.1:${PORTS.gateway}/services`).catch((e) => die(e.message));
  const listed = JSON.stringify(directory);
  check(services.services.every((s) => listed.includes(s.serviceId)), "the gateway's /services lists every service in services.json");
}

let indexerUrl;
if (noIndexer) {
  console.log("  skipped the indexer (--no-indexer)");
} else {
  step("indexer");
  let databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    const pgData = option("--pg-data");
    if (!pgData) die("the indexer needs DATABASE_URL, or --pg-data <dir> for a Postgres this run starts on 44050 (or pass --no-indexer)");
    postgresDir = resolve(pgData);
    if (!existsSync(join(postgresDir, "PG_VERSION"))) {
      const init = spawnSync("initdb", ["-D", postgresDir, "-U", "tab", "--auth=trust"], { encoding: "utf8" });
      check(init.status === 0, "initdb", init.stderr);
    }
    const started = spawnSync("pg_ctl", ["-D", postgresDir, "-o", `-p ${PORTS.postgres} -k ${postgresDir} -c listen_addresses=127.0.0.1`, "-l", join(postgresDir, "server.log"), "-w", "start"], { encoding: "utf8" });
    check(started.status === 0, `Postgres started on ${PORTS.postgres}`, started.stderr + started.stdout);
    spawnSync("psql", ["-h", "127.0.0.1", "-p", String(PORTS.postgres), "-U", "tab", "-d", "postgres", "-c", "CREATE DATABASE tab_e2e"], { stdio: "ignore" });
    databaseUrl = `postgres://tab@127.0.0.1:${PORTS.postgres}/tab_e2e`;
  }
  startProcess("indexer", DIST.indexer, {
    ...common,
    DATABASE_URL: databaseUrl,
    INDEXER_HOST: "127.0.0.1",
    INDEXER_PORT: String(PORTS.indexer),
    INDEXER_START_HEIGHT: String(startHeight),
  });
  indexerUrl = `http://127.0.0.1:${PORTS.indexer}`;
  await waitHttp(`${indexerUrl}/readyz`, (r) => r.ok, 300).catch((e) => die(`indexer: ${e.message}`));
  const head = Number((await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest")).body.block.header.height);
  await waitHttp(`${indexerUrl}/healthz`, (r, b) => r.ok && Number(b?.index?.lastHeight ?? 0) >= head - 2, 600).catch((e) => die(`indexer catch-up: ${e.message}`));
  check(true, `the indexer caught up to height ${head - 2} from ${startHeight}`);
  const changes = await waitHttp(`${indexerUrl}/changes?target=config`);
  const applied = JSON.stringify(changes);
  for (const c of deployment.changes.set_tab_contracts.queued) {
    check(applied.includes(`"change_id":${c.change_id}`) || applied.includes(`"changeId":${c.change_id}`), `the indexer holds set_tab_contracts change ${c.change_id}`);
  }
  const config = await waitHttp(`${indexerUrl}/config`);
  const text = JSON.stringify(config);
  check([addr["tab-bond"], BOOK, ROUNDS].every((a) => text.includes(a)), "the indexer's /config lists rounds, bond and book as Tab contracts");
}

step("a wallet with no ME ID is refused");
const noid = await keyOf("noid");
{
  const have = BigInt((await noid.client.getBalance(noid.address, DENOM)).amount);
  if (have < 100_000n) {
    await run.send("fund noid", deployer, [bankSend(deployer.address, noid.address, 200_000n - have)]);
  }
  const label = "register_owner refused without an ME ID";
  if (!run.done(label)) {
    // Sent with a fixed fee and no simulation, because simulation refuses it.
    const price = await minGasPrice(network);
    const gas = 400_000n;
    const fee = { amount: [{ denom: DENOM, amount: String(maxBig(network.feeFloor, (gas * price.numerator + price.denominator - 1n) / price.denominator)) }], gas: String(gas) };
    const hash = await noid.client.signAndBroadcastSync(noid.address, [executeMsg(noid.address, BOOK, { register_owner: { guardian: null } })], fee, "");
    record.data.pending[label] = hash;
    record.save();
    const tx = await waitForTx(noid.client, hash);
    check(tx !== null, "the refused transaction is in a block", hash);
    check(tx.code !== 0, "register_owner fails on chain for a wallet with no ME ID", `code ${tx.code}`);
    record.data.txs[label] = { hash, height: tx.height, signer: noid.address, code: tx.code, log: tx.rawLog, expect_failure: true, gas_used: Number(tx.gasUsed), link: `${network.explorer}/en-US/transactions/${hash}`, at: new Date().toISOString() };
    delete record.data.pending[label];
    record.save();
    console.log(`  refused on chain: ${tx.rawLog.slice(0, 160)}`);
  } else {
    console.log("  already recorded");
  }
  const sim = await run.simulate(noid, [
    executeMsg(noid.address, REGISTRY, {
      register_service: { service_id: "tab.e2e.noid", operator: noid.address, collections: [{ denom: DENOM, address: noid.address }], prices: [], settlement_window_secs: 300, dispute_window_secs: 240 },
    }),
  ]);
  check(!sim.ok, "register_service is refused for a wallet with no ME ID (simulated)");
  record.data.refusals = { ...(record.data.refusals ?? {}), register_service_noid: sim.error.slice(0, 400) };
  record.save();
}

const ready = (role) => !missing.some((m) => m.role === role);
const CORE = ["services", "owner-a"];
if (preflightOnly || (missing.length > 0 && !(partial && CORE.every(ready)))) {
  step("end-to-end path");
  if (missing.length > 0) {
    console.log("  WAITING ON ME IDs. The end-to-end path needs these roster keys (request each at the faucet, a human captcha):");
    for (const m of missing) console.log(`    ${m.role.padEnd(11)} ${m.address}  ${m.problem}; used for: ${m.for}`);
    record.data.waiting_on = missing.map(({ role, address, problem }) => ({ role, address, problem }));
  }
  record.data.preflight = { ok: true, at: new Date().toISOString() };
  record.save();
  console.log(`\npreflight passed; ${missing.length > 0 ? `${missing.length} roster key(s) still need an ME ID, so the end-to-end path did not run` : "--preflight-only"}`);
  process.exit(missing.length > 0 ? 3 : 0);
}
delete record.data.waiting_on;
const skipped = [];
/** Whether every role in `roles` has its ME ID; otherwise the step is listed as skipped. */
function needs(roles, what) {
  const absent = roles.filter((role) => !ready(role));
  if (absent.length === 0) return true;
  skipped.push({ step: what, waits_on: absent });
  console.log(`  skipped: ${what}; waits on ${absent.join(", ")}`);
  return false;
}

// ================================================================ end-to-end path

const did = (role) => ids[role].did;
const signers = {};
for (const role of ["services", "owner-a", "owner-b", "owner-c", "approver-1", "approver-2", "approver-3"]) signers[role] = await keyOf(role);
const operator = signers.services;
const svc = Object.fromEntries(services.services.map((s) => [s.serviceId, { price: BigInt(s.tools[0].unitPrice), tool: s.tools[0].tool }]));
const [SA, SB, SC] = services.services.map((s) => s.serviceId);
// The MCP demo agent calls every service in the file.
const ALL = services.services.map((s) => s.serviceId);
record.data.gas ??= {};

function bankSend(from, to, amount) {
  return { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: from, toAddress: to, amount: [{ denom: DENOM, amount: String(amount) }] } };
}
function maxBig(a, b) {
  return a > b ? a : b;
}
const exec = (label, signer, contract, msg, funds = []) => run.send(label, signer, [executeMsg(signer.address, contract, msg, funds)]);
const tabEvents = (result, kind) => (result ? eventsOf(result.events, `wasm-${kind}`) : []);
const book = (query) => smart(network, BOOK, query);
/** What is due on a person's tab through its last delivery; zero when the tab is missing or settled. */
async function dueThroughLast(owner, serviceId) {
  const tab = (await book({ tab: { did: did(owner), service_id: serviceId, denom: DENOM } }).catch(() => null))?.tab;
  if (!tab || tab.last_seq === tab.settled_seq) return { tab, due: 0n };
  const answer = await book({ due: { did: did(owner), service_id: serviceId, denom: DENOM, through_seq: tab.last_seq } });
  return { tab, due: BigInt(answer.due) };
}

/** Tops `address` up to `amount` umec from the deployer when it holds less than half. */
async function fund(label, address, amount) {
  const have = BigInt((await deployer.client.getBalance(address, DENOM)).amount);
  if (have < amount / 2n && !run.done(label)) await run.send(label, deployer, [bankSend(deployer.address, address, amount - have)]);
}

step("services registered, bonded and curated");
{
  const result = spawnSync(process.execPath, [join(REPO, "deploy/deploy.mjs"), "--network", "testnet", "--services"], { cwd: join(REPO, "deploy"), stdio: "inherit" });
  check(result.status === 0, "deploy.mjs --services");
  for (const s of services.services) {
    const info = (await smart(network, REGISTRY, { service: { service_id: s.serviceId } })).service;
    check(info.tier === "curated", `${s.serviceId} is curated`);
  }
}

step("owners");
await fund("fund owner-a", signers["owner-a"].address, 80n * MEC / 100n);
if (ready("owner-b")) await fund("fund owner-b", signers["owner-b"].address, 10n * MEC / 100n);
if (ready("owner-c")) await fund("fund owner-c", signers["owner-c"].address, 5n * MEC / 100n);
for (const n of [1, 2, 3]) if (ready(`approver-${n}`)) await fund(`fund approver-${n}`, signers[`approver-${n}`].address, MEC / 100n);
for (const role of ["owner-a", "owner-b", "owner-c"]) {
  if (!needs([role], `register ${role}`)) continue;
  const result = await exec(`register_owner ${role}`, signers[role], BOOK, { register_owner: { guardian: null } });
  if (result) check(tabEvents(result, "tab_owner_registered").length === 1, `${role} registered (tab_owner_registered)`);
  const owner = (await book({ owner_by_address: { address: signers[role].address } })).owner;
  check(owner.did === did(role), `${role} owns DID ${did(role)}`);
}

step("agents, added with their own consent");
const agentDir = join(network.keysDir, "e2e");
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
const AGENTS = { a1: "owner-a", a2: "owner-a", b1: "owner-b", b2: "owner-b", c1: "owner-c" };
const agents = {};
for (const [name, owner] of Object.entries(AGENTS)) {
  if (!ready(owner)) continue;
  const file = join(agentDir, `agent-${name}.mnemonic`);
  const key = existsSync(file) ? await chainLib.loadKey({ mnemonicFile: file }) : await chainLib.createMnemonicFile(file);
  if (!key.ok) die(`agent ${name}: ${key.error.message}`);
  const signer = await signerFromFile(network, file);
  check(signer.address === key.value.address, `agent ${name} key ${signer.address}`);
  agents[name] = { name, owner, file, key: key.value, signer, address: signer.address };
  const consent = chainLib.signAddAgentConsent({ chainId: network.chainId, book: BOOK, ownerDid: did(owner) }, key.value);
  if (!consent.ok) die(consent.error.message);
  const expiry = (await chainSeconds(network)) + 7 * 86_400;
  const result = await exec(`add_agent ${name}`, signers[owner], BOOK, {
    add_agent: {
      agent: signer.address,
      pubkey: Buffer.from(key.value.pubkey).toString("base64"),
      caps: [{ denom: DENOM, max_spend: String(MEC) }],
      expiry,
      label: `e2e ${name}`,
      signature: Buffer.from(consent.value).toString("base64"),
    },
  });
  if (result) check(tabEvents(result, "tab_agent_added").length === 1, `agent ${name} added for ${owner}`);
  // a1 prepays a call in the 402 path, so it holds a little more than gas.
  await fund(`fund agent ${name}`, signer.address, name === "a1" ? 5n * MEC / 100n : MEC / 100n);
}

step("authorisations");
const authExpiry = (await chainSeconds(network)) + 7 * 86_400;
for (const [name, list] of Object.entries({ a1: ALL, a2: [SA], b1: [SA, SB, SC], b2: [SA], c1: [SB] })) {
  if (!agents[name]) continue;
  for (const serviceId of list) {
    await exec(`authorise ${name} ${serviceId}`, agents[name].signer, BOOK, { authorise: { service_id: serviceId, denom: DENOM, max: String(MEC), expiry: authExpiry } });
  }
}

step("the agent calls every service on credit through MCP, then hits its limit and prepays");
const limitBefore = await book({ credit_limit: { did: did("owner-a"), denom: DENOM } });
console.log(`  owner-a credit: tier ${limitBefore.tier}, effective ${limitBefore.effective} umec`);
if (!record.data.demo_agent) {
  // An earlier attempt may have left owner-a's tabs open: settle them so the
  // journey starts from the whole limit, as the demonstration does.
  const list = [];
  let total = 0n;
  for (const s of ALL) {
    const { tab, due } = await dueThroughLast("owner-a", s);
    if (due === 0n) continue;
    list.push({ did: did("owner-a"), service_id: s, denom: DENOM, through_seq: tab.last_seq });
    total += due;
  }
  if (list.length > 0) {
    const attempt = Object.keys(record.data.txs).filter((k) => k.startsWith("settle before the demo agent")).length + 1;
    await exec(`settle before the demo agent ${attempt}`, signers["owner-a"], BOOK, { settle_batch: { items: list } }, [{ denom: DENOM, amount: String(total) }]);
  }
  const result = spawnSync(process.execPath, [join(REPO, "scripts/demo-agent.mjs")], {
    cwd: REPO,
    stdio: "inherit",
    env: {
      ...process.env,
      ...common,
      TAB_SERVICE_DIRECTORY: `http://127.0.0.1:${PORTS.gateway}/services`,
      NEXT_PUBLIC_APP_URL: "http://localhost:44000",
      TAB_PREPAY_MAX_BASE_UNITS: String(2n * MEC / 100n),
      TAB_AGENT_MNEMONIC_FILE: agents.a1.file,
      TAB_OWNER_DID: did("owner-a"),
    },
  });
  check(result.status === 0, "the MCP demo agent's journey (discover, calls on credit, 402, prepay, settle link)");
  // Let the gateway flush what it queued.
  await sleep(25_000);
  record.data.demo_agent = { at: new Date().toISOString() };
  record.save();
}
for (const s of [SA, SB, SC]) {
  const tab = (await book({ tab: { did: did("owner-a"), service_id: s, denom: DENOM } })).tab;
  check(tab.last_seq > 0, `${s}: deliveries recorded on owner-a's tab (last seq ${tab.last_seq}, open ${tab.open})`);
}
if (indexerUrl) {
  await waitHttp(`${indexerUrl}/prepayments`, (r, b) => r.ok && JSON.stringify(b).includes(agents.a1.address), 120).catch((e) => die(e.message));
  check(true, "the indexer lists the agent's prepayment");
}

// A claim signed by the agent, recorded directly by the operator.
async function nextNonce(agent, serviceId) {
  return BigInt((await book({ nonce: { agent: agent.address, service_id: serviceId } })).nonce) + 1n;
}
async function items(agent, serviceId, count) {
  const now = BigInt(await chainSeconds(network));
  let nonce = await nextNonce(agent, serviceId);
  const out = [];
  for (let i = 0; i < count; i += 1, nonce += 1n) {
    const claim = { chainId: network.chainId, book: BOOK, serviceId, agent: agent.address, denom: DENOM, tool: svc[serviceId].tool, units: 1n, unitPrice: svc[serviceId].price, issuedAt: now, nonce };
    const signature = chainLib.signClaim(claim, agent.key);
    if (!signature.ok) die(signature.error.message);
    out.push({
      agent: agent.address,
      service_id: serviceId,
      denom: DENOM,
      tool: claim.tool,
      units: 1,
      expected_unit_price: String(claim.unitPrice),
      issued_at: Number(now),
      nonce: Number(nonce),
      delegate_pubkey: null,
      signature: Buffer.from(signature.value).toString("base64"),
    });
  }
  return out;
}
async function record_(label, list, expect) {
  const result = await exec(label, operator, BOOK, { record_deliveries: { items: list } });
  if (!result) return null;
  const recorded = tabEvents(result, "tab_delivery_recorded").length;
  const rejected = tabEvents(result, "tab_delivery_rejected");
  const asExpected =
    expect.recorded !== undefined
      ? recorded === expect.recorded
      : expect.recordedAtLeast !== undefined
        ? recorded >= expect.recordedAtLeast && recorded + rejected.length === list.length && rejected.every((r) => Number(r.code) === expect.rejectCode)
        : rejected.length === list.length && rejected.every((r) => Number(r.code) === expect.rejectCode);
  if (!asExpected) {
    // The transaction succeeded with the wrong per-item outcome: keep it as a
    // record, but not under this label, so a rerun tries the step again.
    record.data.unexpected ??= {};
    record.data.unexpected[`${label} ${new Date().toISOString()}`] = record.data.txs[label];
    delete record.data.txs[label];
    record.save();
  }
  const wanted =
    expect.recorded !== undefined
      ? `${expect.recorded} recorded`
      : expect.recordedAtLeast !== undefined
        ? `at least ${expect.recordedAtLeast} recorded, the rest refused with code ${expect.rejectCode}`
        : `refused with code ${expect.rejectCode}`;
  check(asExpected, `${label}: ${wanted}`, `${recorded} recorded, rejected ${JSON.stringify(rejected)}`);
  return result;
}
// tab-book takes exactly the due: settling pays nothing more.
async function settleAll(label, owner, serviceId) {
  if (run.done(label)) return null;
  const { tab, due } = await dueThroughLast(owner, serviceId);
  const amount = due;
  if (amount === 0n) return null;
  const result = await exec(label, signers[owner], BOOK, { settle: { did: did(owner), service_id: serviceId, denom: DENOM, through_seq: tab.last_seq } }, [{ denom: DENOM, amount: String(amount) }]);
  if (result) check(tabEvents(result, "tab_settled").length === 1, `${label}: settled ${amount} umec through seq ${tab.last_seq}`);
  return result;
}

step("settle and settle_batch");
await settleAll(`settle ${SA}`, "owner-a", SA);
{
  const list = [];
  let total = 0n;
  for (const s of [SB, SC]) {
    const { tab, due } = await dueThroughLast("owner-a", s);
    if (due > 0n) {
      list.push({ did: did("owner-a"), service_id: s, denom: DENOM, through_seq: tab.last_seq });
      total += due;
    }
  }
  if (list.length > 0) {
    const result = await exec("settle_batch owner-a b and c", signers["owner-a"], BOOK, { settle_batch: { items: list } }, [{ denom: DENOM, amount: String(total) }]);
    if (result) check(tabEvents(result, "tab_settled").length === list.length, `settle_batch settled ${list.length} tabs for ${total} umec`);
  }
}
{
  await exec("refresh_limit owner-a", deployer, BOOK, { refresh_limit: { did: did("owner-a"), denom: DENOM } });
  const after = await book({ credit_limit: { did: did("owner-a"), denom: DENOM } });
  check(BigInt(after.effective) >= BigInt(limitBefore.effective), `owner-a's limit never fell after settling (${limitBefore.effective} -> ${after.effective})`);
  record.data.credit = { before: limitBefore, after_settling: after };
  record.save();
}

// After settling, owner-a has its whole credit limit as headroom again.
step("disputes: one accepted, one released after the owner stays silent");
{
  const open = async (label, seq) => {
    const delivery = (await book({ deliveries: { did: did("owner-a"), service_id: SA, denom: DENOM, start_after: seq - 1, limit: 1 } })).deliveries[0];
    return exec(label, signers["owner-a"], BOOK, { open_dispute: { did: did("owner-a"), service_id: SA, denom: DENOM, seq, reason_hash: "00".repeat(32) } }, [{ denom: DENOM, amount: delivery.amount }]);
  };
  // Two fresh deliveries on the first service, so both are inside their dispute window.
  if (await record_("record for disputes", await items(agents.a1, SA, 2), { recorded: 2 })) {
    const tab = (await book({ tab: { did: did("owner-a"), service_id: SA, denom: DENOM } })).tab;
    record.data.dispute_seqs = { first: tab.last_seq - 1, second: tab.last_seq };
    record.save();
  }
  const { first: s1, second: s2 } = record.data.dispute_seqs;
  const before = BigInt((await deployer.client.getBalance(signers["owner-a"].address, DENOM)).amount);
  await open("open_dispute accepted", s1);
  const accepted = await exec("accept_dispute", operator, BOOK, { accept_dispute: { did: did("owner-a"), service_id: SA, denom: DENOM, seq: s1 } });
  if (accepted) {
    check(tabEvents(accepted, "tab_dispute_accepted").length === 1, "the service accepts and the escrow is refunded");
    const after = BigInt((await deployer.client.getBalance(signers["owner-a"].address, DENOM)).amount);
    check(after < before, "owner-a paid only fees across the dispute", `${before} -> ${after}`);
  }
  await open("open_dispute contested", s2);
  await exec("contest_dispute", operator, BOOK, { contest_dispute: { did: did("owner-a"), service_id: SA, denom: DENOM, seq: s2, reason_hash: "11".repeat(32) } });
  if (!run.done("resolve_expired released")) {
    const dispute = (await book({ dispute: { did: did("owner-a"), service_id: SA, denom: DENOM, seq: s2 } })).dispute;
    const deadline = Number(dispute.deadline);
    check(dispute.status === "contested" && deadline > 0, "the contested dispute waits for the owner until its deadline", JSON.stringify(dispute));
    await untilChainTime(network, deadline + 1, "the owner's escalation window");
  }
  const resolved = await exec("resolve_expired released", deployer, BOOK, { resolve_expired: { did: did("owner-a"), service_id: SA, denom: DENOM, seq: s2 } });
  if (resolved) check(tabEvents(resolved, "tab_dispute_expired").length === 1, "the owner stayed silent after a contest: released to the service");
}

step("gas: record_deliveries of 1, 20 and 50 items, settle, settle_batch of 5");
{
  const gas = (label) => record.data.txs[label]?.gas_used;
  await record_("gas record_deliveries 1", await items(agents.a1, SB, 1), { recorded: 1 });
  await record_("gas record_deliveries 20", await items(agents.a1, SB, 20), { recorded: 20 });
  // 50 items at 0.005 MEC: settling the 21 first (exactly their due) frees
  // their headroom, and the 50 go on credit. Under the tier-2 baseline alone
  // (0.2 MEC) the last ones exceed the limit and are refused with
  // limit_exceeded (20); with grown credit all 50 are recorded. Either way
  // the tab has something due for settle_batch.
  await settleAll("gas settle exactly the due", "owner-a", SB);
  await record_("gas record_deliveries 50", await items(agents.a1, SB, 50), { recordedAtLeast: 40, rejectCode: 20 });
  // Five open tabs: owner-a on a, b, c and owner-b on a and c.
  await record_("open five tabs a", [...(await items(agents.a1, SA, 1)), ...(await items(agents.a1, SC, 1))], { recorded: 2 });
  if (needs(["owner-b"], "settle_batch of 5 (two people)")) {
  await record_("open five tabs b", [...(await items(agents.b1, SA, 1)), ...(await items(agents.b1, SC, 1))], { recorded: 2 });
  const list = [];
  let total = 0n;
  for (const [owner, s] of [["owner-a", SA], ["owner-a", SB], ["owner-a", SC], ["owner-b", SA], ["owner-b", SC]]) {
    const { tab, due } = await dueThroughLast(owner, s);
    total += due;
    list.push({ did: did(owner), service_id: s, denom: DENOM, through_seq: tab.last_seq });
  }
  // Anyone may settle: the deployer settles both people's tabs in one message.
  const batch = await exec("gas settle_batch 5", deployer, BOOK, { settle_batch: { items: list } }, [{ denom: DENOM, amount: String(total) }]);
  if (batch) check(tabEvents(batch, "tab_settled").length === 5, "settle_batch of 5 tabs");
  }
  Object.assign(record.data.gas, {
    record_deliveries_1: gas("gas record_deliveries 1"),
    record_deliveries_20: gas("gas record_deliveries 20"),
    record_deliveries_50: gas("gas record_deliveries 50"),
    settle: gas(`settle ${SA}`),
    settle_exact: gas("gas settle exactly the due"),
    settle_batch_5: gas("gas settle_batch 5"),
  });
  record.save();
  console.log(`  gas ${JSON.stringify(record.data.gas)}`);
}

step("revoke: the revoked agent's next call is refused");
await exec("revoke_agent a2", signers["owner-a"], BOOK, { revoke_agent: { agent: agents.a2.address } });
await record_("record for a revoked agent", await items(agents.a2, SA, 1), { rejectCode: 2 });

step("delinquency blocks every agent of the person, and settling clears it");
if (needs(["owner-b"], "delinquency")) {
  if (!record.data.delinquency) {
    await record_("record b1 before the lapse", await items(agents.b1, SB, 1), { recorded: 1 });
    const tab = (await book({ tab: { did: did("owner-b"), service_id: SB, denom: DENOM } })).tab;
    const delivery = (await book({ deliveries: { did: did("owner-b"), service_id: SB, denom: DENOM, start_after: tab.last_seq - 1, limit: 1 } })).deliveries[0];
    record.data.delinquency = { seq: tab.last_seq, settle_by: delivery.settle_by };
    record.save();
  }
  const { seq, settle_by } = record.data.delinquency;
  await untilChainTime(network, settle_by + 1, "the settlement window of owner-b's delivery");
  const marked = await exec("mark_delinquent owner-b", deployer, BOOK, { mark_delinquent: { did: did("owner-b"), service_id: SB, denom: DENOM, seq } });
  if (marked) check(tabEvents(marked, "tab_delinquent_marked").length === 1, "anyone marks the lapsed delivery delinquent");
  await record_("record b1 while delinquent", await items(agents.b1, SA, 1), { rejectCode: 7 });
  await record_("record b2 while delinquent", await items(agents.b2, SA, 1), { rejectCode: 7 });
  const cleared = await settleAll("settle clears delinquency", "owner-b", SB);
  if (cleared) check(tabEvents(cleared, "tab_delinquent_cleared").length === 1, "settling the delivery clears the mark");
  await record_("record b2 after clearing", await items(agents.b2, SA, 1), { recorded: 1 });
  // Settle it too: left open, it lapses and the keeper marks owner-b delinquent again.
  await settleAll("settle after clearing", "owner-b", SA);
}

step("the level-1 person: no credit, so the call is prepaid (the 402 path)");
if (needs(["owner-c"], "the level-1 person")) {
  await record_("record c1 on credit", await items(agents.c1, SB, 1), { rejectCode: 20 });
  const prepaid = await exec("prepay c1", agents.c1.signer, BOOK, { prepay: { service_id: SB, ref: `e2e-level-one-${did("owner-c")}` } }, [{ denom: DENOM, amount: String(svc[SB].price) }]);
  if (prepaid) check(tabEvents(prepaid, "tab_prepaid").length === 1, "the level-1 person's agent prepays one call (tab_prepaid)");
}

step("a payout round");
if (needs(["approver-1", "approver-2", "approver-3", ...[1, 2, 3, 4, 5].map((n) => `payee-${n}`)], "the payout round")) {
  const payees = [1, 2, 3, 4, 5].map((n) => rosterAddress[`payee-${n}`]);
  const region = ids["payee-1"].region;
  const share = MEC / 125n; // 0.008 MEC each
  const pool = 5n * MEC / 100n;
  if (record.data.round_id === undefined) {
    const now = await chainSeconds(network);
    const created = await exec("create_round", signers["owner-a"], ROUNDS, {
      create_round: {
        region,
        min_kyc: 1,
        denom: DENOM,
        approvers: [1, 2, 3].map((n) => signers[`approver-${n}`].address),
        quorum: 2,
        approve_by: now + 1_200,
        pay_by: now + 1_800,
        refund_to: signers["owner-a"].address,
        title: "Testnet helpers thank-you round",
        purpose_hash: "22".repeat(32),
      },
    }, [{ denom: DENOM, amount: String(pool) }]);
    record.data.round_id = Number(tabEvents(created, "tab_round_created")[0].round_id);
    record.save();
  }
  const roundId = record.data.round_id;
  await exec("propose_split", signers["owner-a"], ROUNDS, { propose_split: { round_id: roundId, records_hash: "33".repeat(32), draft_hash: "44".repeat(32) } });
  const appended = await exec("gas append_lines 5", signers["owner-a"], ROUNDS, {
    append_lines: { round_id: roundId, lines: payees.map((address) => ({ address, amount: String(share), note_hash: "55".repeat(32) })) },
  });
  if (appended) check(tabEvents(appended, "tab_lines_appended").length === 1, "five payees appended, each read live");
  await exec("seal_split", signers["owner-a"], ROUNDS, { seal_split: { round_id: roundId } });
  const sealed = (await smart(network, ROUNDS, { round: { round_id: roundId } })).round;
  check(Boolean(sealed.split_hash), `split sealed (${sealed.split_hash})`);
  for (const n of [1, 2]) await exec(`approve_split approver-${n}`, signers[`approver-${n}`], ROUNDS, { approve_split: { round_id: roundId, split_hash: sealed.split_hash } });
  const paid = await exec("gas pay 5", deployer, ROUNDS, { pay: { round_id: roundId, limit: null } });
  if (paid) check(tabEvents(paid, "tab_line_paid").length === 5, "one pay sends every verified payee their share");
  const before = BigInt((await deployer.client.getBalance(signers["owner-a"].address, DENOM)).amount);
  const closed = await exec("close_round", deployer, ROUNDS, { close_round: { round_id: roundId } });
  if (closed) {
    check(tabEvents(closed, "tab_round_closed").length === 1, "the round closes");
    const after = BigInt((await deployer.client.getBalance(signers["owner-a"].address, DENOM)).amount);
    check(after - before === pool - 5n * share, "refund_to receives what was not paid");
  }
  Object.assign(record.data.gas, { append_lines_5: record.data.txs["gas append_lines 5"]?.gas_used, pay_5: record.data.txs["gas pay 5"]?.gas_used });
  record.save();
}

record.data.run = { ok: skipped.length === 0, at: new Date().toISOString(), skipped };
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
if (skipped.length > 0) {
  console.log(`\ne2e passed every step it could run; ${skipped.length} step(s) wait on ME IDs:`);
  for (const s of skipped) console.log(`  ${s.step}: ${s.waits_on.join(", ")}`);
  process.exit(3);
}
console.log(`\ne2e passed. Records: ${record.file}`);
process.exit(0);
