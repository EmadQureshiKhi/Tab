#!/usr/bin/env node
/**
 * Tops up the hosted back end's testnet keys from the testnet deployer, for gas.
 *
 *   node deploy/hosting/fund.mjs [--dry-run]
 *
 * For each key below whose balance is under its floor, sends one top-up of
 * `amount` umec (MEC has 8 decimals: 5,000,000 umec is 0.05 MEC):
 * - the keeper (`keeperMnemonic` in config.json), which pays for every action it sends;
 * - the gateway's operator (`operatorMnemonic`), which pays for `record_deliveries`.
 *
 * Each transfer is broadcast once and polled by hash through deploy/lib, and
 * remembered in deploy/hosting/funding.testnet.json, so a rerun resumes a
 * pending transfer instead of sending it again. Testnet only; mnemonics are
 * read from keys/ and never printed. Needs `pnpm install --ignore-workspace`
 * in deploy/.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { rest, walletFromFile } from "../lib/chain.mjs";
import { Record, Run, signerFromFile } from "../lib/kit.mjs";
import { KEYS_DIR, NETWORKS } from "../lib/networks.mjs";
import { HOSTING, log } from "./lib/sh.mjs";

const config = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
const network = NETWORKS.testnet;
const dryRun = process.argv.includes("--dry-run");

/** Who is topped up, the floor that triggers it, and the top-up, in umec. */
const TARGETS = [
  { role: "keeper", keyFile: config.gcp.secrets.keeperMnemonic.keyFile, floor: 5_000_000n, amount: 5_000_000n },
  { role: "operator", keyFile: config.gcp.secrets.operatorMnemonic.keyFile, floor: 5_000_000n, amount: 5_000_000n },
];

async function balance(address) {
  const { status, body } = await rest(network, `/cosmos/bank/v1beta1/balances/${address}`);
  if (status !== 200) throw new Error(`the balance of ${address} could not be read (${status})`);
  return BigInt(body.balances?.find((coin) => coin.denom === network.denom)?.amount ?? "0");
}

const mec = (umec) => `${(Number(umec) / 1e8).toFixed(4)} MEC`;

async function main() {
  const record = new Record(join(HOSTING, "funding.testnet.json"), { network: network.name, chain_id: network.chainId });
  const payer = await signerFromFile(network, network.mnemonicFile);
  log(`fund: payer ${payer.address} holds ${mec(await balance(payer.address))}`);
  const run = await new Run(network, record).init();
  for (const target of TARGETS) {
    const [{ address }] = await (await walletFromFile(join(KEYS_DIR, target.keyFile), network.prefix)).getAccounts();
    const held = await balance(address);
    const previous = Object.keys(record.data.txs).filter((label) => label.startsWith(`${target.role}-`)).length;
    const pending = Object.keys(record.data.pending).find((label) => label.startsWith(`${target.role}-`));
    if (held >= target.floor && pending === undefined) {
      log(`fund: ${target.role} ${address} holds ${mec(held)}, at or above ${mec(target.floor)}; nothing sent`);
      continue;
    }
    const label = pending ?? `${target.role}-${previous + 1}`;
    if (dryRun) {
      log(`fund: would send ${mec(target.amount)} to ${target.role} ${address} (holds ${mec(held)})`);
      continue;
    }
    const message = {
      typeUrl: "/cosmos.bank.v1beta1.MsgSend",
      value: { fromAddress: payer.address, toAddress: address, amount: [{ denom: network.denom, amount: target.amount.toString() }] },
    };
    await run.send(label, payer, [message], () => ({ to: address, amount_umec: target.amount.toString() }));
    log(`fund: ${target.role} ${address} now holds ${mec(await balance(address))}`);
  }
}

await main().catch((error) => {
  log(`fund: ${error.message}`);
  process.exitCode = 1;
});
