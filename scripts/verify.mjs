#!/usr/bin/env node
// `pnpm verify`: everything a reviewer needs to trust this repository, with
// no key and nothing but a fresh clone, `pnpm install` and network access.
//
// 1. The TypeScript pipeline: build, typecheck, lint, tests.
// 2. The contracts: `cargo test --workspace --locked` (Rust 1.81.0), when cargo is installed.
// 3. The chain: every code id of ours in deploy/records read back from chain
//    with its hash compared to deploy/checksums.txt at the commit it was built
//    from (`built_from`), and each live code to today's deploy/checksums.txt
//    as well (scripts/verify-onchain-code.mjs), every deployed
//    contract's code, admin, creator and config read back from chain and
//    compared with deploy/records, and the per-contract views against the
//    deploy record.
// 4. The run records: RUN_RECORDS.md matches deploy/records, and every
//    transaction in it exists on its network and succeeded (or failed, where it
//    was meant to be refused).
//
//   node scripts/verify.mjs            all of it
//   node scripts/verify.mjs --chain    only 3 and 4 (no build, no tests)
//
// Dependency-free (fetch, git and node built-ins), so steps 3 and 4 run on a
// full clone without installing anything (step 3 reads old commits with git).

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { collectTransactions, render } from "./run-records.mjs";
import { ENDPOINTS, checkCodes, collectCodes, loadChecksums, rest } from "./verify-onchain-code.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDS = join(REPO, "deploy", "records");
const chainOnly = process.argv.includes("--chain");

let failures = 0;
const fail = (what) => {
  failures += 1;
  console.error(`  FAIL ${what}`);
};
const ok = (what) => console.log(`  ok   ${what}`);
const section = (title) => console.log(`\n== ${title}`);

function run(title, command, args, options = {}) {
  section(title);
  console.log(`$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd: REPO, stdio: "inherit", ...options });
  if (result.status !== 0) fail(`${title} (exit ${result.status ?? result.signal})`);
  return result.status === 0;
}

// ---------------------------------------------------------------- builds and tests

if (!chainOnly) {
  run("TypeScript build", "pnpm", ["exec", "turbo", "run", "build", "--force"]);
  run("typecheck", "pnpm", ["run", "typecheck"]);
  run("lint", "pnpm", ["run", "lint"]);
  run("tests", "pnpm", ["run", "test"]);

  const cargo = spawnSync("cargo", ["+1.81.0", "--version"], { cwd: join(REPO, "contracts"), stdio: "ignore" });
  if (cargo.status === 0) {
    run("contract tests (Rust 1.81.0)", "cargo", ["+1.81.0", "test", "--workspace", "--locked", "-j", "4"], {
      cwd: join(REPO, "contracts"),
    });
  } else {
    section("contract tests");
    console.log("  skipped: cargo with Rust 1.81.0 is not installed (rustup toolchain install 1.81.0 to run them)");
  }
}

// ---------------------------------------------------------------- chain reads

async function smart(network, contract, query) {
  const encoded = Buffer.from(JSON.stringify(query)).toString("base64");
  const { status, body } = await rest(network, `/cosmwasm/wasm/v1/contract/${contract}/smart/${encoded}`);
  if (status !== 200) throw new Error(`HTTP ${status} ${JSON.stringify(body)}`);
  return body.data;
}

const checksums = loadChecksums();

const readJson = (file) => JSON.parse(readFileSync(join(RECORDS, file), "utf8"));
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  return value;
}

async function checkContract(network, what, address, want) {
  const { status, body } = await rest(network, `/cosmwasm/wasm/v1/contract/${address}`);
  const info = body?.contract_info;
  if (status !== 200 || !info) return fail(`${what}: no contract at ${address}`);
  const got = { code_id: Number(info.code_id), admin: info.admin || null, creator: info.creator };
  for (const key of Object.keys(want)) {
    if (got[key] !== want[key]) return fail(`${what}: ${key} is ${got[key]}, the record says ${want[key]}`);
  }
  ok(`${what}: ${address} code ${got.code_id}, admin ${got.admin ?? "none"}`);
}

/**
 * Whether `got` holds everything `want` says, at every depth: a field a later
 * code version added (tab-book's `credit[].min_bond`, read as its default
 * after a migration) is allowed; a field changed or dropped is not.
 */
function covers(got, want) {
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((item, i) => covers(got[i], item));
  if (want && typeof want === "object") return got !== null && typeof got === "object" && Object.keys(want).every((k) => covers(got[k], want[k]));
  return same(got, want);
}

async function checkQuery(network, what, contract, query, want) {
  try {
    const got = await smart(network, contract, query);
    const picked = want && typeof want === "object" && !Array.isArray(want) ? Object.fromEntries(Object.keys(want).map((k) => [k, got[k]])) : got;
    if (!covers(picked, want)) return fail(`${what}: ${JSON.stringify(picked)} differs from the record ${JSON.stringify(want)}`);
    ok(what);
  } catch (err) {
    fail(`${what}: ${err.message}`);
  }
}

async function verifyDeployment(network) {
  const file = `${network}-contracts.json`;
  if (!existsSync(join(RECORDS, file))) {
    console.log(`  no ${file}: nothing deployed on ${network} yet`);
    return;
  }
  const record = readJson(file);
  if (record.chain_id !== ENDPOINTS[network].chainId) fail(`${file}: chain id ${record.chain_id}`);
  // Stored code hashes, current and superseded, are compared by checkCodes
  // (scripts/verify-onchain-code.mjs) before this runs.

  for (const [name, contract] of Object.entries(record.contracts)) {
    await checkContract(network, `${network} ${name}`, contract.address, {
      code_id: contract.code_id,
      admin: contract.admin,
      creator: record.deployer,
    });
    const viewFile = `${network}-${name}.json`;
    if (!existsSync(join(RECORDS, viewFile))) {
      fail(`${viewFile} is missing`);
    } else {
      const view = readJson(viewFile);
      const instantiate = record.txs[`instantiate ${name}`];
      if (view.contract !== contract.address || view.code_id !== contract.code_id || view.admin !== contract.admin || view.instantiate_tx !== instantiate?.hash) {
        fail(`${viewFile} disagrees with ${file}`);
      }
    }
  }

  const c = Object.fromEntries(Object.entries(record.contracts).map(([k, v]) => [k, v.address]));
  const inst = record.parameters.instantiate;
  // The vault (phase two, testnet only) is held by book and bond and listed
  // last in the registry once deploy.mjs has wired it.
  const vault = c["tab-vault"] !== undefined && record.vault_wiring?.done_at ? c["tab-vault"] : null;
  const listed = [c["tab-rounds"], c["tab-bond"], c["tab-book"], ...(vault === null ? [] : [vault])];
  // Config values set since instantiation, by a change applied through the
  // timelock (mainnet's timelock raise) or by a migration (tab-book's
  // treasury in version 2), are recorded beside the instantiation.
  const applied = (name) => record.parameters.applied?.[name] ?? {};
  await checkQuery(network, `${network} tab-registry config`, c["tab-registry"], { config: {} }, { ...inst["tab-registry"], ...applied("tab-registry"), tab_contracts: listed });
  await checkQuery(network, `${network} tab-bond config`, c["tab-bond"], { config: {} }, { ...inst["tab-bond"], ...applied("tab-bond"), vault });
  await checkQuery(network, `${network} tab-book config`, c["tab-book"], { config: {} }, { ...inst["tab-book"], ...applied("tab-book"), vault });
  if (c["tab-vault"] !== undefined) {
    const v = inst["tab-vault"];
    await checkQuery(network, `${network} tab-vault config`, c["tab-vault"], { config: {} }, {
      registry: v.registry,
      book: v.book,
      bond: v.bond,
      treasury: v.treasury,
      denom: v.denom,
      params: v.params,
    });
    await checkQuery(network, `${network} tab-vault share token`, c["tab-vault"], { token_info: {} }, { name: v.share_name, symbol: v.share_symbol, decimals: v.share_decimals });
  }
  await checkQuery(network, `${network} tab-rounds config`, c["tab-rounds"], { config: {} }, { ...inst["tab-rounds"], ...applied("tab-rounds") });
  await checkQuery(network, `${network} curation threshold`, c.curation, { threshold: {} }, { absolute_count: { weight: 2, total_weight: 3 } });
  try {
    const voters = (await smart(network, c.curation, { list_voters: {} })).voters.map((v) => `${v.addr}:${v.weight}`).sort();
    const want = record.stewards.map((s) => `${s.address}:1`).sort();
    if (same(voters, want)) ok(`${network} curation voters (${voters.length}, weight 1 each)`);
    else fail(`${network} curation voters ${voters} differ from the record ${want}`);
  } catch (err) {
    fail(`${network} curation voters: ${err.message}`);
  }
}

async function verifyProbe(network) {
  const file = `${network}-probe.json`;
  if (!existsSync(join(RECORDS, file))) return;
  const probe = readJson(file);
  await checkContract(network, `${network} tab-probe`, probe.contract, { code_id: Number(probe.code_id), creator: probe.deployer });
}

async function verifyTransactions() {
  const transactions = collectTransactions(RECORDS);
  const expected = render(transactions);
  const current = existsSync(join(REPO, "RUN_RECORDS.md")) ? readFileSync(join(REPO, "RUN_RECORDS.md"), "utf8") : "";
  if (current !== expected) fail("RUN_RECORDS.md is out of date with deploy/records (node scripts/run-records.mjs)");
  else ok(`RUN_RECORDS.md matches deploy/records (${transactions.length} transactions)`);

  let checked = 0;
  const queue = [...transactions];
  const worker = async () => {
    for (let tx = queue.shift(); tx; tx = queue.shift()) {
      const { status, body } = await rest(tx.network, `/cosmos/tx/v1beta1/txs/${tx.hash}`);
      const response = body?.tx_response;
      if (status !== 200 || !response) {
        fail(`${tx.network} ${tx.label} (${tx.file}): ${tx.hash} not found (HTTP ${status})`);
        continue;
      }
      const succeeded = response.code === 0;
      if (succeeded === tx.expectFailure) {
        fail(`${tx.network} ${tx.label}: ${tx.hash} ${succeeded ? "succeeded but was meant to be refused" : `failed (code ${response.code})`}`);
        continue;
      }
      if (tx.height !== undefined && Number(response.height) !== tx.height) {
        fail(`${tx.network} ${tx.label}: ${tx.hash} is at height ${response.height}, the record says ${tx.height}`);
        continue;
      }
      checked += 1;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  if (checked === transactions.length) ok(`every recorded transaction exists and ended as recorded (${checked})`);
}

section("chain read-back");
for (const network of Object.keys(ENDPOINTS)) {
  // Every code id of ours on this network: its on-chain sha256 against deploy/checksums.txt at its build commit (live codes: today's too).
  await checkCodes(collectCodes(network, { checksums }), { ok, fail });
  await verifyDeployment(network);
  await verifyProbe(network);
}
section("run records");
await verifyTransactions();

console.log(failures === 0 ? "\nverify: all checks passed" : `\nverify: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
