// Moves deployed Tab contracts to the code in contracts/artifacts the way the
// design allows: store each new wasm (its on-chain hash checked against
// deploy/checksums.txt), have curation (2 of 3) queue the registry's
// timelocked `migrate` of every named contract in ONE proposal, apply each
// change after its eta (a migration waits the registry's migrate delay once
// the registry is at 0.2.0), and read every contract back. A registry before
// 0.2.0 is given `migrate_delay_secs` from deploy/lib/params.mjs.
//
// The record (deploy/records/<network>-contracts.json) then names the new code
// for each contract; the old code moves to `superseded_codes` with the reason,
// and the code a contract was instantiated from stays as
// `instantiated_code_id` and `instantiated_sha256` (its address follows from
// it). Every step is resumable like deploy.mjs.
//
// Each code records `built_from`, the commit whose deploy/checksums.txt first
// lists its hash (scripts/verify-onchain-code.mjs checks it against that
// commit), so the rebuilt checksums must be committed before an upgrade; a
// superseded code keeps its artifact and `built_from`.
//
// Usage: node upgrade.mjs --network testnet --contract tab-registry[,tab-book] --reason "<why>"

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { toBase64 } from "@cosmjs/encoding";
import { findBuiltFrom } from "../scripts/verify-onchain-code.mjs";
import { REPO_DIR, RECORDS_DIR, networkFromArgs } from "./lib/networks.mjs";
import { TESTNET } from "./lib/params.mjs";
import { eventAttributes, rest } from "./lib/chain.mjs";
import {
  Record,
  Run,
  applyQueued,
  contractInfo,
  json,
  signerFromFile,
  smart,
  throughCuration,
  wasmExecuteCosmosMsg,
  writeContractViews,
} from "./lib/kit.mjs";

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const names = (option("--contract") ?? "").split(",").map((n) => n.trim()).filter(Boolean);
const reason = option("--reason");

const record = new Record(resolve(RECORDS_DIR, `${network.name}-contracts.json`), {});
const { data } = record;
const allowed = Object.keys(data.contracts ?? {}).filter((k) => k !== "curation");
if (names.length === 0 || names.some((n) => !allowed.includes(n)) || new Set(names).size !== names.length) {
  console.error(`error: --contract takes one or more of ${allowed.join(", ")}, comma-separated`);
  process.exit(1);
}
const checksums = readFileSync(resolve(REPO_DIR, "deploy/checksums.txt"), "utf8");

/** cw2's stored name and version of a contract, read raw. */
async function cw2(address) {
  const key = Buffer.from("contract_info").toString("base64");
  const { body } = await rest(network, `/cosmwasm/wasm/v1/contract/${address}/raw/${encodeURIComponent(key)}`);
  return body?.data ? JSON.parse(Buffer.from(body.data, "base64").toString("utf8")) : null;
}

// ---------------------------------------------------------------- what moves

data.upgrades ??= {};
const targets = [];
for (const name of names) {
  const contract = data.contracts[name];
  const artifact = data.codes[name].artifact;
  const bytes = readFileSync(resolve(REPO_DIR, "contracts/artifacts", artifact));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const listed = checksums.match(new RegExp(`^([0-9a-f]{64})\\s+\\*?${artifact.replace(".", "\\.")}$`, "m"))?.[1];
  if (listed !== sha256) throw new Error(`${artifact} (${sha256}) does not match deploy/checksums.txt (${listed}); rebuild`);
  const key = `upgrade ${name} ${sha256.slice(0, 12)}`;
  if (data.codes[name].sha256 === sha256 && !data.upgrades[key]) {
    console.log(`${name} already runs ${sha256}; leaving it out`);
    continue;
  }
  const builtFrom = findBuiltFrom(artifact, sha256);
  if (builtFrom === undefined) {
    throw new Error(`${artifact} (${sha256}) is listed in no committed deploy/checksums.txt; commit the rebuilt checksums first, so the code records the commit it was built from`);
  }
  if (!data.upgrades[key]) {
    if (!reason) {
      console.error('error: pass --reason "<why>"; it is kept with the superseded code');
      process.exit(1);
    }
    data.upgrades[key] = {
      contract: contract.address,
      from_code_id: data.codes[name].code_id,
      from_sha256: data.codes[name].sha256,
      to_sha256: sha256,
      reason,
      started_at: new Date().toISOString(),
    };
    record.save();
  }
  targets.push({ name, contract, artifact, bytes, sha256, builtFrom, key, upgrade: data.upgrades[key] });
}
if (targets.length === 0) process.exit(0);

const deployer = await signerFromFile(network, network.mnemonicFile);
const stewards = [];
for (const role of ["steward-1", "steward-2"]) stewards.push(await signerFromFile(network, resolve(network.keysDir, `${role}.mnemonic`)));
const run = await new Run(network, record).init();
const registry = data.contracts["tab-registry"].address;

// ---------------------------------------------------------------- store

for (const t of targets) {
  if (t.upgrade.to_code_id === undefined) {
    const label = `store ${t.name} ${t.sha256.slice(0, 12)}`;
    const result = await run.send(label, deployer, [
      { typeUrl: "/cosmwasm.wasm.v1.MsgStoreCode", value: { sender: deployer.address, wasmByteCode: gzipSync(t.bytes, { level: 9 }) } },
    ]);
    const events = result?.events ?? (await deployer.client.getTx(data.txs[label].hash)).events;
    t.upgrade.to_code_id = Number(eventAttributes(events, "store_code").code_id);
    if (!Number.isSafeInteger(t.upgrade.to_code_id)) throw new Error(`${label}: no store_code.code_id event`);
    data.txs[label].code_id = t.upgrade.to_code_id;
    record.save();
  }
  const onChain = await rest(network, `/cosmwasm/wasm/v1/code/${t.upgrade.to_code_id}`);
  const dataHash = String(onChain.body?.code_info?.data_hash ?? "").toLowerCase();
  if (dataHash !== t.sha256) throw new Error(`code ${t.upgrade.to_code_id} on chain has hash ${dataHash}, expected ${t.sha256}`);
  console.log(`code ${t.upgrade.to_code_id} on chain matches ${t.artifact} ${t.sha256}`);
}

// ---------------------------------------------------------------- one curation proposal

for (const t of targets) {
  t.upgrade.config_before ??= await smart(network, t.contract.address, { config: {} });
  t.upgrade.cw2_before ??= await cw2(t.contract.address);
}
record.save();
const pending = [];
for (const t of targets) {
  const info = await contractInfo(network, t.contract.address);
  if (Number(info.code_id) !== t.upgrade.to_code_id) pending.push(t);
}
/** The migrate message of one target: a registry before 0.2.0 gains its migrate delay. */
function migrateMsg(t) {
  const version = String(t.upgrade.cw2_before?.version ?? "");
  if (t.name === "tab-registry" && version.startsWith("0.1.")) return { migrate_delay_secs: TESTNET.registry_migrate_delay_secs };
  return {};
}

/** Every field the config had before keeps its value; a migration may add fields. */
function configKept(before, after) {
  if (Array.isArray(before)) return Array.isArray(after) && before.length === after.length && before.every((item, i) => configKept(item, after[i]));
  if (before === null || typeof before !== "object" || after === null || typeof after !== "object") return JSON.stringify(before) === JSON.stringify(after);
  // Nested too: a same-version migration may add a defaulted field inside an
  // entry (tab-book's `credit[].min_bond`), never change or drop one.
  return Object.keys(before).every((k) => configKept(before[k], after[k]));
}

// One key for the proposal, shared by every contract it migrates.
const proposalKey = targets[0].upgrade.proposal_key ?? `upgrade ${targets.map((t) => `${t.name} ${t.sha256.slice(0, 12)}`).join(", ")}`;
for (const t of targets) t.upgrade.proposal_key = proposalKey;
record.save();
if (pending.length > 0) {
  await throughCuration(run, {
    key: proposalKey,
    title: `Migrate ${targets.map((t) => `${t.name} to code ${t.upgrade.to_code_id}`).join(" and ")}`,
    description: reason ?? targets[0].upgrade.reason,
    msgs: targets.map((t) =>
      wasmExecuteCosmosMsg(registry, {
        queue_change: {
          target: { config: {} },
          change: { migrate: { contract: t.contract.address, new_code_id: t.upgrade.to_code_id, msg: toBase64(json(migrateMsg(t))) } },
        },
      }),
    ),
    curation: data.contracts.curation.address,
    proposer: stewards[0],
    voter: stewards[1],
  });
  await applyQueued(run, { key: proposalKey, registry, sender: deployer });
}

// ---------------------------------------------------------------- read back and record

let failed = 0;
for (const t of targets) {
  const after = await contractInfo(network, t.contract.address);
  const history = (await rest(network, `/cosmwasm/wasm/v1/contract/${t.contract.address}/history`)).body?.entries ?? [];
  const last = history[history.length - 1];
  const configAfter = await smart(network, t.contract.address, { config: {} });
  const version = await cw2(t.contract.address);
  const checks = {
    code_id: Number(after.code_id) === t.upgrade.to_code_id,
    admin_unchanged: after.admin === t.contract.admin,
    last_history_entry_is_this_migration: last?.operation === "CONTRACT_CODE_HISTORY_OPERATION_TYPE_MIGRATE" && Number(last.code_id) === t.upgrade.to_code_id,
    config_unchanged: configKept(t.upgrade.config_before, configAfter),
    cw2_name_unchanged: version?.contract === t.upgrade.cw2_before?.contract,
  };
  t.upgrade.readback = { at: new Date().toISOString(), checks, cw2_after: version, migrated_at_height: Number(last?.updated?.block_height ?? 0) };
  const bad = Object.entries(checks).filter(([, ok]) => !ok).map(([k]) => k);
  if (bad.length > 0) {
    failed += 1;
    console.error(`${t.name}: read-back failed: ${bad.join(", ")}`);
    continue;
  }
  if (data.codes[t.name].sha256 !== t.sha256) {
    t.contract.instantiated_code_id ??= data.codes[t.name].code_id;
    t.contract.instantiated_sha256 ??= data.codes[t.name].sha256;
    data.superseded_codes ??= [];
    data.superseded_codes.push({
      contract: t.name,
      code_id: data.codes[t.name].code_id,
      artifact: data.codes[t.name].artifact,
      sha256: data.codes[t.name].sha256,
      built_from: data.codes[t.name].built_from ?? findBuiltFrom(data.codes[t.name].artifact, data.codes[t.name].sha256) ?? null,
      replaced_by_code_id: t.upgrade.to_code_id,
      reason: t.upgrade.reason,
      superseded_at: new Date().toISOString(),
    });
    data.codes[t.name] = {
      artifact: t.artifact,
      sha256: t.sha256,
      built_from: t.builtFrom,
      bytes: t.bytes.length,
      code_id: t.upgrade.to_code_id,
      data_hash_checked_at: new Date().toISOString(),
    };
    t.contract.code_id = t.upgrade.to_code_id;
  }
  t.upgrade.done_at ??= new Date().toISOString();
  console.log(
    `${t.name} at ${t.contract.address} now runs code ${t.upgrade.to_code_id} (cw2 ${t.upgrade.cw2_before?.version} -> ${version?.version}); admin, history and config checked`,
  );
}
record.save();
writeContractViews(network, data);
process.exit(failed === 0 ? 0 : 1);
