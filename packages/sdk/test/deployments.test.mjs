/**
 * The addresses the SDK ships, and what they are allowed to stand in for: a
 * fresh install works with no configuration, anything configured wins, and
 * two deployments' contracts are never mixed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CONTRACT_VARIABLES, TAB_DEPLOYMENTS, createChainContext, isMeAddress, resolveContracts, resolveTabMcpSettings, stanzaEnv } from "../dist/index.js";
import { meAddress } from "./helpers.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const record = (network) => JSON.parse(readFileSync(join(HERE, "..", "..", "..", "deploy", "records", `${network}-contracts.json`), "utf8"));
const TESTNET = TAB_DEPLOYMENTS["mechain_400-1"];
const MAINNET = TAB_DEPLOYMENTS["me-chain"];
const OTHER = meAddress(77, 32);

const warnings = [];
const logger = { debug() {}, info() {}, warn: (message) => warnings.push(message), error() {} };
const settle = (env) => {
  warnings.length = 0;
  return resolveTabMcpSettings({ config: false, env, logger });
};

test("the shipped addresses are the deploy records' own, on both networks", () => {
  for (const [network, shipped] of [["testnet", TESTNET], ["mainnet", MAINNET]]) {
    const { contracts } = record(network);
    for (const [kind, address] of Object.entries(shipped)) {
      assert.ok(isMeAddress(address));
      assert.equal(address, contracts[`tab-${kind}`].address, `${network} tab-${kind}`);
    }
    for (const kind of Object.keys(CONTRACT_VARIABLES)) assert.ok(shipped[kind], `${network} ships tab-${kind}`);
  }
  assert.equal(MAINNET.vault, undefined);
  // The generator agrees with the file it wrote.
  execFileSync(process.execPath, [join(HERE, "..", "..", "shared", "scripts", "deployments.mjs"), "--check"], { stdio: "pipe" });
});

test("with nothing configured, the contracts are Tab's own on the network asked for", async () => {
  const testnet = await settle({});
  const { vault: _, ...expected } = TESTNET;
  assert.deepEqual(testnet.contracts, expected);
  assert.match(testnet.sources.book, /^default \(Tab's deployment on /);
  assert.deepEqual(warnings, []);
  assert.deepEqual((await settle({ ME_CHAIN_ID: "me-chain" })).contracts, { ...MAINNET });
  // A blank variable, as `.env.example` ships it, names nothing.
  assert.deepEqual((await settle({ TAB_BOOK_ADDRESS: "", TAB_ROUNDS_ADDRESS: " " })).contracts, expected);
});

test("the environment wins, and naming one of Tab's own addresses keeps the rest", async () => {
  const same = await settle({ TAB_BOOK_ADDRESS: TESTNET.book });
  assert.equal(same.contracts.registry, TESTNET.registry);
  assert.equal(same.sources.book, "env TAB_BOOK_ADDRESS");

  const other = await settle({ TAB_ROUNDS_ADDRESS: OTHER });
  assert.deepEqual(other.contracts, { rounds: OTHER }, "another deployment's contract is never joined by Tab's own book");
  const missing = createChainContext({ settings: other }).contract("book");
  assert.equal(missing.error.code, "CONTRACTS_UNCONFIGURED");
  assert.match(missing.error.message, /set TAB_BOOK_ADDRESS/);
  assert.equal(createChainContext({ settings: other }).contract("rounds").value, OTHER);

  // Testnet's book beside mainnet's others would sign claims nobody can record.
  assert.deepEqual((await settle({ ME_CHAIN_ID: "me-chain", TAB_BOOK_ADDRESS: TESTNET.book })).contracts, { book: TESTNET.book });
});

test("a value that is no address is refused by name and never replaced by a default", async () => {
  const typo = await settle({ TAB_BOOK_ADDRESS: `${TESTNET.book.slice(0, -1)}p` });
  assert.deepEqual(typo.contracts, {});
  assert.deepEqual(warnings, ["TAB_BOOK_ADDRESS is not a bech32 me1 address and was ignored"]);
  assert.equal(createChainContext({ settings: typo }).contract("book").error.code, "CONTRACTS_UNCONFIGURED");
  assert.deepEqual(resolveContracts({}, "another-chain"), { contracts: {}, defaulted: [] });
});

test("connect writes down only the addresses somebody chose", async () => {
  assert.equal("TAB_BOOK_ADDRESS" in stanzaEnv(await settle({}), {}), false);
  const named = stanzaEnv(await settle({ TAB_BOOK_ADDRESS: OTHER, TAB_ROUNDS_ADDRESS: OTHER }), {});
  assert.deepEqual([named.TAB_BOOK_ADDRESS, named.TAB_ROUNDS_ADDRESS, named.TAB_REGISTRY_ADDRESS], [OTHER, OTHER, undefined]);
});
