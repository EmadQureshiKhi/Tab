// Moves a deployed set of Tab contracts on testnet to the code in
// contracts/artifacts the way the design allows, with each contract's
// version-2 migrate message (V2_MIGRATE in deploy/lib/params.mjs):
//
//   1. check: every message is filled in and fits the contract's migrate
//      schema (contracts/schema), each crate version is at least the live
//      one, and no migrate of a target is queued already;
//   2. store each new wasm, its on-chain hash checked against
//      deploy/checksums.txt;
//   3. simulate every migration in ONE transaction sent as the registry (the
//      wasm admin of every Tab contract), in apply order with the registry
//      last, against live state, and stop on any refusal (reads only);
//   4. curation (2 of 3) queues the registry's `migrate` of every target in
//      ONE proposal, and each queued change is read back;
//   5. once the migrate delay has passed, every change applies in ONE
//      transaction, so the set never runs two versions side by side;
//   6. every contract is read back: its code, its admin, its last history
//      entry (this migration, with its message), its cw2 name and new
//      version, every config field kept but the ones the migration sets
//      (V2_CONFIG_FIELDS), and those as planned.
//
// Sets (--set):
//   main       (default) the testnet deployment, deploy/records/testnet-contracts.json,
//              with the vault when its bytes changed. The migrate delay is 1,800 s,
//              so one run goes from the stores to the read-back.
//   rehearsal  the launch rehearsal, deploy/records/testnet-rehearsal-launch.json,
//              which mirrors mainnet: the mainnet messages, no vault and a 35-day
//              migrate delay, so a run there stores, simulates and queues, then
//              stops and says when the changes may apply; run it again inside
//              that window (from the eta for 7 days) to apply them. Its stewards
//              are keys/testnet/rehearsal/steward-1 and -2. `node mainnet.mjs run
//              --rehearse --batch upgrade` queues on the same registry through the
//              mainnet batches; step 1 refuses a contract with a migrate queued
//              already, so only one of the two queues at a time (after that
//              batch's upgrade-cancel, this one may queue again).
//
// --plan does step 1, simulates each store together with its migration as one
// transaction (reads only, before anything is stored) and sends nothing.
//
// For the main set the record then names the new code for each contract; the
// old code moves to `superseded_codes` with the reason (its bytes kept), the
// code a contract was instantiated from stays as `instantiated_code_id` and
// `instantiated_sha256` (its address follows from it), the config fields the
// migration set go under `parameters.applied` (which `pnpm verify:chain` lays
// over the instantiation), and `queued_upgrades` names each new code while it
// waits. The rehearsal record keeps the same under `upgrades` and `changes`.
// Every step is resumable like deploy.mjs.
//
// Each code records `built_from`, the commit whose deploy/checksums.txt first
// lists its hash (scripts/verify-onchain-code.mjs checks it against that
// commit), so the rebuilt checksums must be committed before an upgrade.
//
// Usage:
//   node upgrade.mjs --network testnet [--set main|rehearsal] [--contract tab-book,tab-bond] --plan
//   node upgrade.mjs --network testnet [--set main|rehearsal] [--contract tab-book,tab-bond] --reason "<why>"
// Without --contract, every Tab contract of the set whose artifact differs from its live code.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { toBase64 } from "@cosmjs/encoding";
import { artifactOf, findBuiltFrom } from "../scripts/verify-onchain-code.mjs";
import { KEYS_DIR, REPO_DIR, RECORDS_DIR, networkFromArgs } from "./lib/networks.mjs";
import { eventAttributes, sleep } from "./lib/chain.mjs";
import { Record, Run, chainSeconds, contractInfo, executeMsg, json, signerFromFile, smart, throughCuration, untilChainTime, wasmExecuteCosmosMsg, writeContractViews } from "./lib/kit.mjs";
import { lockRecord } from "./lib/record-lock.mjs";
import {
  codeHash,
  codeHistory,
  compareVersions,
  cw2,
  failedChecks,
  lastCodeId,
  migrateMsg,
  migrationChecks,
  queuedAsPlanned,
  queuedChange,
  queuedChanges,
  recordApplied,
  recordQueued,
  simulateAs,
  storeMsg,
  v2Migrations,
} from "./lib/upgrades.mjs";

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const names = (option("--contract") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
const reason = option("--reason");
const planOnly = args.includes("--plan");
/** Changes due within this long are waited for; later ones end the run with the date to run again. */
const MAX_WAIT_SECS = 2 * 3_600;

const SETS = {
  main: { file: "testnet-contracts.json", stewards: network.keysDir, messages: "testnet" },
  rehearsal: { file: "testnet-rehearsal-launch.json", stewards: resolve(KEYS_DIR, "testnet", "rehearsal"), messages: "mainnet" },
};
const setName = option("--set") ?? "main";
const set = SETS[setName];
if (!set) {
  console.error(`error: --set takes ${Object.keys(SETS).join(" or ")}`);
  process.exit(1);
}
const recordFile = resolve(RECORDS_DIR, set.file);
if (!planOnly) {
  try {
    lockRecord(recordFile);
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
const record = new Record(recordFile, {});
const { data } = record;
// An upgrade batch of mainnet.mjs --rehearse still under way on this set goes on there.
const running = Object.entries(data.batches ?? {}).find(([b, e]) => b.startsWith("upgrade") && !e.finished_at)?.[0];
if (setName === "rehearsal" && running) {
  console.error(`error: ${set.file} has batch ${running} of mainnet.mjs --rehearse under way; finish it there first`);
  process.exit(1);
}

// The set's addresses, and what each contract runs now (the main record is checked against the chain).
const addresses = setName === "main" ? Object.fromEntries(Object.entries(data.contracts ?? {}).map(([k, v]) => [k, v.address])) : { ...(data.contracts ?? {}) };
const registry = addresses["tab-registry"];
if (!registry || !addresses.curation) {
  console.error(`error: ${set.file} names no deployed registry and curation`);
  process.exit(1);
}
const candidates = Object.keys(addresses).filter((k) => k !== "curation");
if (names.some((n) => !candidates.includes(n)) || new Set(names).size !== names.length) {
  console.error(`error: --contract takes one or more of ${candidates.join(", ")}, comma-separated`);
  process.exit(1);
}
const checksums = readFileSync(resolve(REPO_DIR, "deploy/checksums.txt"), "utf8");

// What each contract runs on chain now; the main record must agree, unless
// this tool applied a migration whose read-back is still to come.
data.upgrades ??= {};
const unfinished = (name) => Object.values(data.upgrades).find((u) => u.contract === addresses[name] && u.queued_at && !u.done_at);
const live = {};
for (const name of candidates) {
  const info = await contractInfo(network, addresses[name]);
  if (!info) throw new Error(`${name}: no contract at ${addresses[name]}`);
  const codeId = Number(info.code_id);
  if (setName === "main" && data.codes[name].code_id !== codeId && unfinished(name)?.to_code_id !== codeId) {
    throw new Error(`${name} runs code ${codeId} on chain; ${set.file} says ${data.codes[name].code_id}`);
  }
  live[name] = { code_id: codeId, sha256: await codeHash(network, codeId), admin: info.admin };
}

// ---------------------------------------------------------------- what moves

const chosen = [];
for (const name of names.length > 0 ? names : candidates) {
  const artifact = setName === "main" ? data.codes[name].artifact : artifactOf(name);
  const bytes = readFileSync(resolve(REPO_DIR, "contracts/artifacts", artifact));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const listed = checksums.match(new RegExp(`^([0-9a-f]{64})\\s+\\*?${artifact.replace(".", "\\.")}$`, "m"))?.[1];
  if (listed !== sha256) throw new Error(`${artifact} (${sha256}) does not match deploy/checksums.txt (${listed}); rebuild`);
  const key = `upgrade ${name} ${sha256.slice(0, 12)}`;
  // A migration this tool queued and has not read back yet is finished even when the contract already runs the new code.
  const resuming = data.upgrades[key]?.queued_at && !data.upgrades[key].done_at;
  if (live[name].sha256 === sha256 && !resuming) {
    if (names.length > 0) console.log(`${name} already runs ${sha256}; leaving it out`);
    continue;
  }
  chosen.push({ name, artifact, bytes, sha256, key, address: addresses[name] });
}
if (chosen.length === 0) {
  console.log(`every Tab contract of the ${setName} set already runs the code in contracts/artifacts; nothing to do`);
  process.exit(0);
}

const migrations = v2Migrations(set.messages, chosen.map((t) => t.name), addresses);
const targets = migrations.map((m) => ({ ...chosen.find((t) => t.name === m.name), ...m }));
const problems = [];
for (const t of targets) {
  // Once queued, the message is the one curation queued, whatever the table says now.
  const queuedMsg = data.upgrades[t.key]?.queued_at ? data.upgrades[t.key].migrate_msg : undefined;
  if (queuedMsg === undefined) problems.push(...t.problems);
  else if (JSON.stringify(queuedMsg) !== JSON.stringify(t.msg)) {
    console.warn(`warning: ${t.name} was queued with ${JSON.stringify(queuedMsg)}; V2_MIGRATE now says ${JSON.stringify(t.msg)}. The queued message is the one that applies.`);
    t.msg = queuedMsg;
  }
}

for (const t of targets) {
  t.cw2 = await cw2(network, t.address);
  if (t.cw2?.contract !== t.name) problems.push(`${t.name}: the contract at ${t.address} is cw2 ${JSON.stringify(t.cw2)}`);
  else if (compareVersions(t.version, t.cw2.version) < 0) problems.push(`${t.name}: the new code is ${t.version}, older than the live ${t.cw2.version}`);
  t.builtFrom = findBuiltFrom(t.artifact, t.sha256);
  t.upgrade = data.upgrades[t.key];
}
const proposalKey = targets.find((t) => t.upgrade?.proposal_key)?.upgrade.proposal_key ?? `upgrade ${targets.map((t) => `${t.name} ${t.sha256.slice(0, 12)}`).join(", ")}`;
// A migrate this tool queued (recorded, or to the code it stored) is its own; any other one is refused.
const ours = new Set((data.changes?.[proposalKey]?.queued ?? []).map((c) => c.change_id));
for (const c of await queuedChanges(network, registry)) {
  const t = targets.find((v) => v.address === c.contract);
  if (c.kind === "migrate" && t && !ours.has(c.id) && c.new_code_id !== t.upgrade?.to_code_id) problems.push(`${t.name}: a migrate to code ${c.new_code_id} is queued already (change ${c.id}, from ${new Date(c.eta * 1000).toISOString()}); apply it or have curation cancel it first`);
}
const { migrate_delay_secs: migrateDelay, timelock_secs: timelock } = await smart(network, registry, { config: {} });

console.log(`${setName} set on ${network.name}: registry ${registry}, migrate delay ${migrateDelay} s, timelock ${timelock} s`);
for (const t of targets) {
  console.log(`  ${t.name.padEnd(13)} code ${live[t.name].code_id} (${live[t.name].sha256.slice(0, 12)}, cw2 ${t.cw2?.version}) -> ${t.artifact} ${t.sha256.slice(0, 12)} (${t.bytes.length} bytes, ${t.version}, built from ${t.builtFrom?.slice(0, 12) ?? "no committed checksums yet"})`);
  console.log(`  ${" ".repeat(13)} migrate message ${JSON.stringify(t.msg)}`);
}
if (problems.length > 0) {
  for (const p of problems) console.error(`  PROBLEM ${p}`);
  console.error(`error: ${problems.length} problem(s); nothing was sent`);
  process.exit(1);
}

// ---------------------------------------------------------------- plan only

if (planOnly) {
  // Each store with its own migration, against today's state; a run simulates them all together after the stores.
  const deployer = (await signerFromFile(network, network.mnemonicFile)).address;
  let failed = 0;
  for (const t of targets) {
    const stored = t.upgrade?.to_code_id;
    const next = stored ?? (await lastCodeId(network)) + 1;
    const msgs = [...(stored ? [] : [storeMsg(deployer, gzipSync(t.bytes, { level: 9 }))]), migrateMsg(registry, t.address, next, t.msg)];
    const sim = await simulateAs(network, msgs);
    if (!sim.ok) failed += 1;
    console.log(`  simulation: ${stored ? `migrate to stored code ${stored}` : "store, then migrate to it"} as the registry: ${sim.ok ? `ok, gas ${sim.gas.toLocaleString("en-US")}` : `REFUSED: ${sim.error}`}`);
  }
  const unbuilt = targets.filter((t) => t.builtFrom === undefined).map((t) => t.artifact);
  if (unbuilt.length > 0) console.log(`  before a run: commit the rebuilt deploy/checksums.txt (${unbuilt.join(", ")} listed in no commit yet)`);
  console.log(`  a run queues ${targets.length} migration(s) in one curation proposal, ${migrateDelay >= MAX_WAIT_SECS ? `then stops: they apply ${migrateDelay} s after the proposal executes, for 7 days` : `waits the ${migrateDelay} s migrate delay, applies them in one transaction and reads them back`}`);
  console.log("\nNothing was signed or sent.");
  process.exit(failed === 0 ? 0 : 1);
}

// ---------------------------------------------------------------- record each target

for (const t of targets) {
  if (t.builtFrom === undefined) {
    throw new Error(`${t.artifact} (${t.sha256}) is listed in no committed deploy/checksums.txt; commit the rebuilt checksums first, so the code records the commit it was built from`);
  }
  if (!data.upgrades[t.key]) {
    if (!reason) {
      console.error('error: pass --reason "<why>"; it is kept with the superseded code');
      process.exit(1);
    }
    data.upgrades[t.key] = {
      contract: t.address,
      from_code_id: live[t.name].code_id,
      from_sha256: live[t.name].sha256,
      to_sha256: t.sha256,
      to_version: t.version,
      migrate_msg: t.msg,
      reason,
      started_at: new Date().toISOString(),
    };
  }
  t.upgrade = data.upgrades[t.key];
  t.upgrade.proposal_key = proposalKey;
  // Until curation queues it, the message is the table's as it is now.
  if (!t.upgrade.queued_at) t.upgrade.migrate_msg = t.msg;
}
record.save();

const deployer = await signerFromFile(network, network.mnemonicFile);
const stewards = [];
for (const role of ["steward-1", "steward-2"]) stewards.push(await signerFromFile(network, resolve(set.stewards, `${role}.mnemonic`)));
const run = await new Run(network, record).init();

// ---------------------------------------------------------------- store

for (const t of targets) {
  if (t.upgrade.to_code_id === undefined) {
    const label = `store ${t.name} ${t.sha256.slice(0, 12)}`;
    const result = await run.send(label, deployer, [storeMsg(deployer.address, gzipSync(t.bytes, { level: 9 }))]);
    const events = result?.events ?? (await deployer.client.getTx(data.txs[label].hash)).events;
    t.upgrade.to_code_id = Number(eventAttributes(events, "store_code").code_id);
    if (!Number.isSafeInteger(t.upgrade.to_code_id)) throw new Error(`${label}: no store_code.code_id event`);
    data.txs[label].code_id = t.upgrade.to_code_id;
    record.save();
  }
  const onChain = await codeHash(network, t.upgrade.to_code_id);
  if (onChain !== t.sha256) throw new Error(`code ${t.upgrade.to_code_id} on chain has hash ${onChain}, expected ${t.sha256}`);
  console.log(`code ${t.upgrade.to_code_id} on chain matches ${t.artifact} ${t.sha256}`);
}

// ---------------------------------------------------------------- simulate, then one curation proposal

const entry = data.changes?.[proposalKey];
if (!entry?.queued) {
  const sim = await simulateAs(network, targets.map((t) => migrateMsg(registry, t.address, t.upgrade.to_code_id, t.msg)));
  if (!sim.ok) {
    console.error(`error: the migrations, simulated together as the registry, are refused: ${sim.error}`);
    console.error("nothing was proposed; fix the message or the code, rebuild, and run again");
    process.exit(1);
  }
  console.log(`every migration simulated together as the registry: ok, gas ${sim.gas.toLocaleString("en-US")}`);
}
const queued = await throughCuration(run, {
  key: proposalKey,
  title: `Migrate ${targets.map((t) => `${t.name} to code ${t.upgrade.to_code_id}`).join(", ")}`,
  description: reason ?? targets[0].upgrade.reason,
  msgs: targets.map((t) =>
    wasmExecuteCosmosMsg(registry, {
      queue_change: { target: { config: {} }, change: { migrate: { contract: t.address, new_code_id: t.upgrade.to_code_id, msg: toBase64(json(t.msg)) } } },
    }),
  ),
  curation: addresses.curation,
  proposer: stewards[0],
  voter: stewards[1],
});
// Each queued change, read back: the planned contract, code and message, after
// the migrate delay. All of them pass, or none is taken as queued.
if (!targets.every((t) => t.upgrade.queued_at)) {
  if (queued.queued.length !== targets.length) throw new Error(`curation queued ${queued.queued.length} changes for ${targets.length} migrations`);
  let bad = 0;
  const found = [];
  for (const [i, t] of targets.entries()) {
    const change = await queuedChange(network, registry, queued.queued[i].change_id);
    const checks = queuedAsPlanned(change, { contract: t.address, code_id: t.upgrade.to_code_id, msg: t.msg }, migrateDelay);
    t.upgrade.queue_readback = { at: new Date().toISOString(), change_id: queued.queued[i].change_id, checks };
    found.push(change);
    if (failedChecks(checks).length > 0) {
      bad += 1;
      console.error(`${t.name}: queued change ${queued.queued[i].change_id} is not as planned: ${failedChecks(checks).join(", ")}`);
    }
  }
  if (bad > 0) {
    record.save();
    console.error("error: have curation cancel the queued changes before anything applies");
    process.exit(1);
  }
  const at = new Date().toISOString();
  targets.forEach((t, i) => Object.assign(t.upgrade, { change_id: found[i].id, eta: found[i].eta, expires_at: found[i].expires_at, queued_at: at }));
}
if (setName === "main" && !targets.every((t) => data.queued_upgrades?.[t.name]?.change_id === t.upgrade.change_id || t.upgrade.done_at)) {
  recordQueued(
    data,
    targets.map((t) => ({ name: t.name, code_id: t.upgrade.to_code_id, artifact: t.artifact, sha256: t.sha256, built_from: t.builtFrom, bytes: t.bytes.length, change_id: t.upgrade.change_id, eta: t.upgrade.eta, expires_at: t.upgrade.expires_at, msg: t.msg, reason: t.upgrade.reason, at: t.upgrade.queued_at })),
  );
}
record.save();

// ---------------------------------------------------------------- the apply window

const applyLabel = `apply ${proposalKey}`;
const eta = Math.max(...targets.map((t) => t.upgrade.eta));
const expires = Math.min(...targets.map((t) => t.upgrade.expires_at));
const when = (s) => new Date(s * 1000).toISOString();
const applyMsgs = targets.map((t) => executeMsg(deployer.address, registry, { apply_change: { change_id: t.upgrade.change_id } }));
// A broadcast apply still unconfirmed is only looked up again: it may already have migrated the set.
if (!run.done(applyLabel) && !data.pending[applyLabel]) {
  const now = await chainSeconds(network);
  if (now > expires) {
    console.error(`error: the apply window closed at ${when(expires)}; the changes cannot apply. Anyone may prune them; queue the migrations again.`);
    process.exit(1);
  }
  if (eta - now > MAX_WAIT_SECS) {
    console.log(`\nqueued: changes ${targets.map((t) => t.upgrade.change_id).join(", ")} apply from ${when(eta)} until ${when(expires)}.`);
    console.log(`Nothing applies before then. Run this again inside that window to apply them in one transaction and read the contracts back.`);
    process.exit(0);
  }
  await untilChainTime(network, eta, `the migrate delay of changes ${targets.map((t) => t.upgrade.change_id).join(", ")}`);

  // The state each migration starts from, read just before it applies.
  for (const t of targets) {
    const info = await contractInfo(network, t.address);
    if (Number(info.code_id) !== live[t.name].code_id || Number(info.code_id) === t.upgrade.to_code_id) {
      throw new Error(`${t.name} runs code ${info.code_id}, not the code it is moved from: its change was applied outside this run; read it back by hand`);
    }
    t.upgrade.before_apply = { at: new Date().toISOString(), code_id: Number(info.code_id), admin: info.admin, cw2: await cw2(network, t.address), config: await smart(network, t.address, { config: {} }) };
  }
  record.save();
  // Every change in one transaction: all migrate or none do. A block whose time
  // equals the eta may still be ahead of the next block's context, so a refused
  // simulation is tried again a few times before giving up.
  for (let attempt = 1; ; attempt += 1) {
    const sim = await run.simulate(deployer, applyMsgs);
    if (sim.ok) break;
    if (attempt >= 6) throw new Error(`${applyLabel}: simulation keeps failing: ${sim.error}`);
    await sleep(6_000);
  }
}
if (!run.done(applyLabel)) await run.send(applyLabel, deployer, applyMsgs);

// ---------------------------------------------------------------- read back and record

// Every contract passes, or none is recorded as moved: a rerun then reads them all back again.
let failed = 0;
for (const t of targets) {
  const before = t.upgrade.before_apply;
  if (!before) throw new Error(`${t.name}: no state was kept from before its migration; read it back by hand`);
  const info = await contractInfo(network, t.address);
  const history = await codeHistory(network, t.address);
  const checks = migrationChecks({
    planned: { code_id: t.upgrade.to_code_id, admin: before.admin, msg: t.msg, version: t.version, config: t.config },
    info,
    history,
    cw2Before: before.cw2,
    cw2After: await cw2(network, t.address),
    configBefore: before.config,
    configAfter: await smart(network, t.address, { config: {} }),
  });
  t.upgrade.readback = { at: new Date().toISOString(), checks, migrated_at_height: Number(history.at(-1)?.updated?.block_height ?? 0) };
  const wrong = failedChecks(checks);
  if (wrong.length > 0) {
    failed += 1;
    console.error(`${t.name}: read-back failed: ${wrong.join(", ")}`);
  }
}
if (failed > 0) {
  record.save();
  console.error(`error: ${failed} contract(s) did not read back as planned; nothing is recorded as moved. Fix the expectation (V2_CONFIG_FIELDS) or investigate, then run again to read back.`);
  process.exit(1);
}
const done = new Date().toISOString();
for (const t of targets) {
  t.upgrade.done_at ??= done;
  if (setName === "main") {
    recordApplied(data, { name: t.name, code: { artifact: t.artifact, sha256: t.sha256, built_from: t.builtFrom, bytes: t.bytes.length, code_id: t.upgrade.to_code_id }, reason: t.upgrade.reason, config: t.config, at: t.upgrade.done_at });
  }
  console.log(`${t.name} at ${t.address} now runs code ${t.upgrade.to_code_id} (cw2 ${t.upgrade.before_apply.cw2?.version} -> ${t.version}); admin, history, message and config checked`);
}
record.save();
if (setName === "main") writeContractViews(network, data);
process.exit(0);
