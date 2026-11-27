// Networks these scripts may touch. Testnet for everything; mainnet only for
// probe.mjs and mainnet.mjs, which read it freely and send only an approved batch.

import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The main checkout of `dir`: `dir` itself, or, when `dir` is a linked git
 * worktree (its `.git` is a file naming `<main>/.git/worktrees/<name>`), the
 * checkout that owns it.
 */
export function mainCheckout(dir) {
  const dotGit = resolve(dir, ".git");
  if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return dir;
  const gitdir = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
  if (!gitdir) return dir;
  // <main>/.git/worktrees/<name> -> <main>
  return dirname(resolve(dir, gitdir, "..", ".."));
}

/**
 * The git-ignored key folder: `TAB_KEYS_DIR` when set, else `keys/` in this
 * checkout, else `keys/` in the main checkout (keys never move into worktrees).
 */
export const KEYS_DIR = process.env.TAB_KEYS_DIR
  ? resolve(process.env.TAB_KEYS_DIR)
  : existsSync(resolve(REPO_DIR, "keys"))
    ? resolve(REPO_DIR, "keys")
    : resolve(mainCheckout(REPO_DIR), "keys");

export const RECORDS_DIR = resolve(REPO_DIR, "deploy/records");

export const NETWORKS = {
  testnet: {
    name: "testnet",
    chainId: "mechain_400-1",
    rpc: "https://beta-hub-26657.explorer-testnet.me",
    rest: "https://beta-hub-1317.explorer-testnet.me",
    explorer: "https://www.explorer-testnet.me",
    prefix: "me",
    denom: "umec",
    // app/ante/fee_deduct.go refuses any Cosmos tx paying less than this.
    feeFloor: 10_000n,
    mnemonicFile: resolve(KEYS_DIR, "testnet-deployer.mnemonic"),
    keysDir: resolve(KEYS_DIR, "testnet"),
    probeRecords: resolve(REPO_DIR, "deploy/records/testnet-probe.json"),
    didCheckRecords: resolve(REPO_DIR, "deploy/records/testnet-did-check.json"),
    faucet: "https://www.mec.me/en-US/faucet",
  },
  // Plain HTTP on a bare IP (as published); scripts here only read it, except
  // probe.mjs and mainnet.mjs with --approved-batch.
  mainnet: {
    name: "mainnet",
    chainId: "me-chain",
    rpc: "http://118.175.0.247:16657",
    rest: "http://118.175.0.247:11317",
    explorer: "https://explorer.mec.me",
    prefix: "me",
    denom: "umec",
    feeFloor: 10_000n,
    mnemonicFile: resolve(KEYS_DIR, "mainnet-deployer.mnemonic"),
    keysDir: resolve(KEYS_DIR, "mainnet"),
    probeRecords: resolve(REPO_DIR, "deploy/records/mainnet-probe.json"),
  },
};

/**
 * The network named by `--network <name>`. Only testnet, unless the script
 * passes `allowMainnet` (probe.mjs, which still sends nothing on mainnet
 * without an approved batch); anything else exits with an error.
 */
export function networkFromArgs(argv = process.argv.slice(2), { allowMainnet = false } = {}) {
  const at = argv.indexOf("--network");
  const name = at >= 0 ? argv[at + 1] : undefined;
  if (name === "testnet" || (name === "mainnet" && allowMainnet)) return NETWORKS[name];
  const why = name === "mainnet" ? "this script never touches mainnet" : `pass --network testnet${allowMainnet ? " or mainnet" : ""}`;
  console.error(`error: refusing network ${JSON.stringify(name ?? null)}: ${why}`);
  process.exit(1);
}

export function txLink(network, hash) {
  return `${network.explorer}/en-US/transactions/${hash}`;
}

export function accountLink(network, address) {
  return `${network.explorer}/en-US/accountDetails/${address}`;
}
