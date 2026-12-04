// Deploys Tab's contracts on testnet: curation (cw3-fixed-multisig, 2 of 3),
// tab-rounds, tab-registry, tab-bond, tab-book and the Tab Vault (phase two,
// testnet only).
//
// Steps, each skipped when the record already holds it:
//  1. Check every artifact against deploy/checksums.txt and the deployer's balance.
//  2. Create the three steward keys if missing (keys/testnet/steward-{1,2,3}.mnemonic,
//     mode 600, never printed) and fund each with a small amount for gas.
//  3. Store every artifact and check each on-chain code hash against the checksums.
//  4. Instantiate with instantiate2 and fixed salts, so every address is known
//     before anything is sent: curation (no wasm admin), rounds, the registry,
//     bond and book. The registry lists rounds, bond and book in its genesis
//     `tab_contracts` by their predicted addresses (bond and book read the
//     registry's config when instantiated, so they come after it). The
//     registry is the wasm admin of every Tab contract and of itself, set in
//     each instantiate message.
//  5. Wire the vault the designed way: curation sets it in the book and
//     proposes it in the bond (one proposal); after twice the Bond notice plus
//     one second anyone accepts both; only then curation lists it in the
//     registry's `tab_contracts` (timelocked). The vault is never listed at
//     genesis: a vault belongs there only once book and bond hold it.
//  6. Read every config, admin and code back and compare with what was sent,
//     and check that no service collects to a Tab contract.
//
// A contract's address follows from the code it was instantiated with, so
// after `upgrade.mjs` migrates it to new code the record keeps
// `instantiated_sha256` and the instantiate messages it was deployed with.
// (Testnet generation 1 predates genesis listing: its registry listed rounds
// only and took bond and book through a curation change, kept under `changes`.)
//
// With `--services`, it then registers Tab's own paid services from
// apps/services/services.json (owner and operator: the `services` roster key,
// which needs an active ME ID), posts a Bond for each from the deployer and
// takes their Curated tier through curation (lib/services.mjs; services.mjs
// does the same on an existing deployment, and pauses retired services). Without that ME ID it stops and
// says exactly what is missing.
//
// Results: deploy/records/testnet-contracts.json (the run) and one view per
// contract (testnet-tab-registry.json and so on) that the app's deployments
// generator reads. Run `pnpm --filter @tabai/app deployments` afterwards.
//
// Usage: node deploy.mjs --network testnet [--generation <n>] [--dry-run] [--services] [--bond <umec>]

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { fromHex, toUtf8 } from "@cosmjs/encoding";
import { findBuiltFrom } from "../scripts/verify-onchain-code.mjs";
import { REPO_DIR, RECORDS_DIR, networkFromArgs } from "./lib/networks.mjs";
import { eventAttributes, rest, sleep } from "./lib/chain.mjs";
import {
  Record,
  Run,
  applyQueued,
  contractInfo,
  executeMsg,
  instantiate2Address,
  json,
  signerFromFile,
  smart,
  throughCuration,
  untilChainTime,
  wasmExecuteCosmosMsg,
  writeContractViews,
} from "./lib/kit.mjs";
import { curate, readServicesFile, registerAndBond } from "./lib/services.mjs";
import {
  TESTNET,
  bookInstantiate,
  bondInstantiate,
  curationInstantiate,
  registryInstantiate,
  roundsInstantiate,
  vaultInstantiate,
} from "./lib/params.mjs";

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dryRun = args.includes("--dry-run");
const withServices = args.includes("--services");
const STEWARD_FUND_UMEC = 1_000_000n; // 0.01 MEC each: about 100 transactions at the fee floor
const SERVICES_FUND_UMEC = 2_000_000n;
const bondUmec = BigInt(option("--bond") ?? "5000000"); // 0.05 MEC per service
if (bondUmec <= 0n || bondUmec > 50_000_000n) {
  console.error("error: --bond must be 1 to 50000000 umec (0.5 MEC)");
  process.exit(1);
}

const CONTRACTS = [
  { name: "curation", artifact: "cw3_fixed_multisig.wasm", label: "tab-curation" },
  { name: "tab-rounds", artifact: "tab_rounds.wasm", label: "tab-rounds" },
  { name: "tab-registry", artifact: "tab_registry.wasm", label: "tab-registry" },
  { name: "tab-bond", artifact: "tab_bond.wasm", label: "tab-bond" },
  { name: "tab-book", artifact: "tab_book.wasm", label: "tab-book" },
  { name: "tab-vault", artifact: "tab_vault.wasm", label: "tab-vault" },
];
const STEWARDS = ["steward-1", "steward-2", "steward-3"];

// ---------------------------------------------------------------- record

const record = new Record(resolve(RECORDS_DIR, `${network.name}-contracts.json`), {
  network: network.name,
  chain_id: network.chainId,
});
const { data } = record;
const generationArg = option("--generation");
if (data.generation !== undefined && generationArg !== undefined && Number(generationArg) !== data.generation) {
  console.error(
    `error: the record holds generation ${data.generation}; a new generation needs the old record moved aside first`,
  );
  process.exit(1);
}
data.generation ??= Number(generationArg ?? 1);
if (!Number.isSafeInteger(data.generation) || data.generation < 1) throw new Error("bad --generation");
data.codes ??= {};
data.contracts ??= {};

// ---------------------------------------------------------------- artifacts

const checksums = Object.fromEntries(
  readFileSync(resolve(REPO_DIR, "deploy/checksums.txt"), "utf8")
    .split("\n")
    .map((line) => line.match(/^([0-9a-f]{64})\s+\*?(\S+)$/))
    .filter(Boolean)
    .map((m) => [m[2], m[1]]),
);
const wasm = {};
for (const c of CONTRACTS) {
  const file = resolve(REPO_DIR, "contracts/artifacts", c.artifact);
  if (!existsSync(file)) throw new Error(`${file} is missing; run contracts/scripts/build.sh first`);
  const bytes = readFileSync(file);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (checksums[c.artifact] !== sha256) {
    throw new Error(`${c.artifact} (${sha256}) does not match deploy/checksums.txt (${checksums[c.artifact]}); rebuild`);
  }
  // The commit whose deploy/checksums.txt first lists this hash; verify-onchain-code checks the code against it.
  const builtFrom = findBuiltFrom(c.artifact, sha256);
  if (builtFrom === undefined) throw new Error(`${c.artifact} (${sha256}) is listed in no committed deploy/checksums.txt; commit the rebuilt checksums first`);
  wasm[c.name] = { bytes, sha256, builtFrom };
  const stored = data.codes[c.name];
  if (stored && stored.sha256 !== sha256) {
    throw new Error(
      `${c.name}: code ${stored.code_id} holds ${stored.sha256}, the artifact is ${sha256}; ` +
        `store new code through a migration, or deploy a new generation`,
    );
  }
}
console.log(`artifacts match deploy/checksums.txt (${CONTRACTS.length})`);

// ---------------------------------------------------------------- keys

const deployer = await signerFromFile(network, network.mnemonicFile);
const nodeInfo = await rest(network, "/cosmos/base/tendermint/v1beta1/node_info");
Object.assign(data, {
  deployer: deployer.address,
  deployer_link: `${network.explorer}/en-US/accountDetails/${deployer.address}`,
  app_version: nodeInfo.body?.application_version?.version ?? null,
});
const balance = BigInt((await deployer.client.getBalance(deployer.address, network.denom)).amount);
console.log(`deployer ${deployer.address}: ${balance} ${network.denom}`);
// Storing and instantiating everything costs about 0.03 MEC plus steward funds;
// adding the vault to a deployment about 0.01 MEC; a deployment that is
// already complete only reads back (and, with --services, spends Bonds and
// fees), so it needs far less.
const missing = CONTRACTS.filter((c) => !data.contracts[c.name]?.address || data.codes[c.name]?.code_id === undefined);
const floor = missing.some((c) => c.name !== "tab-vault") ? 50_000_000n : missing.length > 0 ? 10_000_000n : 5_000_000n;
if (balance < floor) {
  console.error(`error: the deployer holds under ${Number(floor) / 1e8} MEC; top it up at the faucet first`);
  process.exit(2);
}

/** The steward's key file, created (mode 600, never overwritten, never printed) if missing. */
async function stewardKey(role) {
  const file = resolve(network.keysDir, `${role}.mnemonic`);
  if (!existsSync(file)) {
    if (dryRun) return null;
    const wallet = await DirectSecp256k1HdWallet.generate(24, { prefix: network.prefix });
    writeFileSync(file, `${wallet.mnemonic}\n`, { flag: "wx", mode: 0o600 });
    console.log(`created ${file} (mode 600)`);
  }
  return file;
}

const stewards = [];
for (const role of STEWARDS) {
  const file = await stewardKey(role);
  if (file === null) {
    stewards.push(null);
    continue;
  }
  stewards.push({ role, ...(await signerFromFile(network, file)) });
}

const run = await new Run(network, record).init();
data.min_gas_price = run.price.text;

// ---------------------------------------------------------------- addresses

const salt = (name) => toUtf8(`tab-on-me/${network.name}/g${data.generation}/${name}`);
const predicted = Object.fromEntries(
  // The code a contract was instantiated from fixes its address, even after a migration.
  CONTRACTS.map((c) => [
    c.name,
    instantiate2Address(fromHex(data.contracts[c.name]?.instantiated_sha256 ?? wasm[c.name].sha256), deployer.address, salt(c.name), network.prefix),
  ]),
);
for (const c of CONTRACTS) {
  const known = data.contracts[c.name]?.address;
  if (known && known !== predicted[c.name]) {
    throw new Error(`${c.name}: record says ${known}, salts predict ${predicted[c.name]}`);
  }
}
const addr = predicted;
console.log("addresses (instantiate2):");
for (const c of CONTRACTS) console.log(`  ${c.name.padEnd(13)} ${addr[c.name]}`);

if (dryRun) {
  console.log("\ndry run: storing is simulated, nothing is sent");
  for (const c of CONTRACTS) {
    const sim = await run.simulate(deployer, [storeMsg(c.name)]);
    const gas = sim.ok ? sim.gas : NaN;
    const fee = Math.ceil(gas * 1.3 * Number(run.price.numerator) / Number(run.price.denominator));
    console.log(`  store ${c.name.padEnd(13)} ${wasm[c.name].bytes.length} bytes, gas ${gas}, fee about ${fee} umec ${sim.ok ? "" : sim.error}`);
  }
  console.log(`stewards: ${stewards.map((s) => (s ? s.address : "(created on a real run)")).join(", ")}`);
  process.exit(0);
}

data.stewards = stewards.map((s) => ({ role: s.role, address: s.address }));
record.save();

// ---------------------------------------------------------------- fund stewards

{
  const outputs = [];
  for (const s of stewards) {
    const have = BigInt((await deployer.client.getBalance(s.address, network.denom)).amount);
    if (have < STEWARD_FUND_UMEC / 2n) {
      outputs.push({ address: s.address, coins: [{ denom: network.denom, amount: String(STEWARD_FUND_UMEC - have) }] });
    }
  }
  if (outputs.length > 0) {
    const total = outputs.reduce((sum, o) => sum + BigInt(o.coins[0].amount), 0n);
    // A resumed broadcast keeps its label; a later top-up gets the next number.
    const pendingLabel = Object.keys(data.pending).find((k) => k.startsWith("fund stewards"));
    const earlier = Object.keys(data.txs).filter((k) => k.startsWith("fund stewards")).length;
    const label = pendingLabel ?? (earlier === 0 ? `fund stewards g${data.generation}` : `fund stewards g${data.generation} top-up ${earlier}`);
    await run.send(label, deployer, [
      {
        typeUrl: "/cosmos.bank.v1beta1.MsgMultiSend",
        value: {
          inputs: [{ address: deployer.address, coins: [{ denom: network.denom, amount: String(total) }] }],
          outputs,
        },
      },
    ]);
  }
}

// ---------------------------------------------------------------- store

function storeMsg(name) {
  return {
    typeUrl: "/cosmwasm.wasm.v1.MsgStoreCode",
    value: { sender: deployer.address, wasmByteCode: gzipSync(wasm[name].bytes, { level: 9 }) },
  };
}

for (const c of CONTRACTS) {
  const entry = (data.codes[c.name] ??= { artifact: c.artifact, sha256: wasm[c.name].sha256, built_from: wasm[c.name].builtFrom, bytes: wasm[c.name].bytes.length });
  entry.built_from ??= wasm[c.name].builtFrom;
  if (entry.code_id === undefined) {
    const label = `store ${c.name}`;
    const result = await run.send(label, deployer, [storeMsg(c.name)]);
    const events = result?.events ?? (await deployer.client.getTx(data.txs[label].hash)).events;
    entry.code_id = Number(eventAttributes(events, "store_code").code_id);
    if (!Number.isSafeInteger(entry.code_id)) throw new Error(`${label}: no store_code.code_id event`);
    data.txs[label].code_id = entry.code_id;
    record.save();
  }
  const onChain = await rest(network, `/cosmwasm/wasm/v1/code/${entry.code_id}`);
  const dataHash = String(onChain.body?.code_info?.data_hash ?? "").toLowerCase();
  if (dataHash !== entry.sha256) {
    throw new Error(`code ${entry.code_id} (${c.name}) on chain has hash ${dataHash}, expected ${entry.sha256}`);
  }
  entry.data_hash_checked_at = new Date().toISOString();
  record.save();
}
console.log("every stored code hash matches deploy/checksums.txt");

// ---------------------------------------------------------------- instantiate

// A record keeps the messages it was deployed with; a fresh deployment builds them.
const listed = [addr["tab-rounds"], addr["tab-bond"], addr["tab-book"]];
const instantiateMsgs = data.parameters?.instantiate ?? {
  curation: curationInstantiate(data.stewards.map((s) => s.address)),
  "tab-rounds": roundsInstantiate(),
  // Rounds, bond and book are listed from the first block, at their predicted
  // addresses: bond and book are instantiated right after the registry.
  "tab-registry": registryInstantiate({ curation: addr.curation, tabContracts: listed }),
  "tab-bond": bondInstantiate({ registry: addr["tab-registry"] }),
  "tab-book": bookInstantiate({
    registry: addr["tab-registry"],
    bond: addr["tab-bond"],
    curation: addr.curation,
    treasury: deployer.address,
  }),
};
// A deployment recorded before the vault existed gains its message; the vault
// pays its share of each realised discount to the book's treasury.
instantiateMsgs["tab-vault"] ??= vaultInstantiate({
  registry: addr["tab-registry"],
  book: addr["tab-book"],
  bond: addr["tab-bond"],
  treasury: instantiateMsgs["tab-book"].treasury,
});
// The registry administers every Tab contract and itself; curation stays without an admin.
const admins = {
  curation: "",
  "tab-rounds": addr["tab-registry"],
  "tab-registry": addr["tab-registry"],
  "tab-bond": addr["tab-registry"],
  "tab-book": addr["tab-registry"],
  "tab-vault": addr["tab-registry"],
};
data.parameters = { ...data.parameters, testnet: data.parameters?.testnet ?? TESTNET, instantiate: instantiateMsgs };
record.save();

for (const c of CONTRACTS) {
  const address = addr[c.name];
  const entry = (data.contracts[c.name] ??= {});
  Object.assign(entry, {
    address,
    salt: Buffer.from(salt(c.name)).toString("utf8"),
    code_id: data.codes[c.name].code_id,
    instantiated_code_id: entry.instantiated_code_id ?? data.codes[c.name].code_id,
    instantiated_sha256: entry.instantiated_sha256 ?? data.codes[c.name].sha256,
    admin: admins[c.name] || null,
    label: c.label,
    link: run.link(address),
  });
  const label = `instantiate ${c.name}`;
  const info = await contractInfo(network, address);
  if (info) {
    if (Number(info.code_id) !== entry.code_id) {
      throw new Error(`${address} exists with code ${info.code_id}, expected ${entry.code_id}`);
    }
    if (!run.done(label) && !data.pending[label]) {
      throw new Error(`${address} exists but this record never instantiated it; investigate before going on`);
    }
  }
  if (!run.done(label)) {
    const result = await run.send(label, deployer, [
      {
        typeUrl: "/cosmwasm.wasm.v1.MsgInstantiateContract2",
        value: {
          sender: deployer.address,
          admin: admins[c.name],
          codeId: BigInt(entry.code_id),
          label: c.label,
          msg: json(instantiateMsgs[c.name]),
          funds: [],
          salt: salt(c.name),
          fixMsg: false,
        },
      },
    ]);
    const made = eventAttributes(result.events, "instantiate")._contract_address;
    if (made !== address) throw new Error(`${label}: the chain made ${made}, the salts predicted ${address}`);
    data.txs[label].contract = address;
  }
  record.save();
}

// The testnet generation 1 registry listed only rounds at instantiation (its
// code then required existing contracts) and listed bond and book through a
// curation change; the record keeps that history under `changes`. A fresh
// deployment lists all three at genesis, so the read-back below is the check.
const registry = addr["tab-registry"];

// ---------------------------------------------------------------- the vault (phase two)

await wireVault();

/**
 * Curation sets the vault in the book and proposes it in the bond in one
 * proposal; after the later of both waits (twice the Bond notice plus one
 * second; the book also waits at least the registry's timelock) anyone
 * accepts both in one transaction; then curation lists it in `tab_contracts`.
 */
async function wireVault() {
  const vault = addr["tab-vault"];
  const wiring = (data.vault_wiring ??= {});
  const bookConfig = () => smart(network, addr["tab-book"], { config: {} });
  const bondConfig = () => smart(network, addr["tab-bond"], { config: {} });
  let [book, bond] = await Promise.all([bookConfig(), bondConfig()]);
  if (book.vault !== vault || bond.vault !== vault) {
    if ((book.pending_vault?.vault !== vault && book.vault !== vault) || (bond.proposed_vault?.vault !== vault && bond.vault !== vault)) {
      const msgs = [];
      if (book.vault !== vault) msgs.push(wasmExecuteCosmosMsg(addr["tab-book"], { set_vault: { vault } }));
      if (bond.vault !== vault) msgs.push(wasmExecuteCosmosMsg(addr["tab-bond"], { propose_vault: { vault } }));
      await throughCuration(run, {
        key: "propose vault",
        title: "Tab Vault (phase two) for the book and the bond",
        description: `Sets ${vault} as tab-book's vault and proposes it to tab-bond; both accept after twice the Bond notice plus one second.`,
        msgs,
        curation: addr.curation,
        proposer: stewards[0],
        voter: stewards[1],
        queues: false,
      });
      [book, bond] = await Promise.all([bookConfig(), bondConfig()]);
    }
    const ready = Math.max(book.vault === vault ? 0 : Number(book.pending_vault?.eta ?? 0), bond.vault === vault ? 0 : Number(bond.proposed_vault?.accept_after ?? 0));
    wiring.accept_after = ready;
    record.save();
    await untilChainTime(network, ready + 1, "the vault's acceptance delay");
    const msgs = [];
    if (book.vault !== vault) msgs.push(executeMsg(deployer.address, addr["tab-book"], { accept_vault: {} }));
    if (bond.vault !== vault) msgs.push(executeMsg(deployer.address, addr["tab-bond"], { accept_vault: {} }));
    for (let attempt = 1; ; attempt += 1) {
      const sim = await run.simulate(deployer, msgs);
      if (sim.ok) break;
      if (attempt >= 6) throw new Error(`accept vault: simulation keeps failing: ${sim.error}`);
      await sleep(6_000);
    }
    await run.send("accept vault", deployer, msgs);
    [book, bond] = await Promise.all([bookConfig(), bondConfig()]);
    if (book.vault !== vault || bond.vault !== vault) throw new Error(`after accept_vault the book holds ${book.vault} and the bond ${bond.vault}, not ${vault}`);
  }
  // Listed only now that book and bond hold it (INTERFACES: deploy-order trap).
  const reg = await smart(network, registry, { config: {} });
  if (!reg.tab_contracts.includes(vault)) {
    const contracts = [...reg.tab_contracts, vault];
    await throughCuration(run, {
      key: "list vault",
      title: "List the Tab Vault in the registry's tab_contracts",
      description: "Book and bond hold the vault; the registry now guards collections against it and administers its migrations.",
      msgs: [wasmExecuteCosmosMsg(registry, { queue_change: { target: { config: {} }, change: { set_tab_contracts: { contracts } } } })],
      curation: addr.curation,
      proposer: stewards[0],
      voter: stewards[1],
    });
    await applyQueued(run, { key: "list vault", registry, sender: deployer });
  }
  wiring.done_at ??= new Date().toISOString();
  record.save();
  console.log(`vault ${vault}: held by book and bond, listed in tab_contracts`);
}

// ---------------------------------------------------------------- read back

const readback = {};
async function expectEqual(what, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  readback[what] = ok ? "ok" : { got, want };
  if (!ok) console.error(`MISMATCH ${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  return ok;
}

let mismatches = 0;
for (const c of CONTRACTS) {
  const info = await contractInfo(network, addr[c.name]);
  if (!(await expectEqual(`${c.name} code_id`, Number(info?.code_id), data.codes[c.name].code_id))) mismatches += 1;
  if (!(await expectEqual(`${c.name} admin`, info?.admin ?? "", admins[c.name]))) mismatches += 1;
  if (!(await expectEqual(`${c.name} creator`, info?.creator, deployer.address))) mismatches += 1;
}
{
  const cur = await smart(network, addr.curation, { threshold: {} });
  if (!(await expectEqual("curation threshold", cur, { absolute_count: { weight: 2, total_weight: 3 } }))) mismatches += 1;
  const voters = await smart(network, addr.curation, { list_voters: {} });
  const got = voters.voters.map((v) => [v.addr, v.weight]).sort();
  const want = data.stewards.map((s) => [s.address, 1]).sort();
  if (!(await expectEqual("curation voters", got, want))) mismatches += 1;

  // The vault is listed last, after book and bond accepted it.
  const reg = await smart(network, registry, { config: {} });
  const regWant = { ...instantiateMsgs["tab-registry"], tab_contracts: [...listed, addr["tab-vault"]] };
  const regGot = Object.fromEntries(Object.keys(regWant).map((k) => [k, reg[k]]));
  if (!(await expectEqual("tab-registry config", regGot, regWant))) mismatches += 1;

  const bond = await smart(network, addr["tab-bond"], { config: {} });
  const bondWant = { ...instantiateMsgs["tab-bond"], vault: addr["tab-vault"], proposed_vault: null, proposed_removal: null, retiring: [] };
  if (!(await expectEqual("tab-bond config", sortKeys(bond), sortKeys(bondWant)))) mismatches += 1;

  const book = await smart(network, addr["tab-book"], { config: {} });
  const bookWant = { ...instantiateMsgs["tab-book"], vault: addr["tab-vault"], pending_vault: null };
  const bookGot = Object.fromEntries(Object.keys(bookWant).map((k) => [k, book[k]]));
  // A later code version may add a defaulted field inside an entry (`credit[].min_bond`).
  if (!covers(bookGot, bookWant)) {
    readback["tab-book config"] = { got: bookGot, want: bookWant };
    console.error(`MISMATCH tab-book config: got ${JSON.stringify(bookGot)}, want ${JSON.stringify(bookWant)}`);
    mismatches += 1;
  } else readback["tab-book config"] = "ok";
  const extra = Object.keys(book).filter((k) => !(k in bookWant));
  if (extra.length > 0) readback["tab-book config extra fields"] = Object.fromEntries(extra.map((k) => [k, book[k]]));

  // Bond and book were listed by a change, not at instantiation: no service may
  // name a Tab contract as its collection.
  const registered = (await smart(network, registry, { services: { start_after: null, limit: 100 } })).services;
  const tabAddresses = new Set([registry, ...listed, addr["tab-vault"]]);
  const offending = registered.filter((s) => s.collections.some((c) => tabAddresses.has(c.address)));
  readback["no service collects to a Tab contract"] = offending.length === 0 ? "ok" : { offending: offending.map((s) => s.service_id) };
  if (offending.length > 0) mismatches += 1;
  data.services_at_readback = { count: registered.length, ids: registered.map((s) => s.service_id), at: new Date().toISOString() };

  const rounds = await smart(network, addr["tab-rounds"], { config: {} });
  if (!(await expectEqual("tab-rounds config", rounds, instantiateMsgs["tab-rounds"]))) mismatches += 1;

  const v = instantiateMsgs["tab-vault"];
  const vault = await smart(network, addr["tab-vault"], { config: {} });
  const vaultWant = { registry: v.registry, book: v.book, bond: v.bond, treasury: v.treasury, denom: v.denom, params: v.params, pending_params: null };
  if (!(await expectEqual("tab-vault config", sortKeys(vault), sortKeys(vaultWant)))) mismatches += 1;
  const token = await smart(network, addr["tab-vault"], { token_info: {} });
  const tokenGot = { name: token.name, symbol: token.symbol, decimals: token.decimals };
  if (!(await expectEqual("tab-vault share token", tokenGot, { name: v.share_name, symbol: v.share_symbol, decimals: v.share_decimals }))) mismatches += 1;
}
data.readback = { at: new Date().toISOString(), checks: readback };
record.save();

/** Whether `got` holds everything `want` says, at every depth (fields added later are allowed). */
function covers(got, want) {
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((item, i) => covers(got[i], item));
  if (want && typeof want === "object") return got !== null && typeof got === "object" && Object.keys(want).every((k) => covers(got[k], want[k]));
  return JSON.stringify(got) === JSON.stringify(want);
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

// ---------------------------------------------------------------- per-contract views

writeContractViews(network, data);

if (mismatches > 0) {
  console.error(`${mismatches} read-back mismatch(es); see readback in the record`);
  process.exit(1);
}
console.log("read back: every code, admin and config matches");

// ---------------------------------------------------------------- Tab's services (needs an ME ID)

if (withServices) {
  await deployServices();
}

const left = await deployer.client.getBalance(deployer.address, network.denom);
data.deployer_balance_after_umec = left.amount;
record.save();
console.log(`\ndeployer balance ${left.amount} ${network.denom}`);
console.log(`record ${record.file}`);
console.log("next: pnpm --filter @tabai/app deployments, then node ../scripts/run-records.mjs");

async function deployServices() {
  const file = resolve(network.keysDir, "services.mnemonic");
  const owner = await signerFromFile(network, file);
  const did = await rest(network, `/metaearth/did/did?address=${owner.address}`);
  const info = did.body?.info;
  const tier = info?.status === "DID_STATUS_ACTIVE" ? (info.kycLevel === "KYC_LEVEL_ONE" ? 1 : info.kycLevel === "KYC_LEVEL_NONE" ? 0 : 2) : 0;
  if (tier === 0) {
    console.error(
      `\nWAITING ON AN ME ID: the services key ${owner.address} has ${info ? `an ME ID that is ${info.status} at ${info.kycLevel}` : "no ME ID"}.\n` +
        "register_service needs an active ME ID at KYC level 1 or more on the sender (level 2 for credit).\n" +
        `Request one for ${owner.address} at ${network.faucet}, then run: node deploy.mjs --network ${network.name} --services`,
    );
    process.exit(3);
  }
  const services = readServicesFile();
  data.services ??= { owner: owner.address, owner_did: info.did, bond_umec_each: bondUmec.toString(), registered: {} };
  record.save();

  const have = BigInt((await owner.client.getBalance(owner.address, network.denom)).amount);
  if (have < SERVICES_FUND_UMEC / 2n) {
    await run.send("fund services key", deployer, [
      {
        typeUrl: "/cosmos.bank.v1beta1.MsgSend",
        value: {
          fromAddress: deployer.address,
          toAddress: owner.address,
          amount: [{ denom: network.denom, amount: String(SERVICES_FUND_UMEC - have) }],
        },
      },
    ]);
  }

  await registerAndBond(run, { network, registry, bond: addr["tab-bond"], owner, bondFrom: deployer, file: services, bondUmec });
  for (const s of services.services) data.services.registered[s.serviceId] = true;
  record.save();
  await curate(run, {
    network,
    registry,
    curation: addr.curation,
    ownerDid: info.did,
    serviceIds: services.services.map((s) => s.serviceId),
    proposer: stewards[0],
    voter: stewards[1],
    applier: deployer,
  });
  console.log("services registered, bonded and curated");
}
