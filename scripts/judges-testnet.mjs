#!/usr/bin/env node
// Readies the two judge wallets on testnet and proves they work.
//
// The judge wallets are EVM-style (ethsecp256k1) keys, the address the Meta
// Earth Wallet extension and Keplr (with the style Tab suggests) show for an
// imported phrase. Their phrases live in keys/judges/ (git-ignored, never
// printed) and reach judges only through the private submission folder.
//
// For each judge wallet the script:
// 1. stops if the wallet has no active ME ID on chain (the faucet's "Testnet
//    ME ID" request must be approved first);
// 2. tops it up from the testnet deployer to FUND_UMEC (0.3 test MEC) when it
//    holds less;
// 3. signs `whoami` on Tab's testnet probe with the judge key itself, so the
//    contract reads the wallet's ME ID inside a transaction it signed.
// Every transaction is recorded in deploy/records/testnet-judges.json, so it
// lands in RUN_RECORDS.md and `pnpm verify:chain` checks it.
//
// Testnet only. Usage: node scripts/judges-testnet.mjs

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { KEYS_DIR, NETWORKS, RECORDS_DIR } = await import(join(REPO, "deploy", "lib", "networks.mjs"));
const chainLib = await import(join(REPO, "packages", "chain", "dist", "node.js"));

const network = NETWORKS.testnet;
const DENOM = "umec";
const FUND_UMEC = 30_000_000n; // 0.3 test MEC: every owner step of the judges' guide, many times over
const JUDGES = ["judge-1", "judge-2"];
const RECORD = join(RECORDS_DIR, "testnet-judges.json");
const PROBE = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-probe.json"), "utf8")).contract;

const die = (message) => {
  console.error(`\njudge wallets FAILED: ${message}`);
  process.exit(1);
};
const must = (result, what) => {
  if (!result.ok) die(`${what}: ${result.error.code}: ${result.error.message}`);
  return result.value;
};

const record = existsSync(RECORD)
  ? JSON.parse(readFileSync(RECORD, "utf8"))
  : {
      network: "testnet",
      chain_id: network.chainId,
      about: "The two judge wallets (EVM-style keys with verified test ME IDs): their funding from the deployer and a whoami each signs on the probe. Their phrases are never in the repository.",
      wallets: {},
      txs: {},
      pending: {},
    };
const save = () => {
  record.updated_at = new Date().toISOString();
  mkdirSync(dirname(RECORD), { recursive: true });
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
};
const link = (hash) => `${network.explorer}/en-US/transactions/${hash}`;

/** Sends once under `label` (or resumes its saved hash) and records the landed transaction. */
async function send(label, signing, messages, extra = {}) {
  if (record.txs[label]?.hash) {
    console.log(`${label.padEnd(30)} already recorded  ${record.txs[label].link}`);
    return;
  }
  let outcome;
  const pending = record.pending[label];
  if (pending) {
    for (let i = 0; i < 40 && outcome === undefined; i += 1) {
      const found = must(await signing.chain.getTx(pending), "lookup");
      if (found !== null) outcome = found.code === 0 ? { ok: true, value: found } : { ok: false, error: chainLib.failedTxError(found) };
      else await new Promise((r) => setTimeout(r, 3000));
    }
    if (outcome === undefined) die(`${label}: ${pending} is still not in a block`);
  } else {
    outcome = await signing.send(messages, {
      onHash: (hash) => {
        record.pending[label] = hash;
        save();
      },
    });
  }
  const tx = must(outcome, label);
  record.txs[label] = { hash: tx.hash, height: tx.height, signer: signing.address, gas_wanted: Number(tx.gasWanted), gas_used: Number(tx.gasUsed), link: link(tx.hash), at: new Date().toISOString(), ...extra };
  delete record.pending[label];
  save();
  console.log(`${label.padEnd(30)} gas ${String(tx.gasUsed).padStart(9)}  ${link(tx.hash)}`);
}

const config = must(chainLib.chainConfig("testnet"), "config");
const chain = must(await chainLib.MeChainClient.connect(config), "connect");
const deployer = must(await chainLib.loadKey({ mnemonicFile: network.mnemonicFile }), "deployer key");
const deployerSigning = new chainLib.MeSigningClient(chain, chainLib.keySigner(deployer));
const json = (value) => new TextEncoder().encode(JSON.stringify(value));

for (const name of JUDGES) {
  const file = join(KEYS_DIR, "judges", `${name}.mnemonic`);
  if (!existsSync(file)) die(`${file} is missing`);
  const judge = must(await chainLib.loadKey({ mnemonicFile: file }, { kind: "ethsecp256k1" }), name);
  const id = await fetch(`${network.rest}/metaearth/did/did?address=${judge.address}`, { signal: AbortSignal.timeout(30_000) }).then((r) => r.json());
  const info = id?.info;
  if (info?.address !== judge.address || info.status !== "DID_STATUS_ACTIVE") die(`${name} ${judge.address} has no ME ID yet: request a Testnet ME ID for it at the faucet, then run this again`);
  record.wallets[name] = { address: judge.address, key_style: "ethsecp256k1 (EVM-style), m/44'/118'/0'/0/0", did: info.did, status: info.status, kyc_level: info.kycLevel, region: info.regionId };
  save();
  console.log(`${name} ${judge.address}: ME ID ${info.did}, ${info.kycLevel}, ${info.regionId}`);

  const held = BigInt((await fetch(`${network.rest}/cosmos/bank/v1beta1/balances/${judge.address}/by_denom?denom=${DENOM}`).then((r) => r.json()))?.balance?.amount ?? "0");
  if (held < FUND_UMEC) {
    await send(`fund ${name}`, deployerSigning, [
      { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: deployer.address, toAddress: judge.address, amount: [{ denom: DENOM, amount: String(FUND_UMEC - held) }] } },
    ], { amount_umec: String(FUND_UMEC - held) });
  }

  const judgeSigning = new chainLib.MeSigningClient(chain, chainLib.keySigner(judge));
  await send(`whoami ${name}`, judgeSigning, [
    { typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract", value: { sender: judge.address, contract: PROBE, msg: json({ whoami: {} }), funds: [] } },
  ], { contract: PROBE, proves: "the judge key signs (EVM-style) and the contract reads its ME ID inside the transaction" });
}

console.log(`\njudge wallets ready; record ${RECORD}`);
