/**
 * ME Network constants. Every endpoint, chain id and denom here was checked
 * against the live nodes (`node_info`, `/status`, `denoms_metadata`).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MEC,
  ME_MAINNET,
  ME_NETWORKS,
  ME_TESTNET,
  USDT,
  assetFor,
  formatBaseUnits,
  isMeChainId,
  networkFor,
  networkForX402,
  parseDisplayAmount,
} from "../dist/index.js";

test("the two networks carry their chain ids and x402 network ids", () => {
  assert.equal(ME_TESTNET.chainId, "mechain_400-1");
  assert.equal(ME_MAINNET.chainId, "me-chain");
  assert.equal(ME_TESTNET.x402Network, "cosmos:mechain_400-1");
  assert.equal(ME_MAINNET.x402Network, "cosmos:me-chain");
  assert.equal(ME_NETWORKS["me-chain"], ME_MAINNET);
  assert.equal(ME_NETWORKS["mechain_400-1"], ME_TESTNET);
});

test("both networks use the me prefix, coin type 118 and MEC fees at the node minimums", () => {
  for (const network of [ME_TESTNET, ME_MAINNET]) {
    assert.equal(network.bech32Prefix, "me");
    assert.equal(network.coinType, 118);
    assert.equal(network.feeDenom, "umec");
    assert.equal(network.minGasPrice, "0.02");
    assert.equal(network.minFee, 10_000n);
    for (const url of [network.rpcUrl, network.restUrl, network.explorerUrl]) {
      assert.doesNotThrow(() => new URL(url), url);
    }
  }
  assert.ok(ME_TESTNET.rpcUrl.startsWith("https://"), "testnet endpoints are HTTPS");
});

test("MEC is umec at 8 decimals and USDT is uusdt at 6, on mainnet only", () => {
  assert.deepEqual(MEC, { symbol: "MEC", denom: "umec", decimals: 8 });
  assert.deepEqual(USDT, { symbol: "USDT", denom: "uusdt", decimals: 6 });
  assert.equal(assetFor(ME_TESTNET, "umec"), MEC);
  assert.equal(assetFor(ME_TESTNET, "uusdt"), undefined, "testnet has no stablecoin");
  assert.equal(assetFor(ME_MAINNET, "uusdt"), USDT);
});

test("chain ids and x402 network ids resolve to a network or to nothing", () => {
  assert.equal(isMeChainId("me-chain"), true);
  assert.equal(isMeChainId("cosmoshub-4"), false);
  assert.equal(networkFor("mechain_400-1"), ME_TESTNET);
  assert.equal(networkFor("unknown"), undefined);
  assert.equal(networkForX402("cosmos:me-chain"), ME_MAINNET);
  assert.equal(networkForX402("cosmos:unknown"), undefined);
  assert.equal(networkForX402("me-chain"), undefined);
});

test("base units format and parse without floating point", () => {
  assert.equal(formatBaseUnits(100_000_000n, 8), "1");
  assert.equal(formatBaseUnits(5_000_000n, 8), "0.05");
  assert.equal(formatBaseUnits(10_000n, 8), "0.0001");
  assert.equal(formatBaseUnits(-1_500_000n, 6), "-1.5");
  assert.equal(parseDisplayAmount("0.05", 8), 5_000_000n);
  assert.equal(parseDisplayAmount("1", 6), 1_000_000n);
  assert.equal(parseDisplayAmount("0.000000001", 8), undefined, "more digits than the asset has");
  assert.equal(parseDisplayAmount("-1", 8), undefined);
  assert.equal(parseDisplayAmount("1e3", 8), undefined);
});
