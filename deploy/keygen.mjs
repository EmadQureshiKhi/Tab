// Creates the testnet deployer key, or reuses the one already there.
//
// The mnemonic goes to keys/testnet-deployer.mnemonic (git-ignored, mode 600)
// and is never printed. Only the me1... address is printed. An existing file is
// never overwritten.
//
// Usage: node keygen.mjs

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { NETWORKS } from "./lib/networks.mjs";
import { walletFromFile } from "./lib/chain.mjs";

const network = NETWORKS.testnet;
const file = network.mnemonicFile;

let wallet;
if (existsSync(file)) {
  wallet = await walletFromFile(file, network.prefix);
  console.error(`${file} already exists; reusing it (never overwritten)`);
} else {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  wallet = await DirectSecp256k1HdWallet.generate(24, { prefix: network.prefix });
  // "wx" fails if the file appeared meanwhile, so nothing is ever overwritten.
  writeFileSync(file, `${wallet.mnemonic}\n`, { flag: "wx", mode: 0o600 });
  console.error(`wrote a new mnemonic to ${file} (mode 600)`);
}

const [account] = await wallet.getAccounts();
console.log(account.address);
