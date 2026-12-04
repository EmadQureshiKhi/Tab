// Proves on testnet that the registry can migrate itself and a listed Tab
// contract through its timelocked `migrate` change: curation (2 of 3) queues
// `migrate` for the registry and for tab-book, each to the code it already
// runs, and they are applied after the timelock.
//
// It then checks the outcome on chain: each contract's code history gains a
// migrate entry made by the registry, the code id and configs are unchanged,
// and every Tab event of the applying transactions is listed. The result goes
// into deploy/records/testnet-contracts.json under `migration_check`.
//
// Usage: node migrate-check.mjs --network testnet

import { resolve } from "node:path";
import { toBase64 } from "@cosmjs/encoding";
import { RECORDS_DIR, networkFromArgs } from "./lib/networks.mjs";
import { rest } from "./lib/chain.mjs";
import { Record, Run, applyQueued, json, signerFromFile, smart, throughCuration, wasmExecuteCosmosMsg } from "./lib/kit.mjs";

const network = networkFromArgs();
const record = new Record(resolve(RECORDS_DIR, `${network.name}-contracts.json`), {});
const { data } = record;
if (!data.contracts?.["tab-registry"] || !data.changes?.set_tab_contracts?.queued?.every((c) => c.applied_at_height)) {
  console.error("error: run deploy.mjs to the end first (the registry must list bond and book)");
  process.exit(1);
}

const address = (name) => data.contracts[name].address;
const registry = address("tab-registry");
const targets = ["tab-registry", "tab-book"];

const deployer = await signerFromFile(network, network.mnemonicFile);
const stewards = [];
for (const role of ["steward-1", "steward-2"]) stewards.push(await signerFromFile(network, resolve(network.keysDir, `${role}.mnemonic`)));
const run = await new Run(network, record).init();

const before = {};
for (const name of targets) before[name] = await smart(network, address(name), { config: {} });

const key = "migrate check";
await throughCuration(run, {
  key,
  title: "Migrate the registry and tab-book to the code they run",
  description: "Shows that the registry, as wasm admin, migrates itself and a listed contract through the timelock.",
  msgs: targets.map((name) =>
    wasmExecuteCosmosMsg(registry, {
      queue_change: {
        target: { config: {} },
        change: { migrate: { contract: address(name), new_code_id: data.codes[name].code_id, msg: toBase64(json({})) } },
      },
    }),
  ),
  curation: address("curation"),
  proposer: stewards[0],
  voter: stewards[1],
});
await applyQueued(run, { key, registry, sender: deployer });

// ---------------------------------------------------------------- outcome

const outcome = { at: new Date().toISOString(), contracts: {} };
let problems = 0;
for (const name of targets) {
  const history = await rest(network, `/cosmwasm/wasm/v1/contract/${address(name)}/history`);
  const entries = history.body?.entries ?? [];
  const migrations = entries.filter((e) => e.operation === "CONTRACT_CODE_HISTORY_OPERATION_TYPE_MIGRATE");
  const info = await rest(network, `/cosmwasm/wasm/v1/contract/${address(name)}`);
  const after = await smart(network, address(name), { config: {} });
  const same = JSON.stringify(after) === JSON.stringify(before[name]);
  const result = {
    contract: address(name),
    code_id_after: Number(info.body?.contract_info?.code_id),
    admin_after: info.body?.contract_info?.admin,
    history: entries.map((e) => ({ operation: e.operation.replace("CONTRACT_CODE_HISTORY_OPERATION_TYPE_", "").toLowerCase(), code_id: Number(e.code_id), height: Number(e.updated?.block_height ?? 0) })),
    config_unchanged: same,
  };
  const ok = migrations.length >= 1 && result.code_id_after === data.codes[name].code_id && result.admin_after === registry && same;
  result.ok = ok;
  if (!ok) problems += 1;
  outcome.contracts[name] = result;
  console.log(`${name}: ${migrations.length} migration(s) in its history, code ${result.code_id_after}, admin ${result.admin_after === registry ? "the registry" : result.admin_after}, config ${same ? "unchanged" : "CHANGED"} -> ${ok ? "ok" : "PROBLEM"}`);
}

const applied = data.changes[key].queued.map((c) => data.txs[`apply ${key} ${c.change_id}`]);
for (const tx of applied) {
  const found = await deployer.client.getTx(tx.hash);
  tx.tab_events = found.events.filter((e) => e.type.startsWith("wasm-tab_")).map((e) => e.type.slice(5));
  tx.migrate_event = found.events.some((e) => e.type === "migrate");
}
outcome.ok = problems === 0;
data.migration_check = outcome;
record.save();
if (problems > 0) {
  console.error(`${problems} problem(s); see migration_check in the record`);
  process.exit(1);
}
console.log("the registry migrated itself and tab-book through its timelocked migrate");
