// Deploys tab-probe and measures ME Network with it (gas tests on testnet only).
//
// Steps: check the deployer's balance (stop if zero); store the wasm (skipped
// if the records already hold this exact code); instantiate with the deployer
// as admin (skipped if already done); run `whoami`; query `did_raw` for the
// deployer and for a fresh random address; run the gas tests (limit_bench with
// 0 records as a baseline, verify_sig once, multi_send with 1, 10, 50 and 100
// outputs of 1 umec each, limit_bench with 32, 128 and 512 records).
//
// Every transaction is simulated, broadcast once and polled by hash. Hashes of
// store and instantiate are saved before polling, so a rerun after a timeout
// checks them instead of sending again. A failed gas test is recorded and the
// rest still run; the exit code is non-zero if any step failed. Results go to
// deploy/records/testnet-probe.json after every step, with explorer links.
//
// Storing a different artifact over an existing record needs
// `--supersede-reason "<why>"`: the old code id, contract and transactions move
// to `superseded` with that reason, and the old contract is left untouched.
//
// Mainnet: only the store, the instantiate, one `whoami` and one `did_raw`
// query, and nothing at all is signed unless `--approved-batch <id>` names the
// batch printed by a run without it (lib/mainnet-probe.mjs). `--preflight` is
// keyless on either network: chain id, app version, wasm upload permissions,
// minimum gas price, the deployer's balance, the upgrade plan and the fees
// the probe would cost, written to deploy/records/<network>-preflight.json.
//
// Usage: node probe.mjs --network testnet [--supersede-reason "<why>"]
//        node probe.mjs --network mainnet --preflight
//        node probe.mjs --network mainnet                       prints the batch, sends nothing
//        node probe.mjs --network mainnet --approved-batch <id> sends exactly that batch

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { SigningCosmWasmClient } from "@cosmjs/cosmwasm";
import { Random, Secp256k1, sha256 } from "@cosmjs/crypto";
import { toBase64, toBech32, toUtf8 } from "@cosmjs/encoding";
import { REPO_DIR, accountLink, networkFromArgs, txLink } from "./lib/networks.mjs";
import { confirmTx, eventAttributes, minGasPrice, rest, sendOnce, walletFromFile } from "./lib/chain.mjs";
import { preflight, probeBatch } from "./lib/mainnet-probe.mjs";
import { findBuiltFrom } from "../scripts/verify-onchain-code.mjs";

const network = networkFromArgs(process.argv.slice(2), { allowMainnet: true });
const mainnet = network.name === "mainnet";
const ARTIFACT = resolve(REPO_DIR, "contracts/artifacts/tab_probe.wasm");
const CHECKSUMS = resolve(REPO_DIR, "deploy/checksums.txt");
const MULTI_SEND_SIZES = [1, 10, 50, 100];
const LIMIT_BENCH_SIZES = [32, 128, 512];
const STORAGE_BENCH_SIZES = [128, 512];
const args = process.argv.slice(2);
const supersedeReason = args.includes("--supersede-reason") ? args[args.indexOf("--supersede-reason") + 1] : undefined;
const approvedBatch = args.includes("--approved-batch") ? args[args.indexOf("--approved-batch") + 1] : undefined;

// ---------------------------------------------------------------- preflight and the mainnet gate

if (args.includes("--preflight") || mainnet) {
  const bytes = readFileSync(ARTIFACT);
  const artifact = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
  const listedSum = readFileSync(CHECKSUMS, "utf8").match(/^([0-9a-f]{64})\s+\*?tab_probe\.wasm$/m)?.[1];
  if (listedSum !== artifact.sha256) throw new Error(`tab_probe.wasm (${artifact.sha256}) does not match deploy/checksums.txt (${listedSum}); rebuild first`);
  // The address only: deriving it reads the local key file and touches no network.
  const [{ address }] = await (await walletFromFile(network.mnemonicFile, network.prefix)).getAccounts();
  if (args.includes("--preflight")) {
    const report = await preflight({ network, deployer: address, artifact });
    const out = resolve(REPO_DIR, `deploy/records/${network.name}-preflight.json`);
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
    console.log(`\nwrote ${out}; nothing was signed or sent`);
    process.exit(0);
  }
  const { id, batch } = probeBatch({ network, deployer: address, artifact });
  console.log(`The mainnet probe batch (id ${id}):\n${JSON.stringify(batch, null, 2)}`);
  if (approvedBatch === undefined) {
    console.log(`\nNothing was signed or sent. Once the owner approves this exact batch, run:\n  node probe.mjs --network mainnet --approved-batch ${id}`);
    process.exit(0);
  }
  if (approvedBatch !== id) {
    console.error(`\nerror: --approved-batch ${approvedBatch} does not name this batch (${id}); nothing was sent`);
    process.exit(1);
  }
  console.log(`\nbatch ${id} approved; sending it`);
}

// ---------------------------------------------------------------- records

const records = existsSync(network.probeRecords)
  ? JSON.parse(readFileSync(network.probeRecords, "utf8"))
  : { network: network.name, chain_id: network.chainId };
records.txs ??= {};
records.queries ??= {};
records.pending ??= {};
records.superseded ??= [];

function save() {
  records.updated_at = new Date().toISOString();
  mkdirSync(dirname(network.probeRecords), { recursive: true });
  writeFileSync(network.probeRecords, `${JSON.stringify(records, null, 2)}\n`);
}

function record(step, result, extra = {}) {
  records.txs[step] = {
    hash: result.hash,
    height: result.height,
    gas_simulated: result.gasSimulated,
    gas_wanted: result.gasWanted,
    gas_used: result.gasUsed,
    fee_umec: result.fee,
    link: txLink(network, result.hash),
    at: new Date().toISOString(),
    ...extra,
  };
  delete records.pending[step];
  save();
  console.log(`${step.padEnd(18)} gas ${String(result.gasUsed).padStart(9)}  ${txLink(network, result.hash)}`);
}

let failures = 0;

/** Runs one measured step; a failure is recorded and the run goes on. */
async function step(name, run) {
  try {
    await run();
  } catch (err) {
    failures += 1;
    records.txs[name] = { error: err.message, at: new Date().toISOString() };
    save();
    console.error(`${name.padEnd(18)} FAILED: ${err.message}`);
  }
}

// ---------------------------------------------------------------- artifact

if (!existsSync(ARTIFACT)) {
  throw new Error(`${ARTIFACT} is missing; run contracts/scripts/build.sh first`);
}
const wasm = readFileSync(ARTIFACT);
const checksum = createHash("sha256").update(wasm).digest("hex");
const listed = readFileSync(CHECKSUMS, "utf8").match(/^([0-9a-f]{64})\s+\*?tab_probe\.wasm$/m)?.[1];
if (listed !== checksum) {
  throw new Error(`tab_probe.wasm (${checksum}) does not match deploy/checksums.txt (${listed}); rebuild first`);
}
// The commit whose deploy/checksums.txt first lists this hash; verify-onchain-code checks the code against it.
const builtFrom = findBuiltFrom("tab_probe.wasm", checksum);
if (builtFrom === undefined && !(records.code_id && records.artifact_stored === checksum)) {
  throw new Error(`tab_probe.wasm (${checksum}) is listed in no committed deploy/checksums.txt; commit the rebuilt checksums first`);
}

if (records.code_id && records.artifact_stored !== checksum && !supersedeReason) {
  console.error(
    `error: code ${records.code_id} holds another artifact (${records.artifact_stored}); ` +
      `pass --supersede-reason "<why>" to store this one beside it`,
  );
  process.exit(1);
}

// ---------------------------------------------------------------- connect

const wallet = await walletFromFile(network.mnemonicFile, network.prefix);
const [{ address: deployer }] = await wallet.getAccounts();
const client = await SigningCosmWasmClient.connectWithSigner(network.rpc, wallet);
const chainId = await client.getChainId();
if (chainId !== network.chainId) {
  throw new Error(`connected to ${chainId}, expected ${network.chainId}`);
}

const balance = await client.getBalance(deployer, network.denom);
console.log(`deployer ${deployer}: ${balance.amount} ${network.denom}`);
if (BigInt(balance.amount) === 0n) {
  console.error(
    `\nThe deployer holds no MEC, so nothing was sent.\n` +
      (mainnet
        ? `Send a small amount of MEC to ${deployer} (see --preflight for the fees), then run this again.`
        : `A team member must claim testnet MEC for ${deployer} at ${network.faucet}\n(it needs an email code and a captcha), then run this again.`),
  );
  process.exit(2);
}

const price = await minGasPrice(network);
const nodeInfo = await rest(network, "/cosmos/base/tendermint/v1beta1/node_info");
Object.assign(records, {
  deployer,
  deployer_link: accountLink(network, deployer),
  app_version: nodeInfo.body?.application_version?.version ?? null,
  min_gas_price: price.text,
  fee_floor_umec: network.feeFloor.toString(),
  artifact: { file: "tab_probe.wasm", sha256: checksum, bytes: wasm.length },
});
save();

const send = (label, messages) =>
  sendOnce({
    client,
    network,
    price,
    address: deployer,
    label,
    messages,
    onHash: (hash) => {
      records.pending[label] = hash;
      save();
    },
  });

/** A result for `label`: the saved pending transaction if there is one, else a new one. */
async function sendOrResume(label, messages) {
  const pending = records.pending[label];
  const result = pending
    ? await confirmTx(client, pending, label).then((r) => (console.log(`${label}: resumed ${pending}`), r))
    : await send(label, messages);
  delete records.pending[label];
  return result;
}

const exec = (label, msg, funds = []) =>
  send(label, [
    {
      typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
      value: { sender: deployer, contract: records.contract, msg: toUtf8(JSON.stringify(msg)), funds },
    },
  ]);

// ---------------------------------------------------------------- store and instantiate

if (records.code_id && records.artifact_stored === checksum) {
  console.log(`code ${records.code_id} already holds this artifact; not storing again`);
} else {
  if (records.code_id) {
    if (!supersedeReason) {
      throw new Error(
        `code ${records.code_id} holds another artifact (${records.artifact_stored}); ` +
          `pass --supersede-reason "<why>" to store this one beside it`,
      );
    }
    records.superseded.push({
      code_id: records.code_id,
      contract: records.contract ?? null,
      contract_link: records.contract_link ?? null,
      artifact_sha256: records.artifact_stored,
      built_from: records.built_from ?? findBuiltFrom("tab_probe.wasm", records.artifact_stored) ?? null,
      reason: supersedeReason,
      superseded_at: new Date().toISOString(),
      note: "left as deployed: not migrated or changed",
      txs: records.txs,
      queries: records.queries,
    });
    records.txs = {};
    records.queries = {};
    delete records.contract;
    delete records.contract_link;
    save();
  }
  const result = await sendOrResume("store", [
    {
      typeUrl: "/cosmwasm.wasm.v1.MsgStoreCode",
      value: { sender: deployer, wasmByteCode: gzipSync(wasm, { level: 9 }) },
    },
  ]);
  records.code_id = eventAttributes(result.events, "store_code").code_id;
  if (!records.code_id) throw new Error(`store ${result.hash}: no store_code.code_id event`);
  records.artifact_stored = checksum;
  records.built_from = builtFrom;
  delete records.contract;
  record("store", result, { code_id: records.code_id });
}

const onChain = await rest(network, `/cosmwasm/wasm/v1/code/${records.code_id}`);
const dataHash = String(onChain.body?.code_info?.data_hash ?? "").toLowerCase();
if (dataHash !== checksum) {
  throw new Error(`code ${records.code_id} on chain has hash ${dataHash}, expected ${checksum}`);
}
console.log(`code ${records.code_id} on chain matches ${checksum}`);

if (records.contract) {
  console.log(`contract ${records.contract} already instantiated`);
} else {
  const result = await sendOrResume("instantiate", [
    {
      typeUrl: "/cosmwasm.wasm.v1.MsgInstantiateContract",
      value: {
        sender: deployer,
        admin: deployer,
        codeId: BigInt(records.code_id),
        label: "tab-probe",
        msg: toUtf8("{}"),
        funds: [],
      },
    },
  ]);
  records.contract = eventAttributes(result.events, "instantiate")._contract_address;
  if (!records.contract) throw new Error(`instantiate ${result.hash}: no instantiate._contract_address event`);
  records.contract_link = accountLink(network, records.contract);
  record("instantiate", result, { contract: records.contract });
}

// ---------------------------------------------------------------- ME ID

await step("whoami", async () => {
  const result = await exec("whoami", { whoami: {} });
  record("whoami", result, { attributes: eventAttributes(result.events, "wasm") });
});

// Mainnet reads the deployer only, as the approved batch says.
const freshAddress = toBech32(network.prefix, Random.getBytes(20));
for (const [name, address] of mainnet
  ? [["did_raw_deployer", deployer]]
  : [
      ["did_raw_deployer", deployer],
      ["did_raw_fresh", freshAddress],
    ]) {
  await step(name, async () => {
    const answer = await client.queryContractSmart(records.contract, { did_raw: { address } });
    records.queries[name] = { address, ...answer, at: new Date().toISOString() };
    save();
    console.log(`${name.padEnd(18)} ${answer.outcome}: ${answer.text}`);
  });
}

// ---------------------------------------------------------------- gas tests (testnet only)

if (!mainnet) {
  await step("limit_bench_0", async () => {
    // Baseline: an execute that does almost nothing, to separate fixed costs.
    const result = await exec("limit_bench_0", { limit_bench: { records: 0 } });
    record("limit_bench_0", result, { records: 0, limit: eventAttributes(result.events, "wasm").limit });
  });

  await step("verify_sig", async () => {
    // An ephemeral key, never stored or printed.
    const keypair = await Secp256k1.makeKeypair(Random.getBytes(32));
    const digest = sha256(toUtf8(`tab-on-me/probe/${Date.now()}`));
    const signature = (await Secp256k1.createSignature(digest, keypair.privkey)).toFixedLength().slice(0, 64);
    const result = await exec("verify_sig", {
      verify_sig: {
        pubkey: toBase64(Secp256k1.compressPubkey(keypair.pubkey)),
        digest: toBase64(digest),
        signature: toBase64(signature),
      },
    });
    record("verify_sig", result);
  });

  for (const n of MULTI_SEND_SIZES) {
    await step(`multi_send_${n}`, async () => {
      const outputs = Array.from({ length: n }, () => ({
        address: toBech32(network.prefix, Random.getBytes(20)),
        amount: "1",
      }));
      const result = await exec(`multi_send_${n}`, { multi_send: { outputs } }, [
        { denom: network.denom, amount: String(n) },
      ]);
      record(`multi_send_${n}`, result, { outputs: n });
    });
  }

  for (const n of LIMIT_BENCH_SIZES) {
    await step(`limit_bench_${n}`, async () => {
      const result = await exec(`limit_bench_${n}`, { limit_bench: { records: n } });
      record(`limit_bench_${n}`, result, { records: n, limit: eventAttributes(result.events, "wasm").limit });
    });
  }

  for (const n of STORAGE_BENCH_SIZES) {
    // First call writes what is missing, second only reads and computes.
    for (const pass of ["write", "read"]) {
      const name = `limit_bench_storage_${n}_${pass}`;
      await step(name, async () => {
        const result = await exec(name, { limit_bench_storage: { records: n } });
        const attrs = eventAttributes(result.events, "wasm");
        record(name, result, { records: n, written: attrs.written, limit: attrs.limit });
      });
    }
  }

}

const left = await client.getBalance(deployer, network.denom);
records.deployer_balance_after_umec = left.amount;
save();
console.log(`\ndeployer balance ${left.amount} ${network.denom}`);
console.log(`contract ${records.contract_link}\nrecords  ${network.probeRecords}`);
if (failures > 0) {
  console.error(`${failures} step(s) failed; see the records`);
  process.exit(1);
}
