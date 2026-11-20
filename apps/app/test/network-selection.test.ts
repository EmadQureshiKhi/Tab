/**
 * The visitor's network choice. Pure: the cookie is parsed from a string, so
 * nothing here needs a server or a browser.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DEFAULT_CHAIN_ID,
  NETWORK_COOKIE,
  NETWORK_COOKIE_MAX_AGE_SECONDS,
  chainIdForNetwork,
  cookieFromHeader,
  networkCookieAssignment,
  networkOptionFor,
  parseChainId,
  parseNetworkCookie,
  selectChainId,
} from "../src/dashboard/network";

test("the cookie holds one of two words, and anything else is no choice", () => {
  assert.equal(parseNetworkCookie("testnet"), "testnet");
  assert.equal(parseNetworkCookie("mainnet"), "mainnet");
  assert.equal(parseNetworkCookie(" Mainnet "), "mainnet");
  for (const bad of [undefined, null, "", " ", "me-chain", "mechain_400-1", "main", "mainnet;", "testnet,mainnet"]) {
    assert.equal(parseNetworkCookie(bad), undefined, `for ${String(bad)}`);
  }
});

test("a choice selects its chain, and no choice leaves the deployment's default", () => {
  assert.equal(chainIdForNetwork("testnet"), "mechain_400-1");
  assert.equal(chainIdForNetwork("mainnet"), "me-chain");
  assert.equal(selectChainId("mainnet", "mechain_400-1"), "me-chain");
  assert.equal(selectChainId("testnet", "me-chain"), "mechain_400-1");
  assert.equal(selectChainId(undefined, "me-chain"), "me-chain");
  assert.equal(selectChainId("garbage", "mechain_400-1"), "mechain_400-1");
});

test("a configured chain id is read exactly, and anything else is testnet", () => {
  assert.equal(DEFAULT_CHAIN_ID, "mechain_400-1");
  assert.equal(parseChainId("me-chain"), "me-chain");
  assert.equal(parseChainId(" me-chain "), "me-chain");
  assert.equal(parseChainId("mechain_400-1"), "mechain_400-1");
  assert.equal(parseChainId("cosmoshub-4"), DEFAULT_CHAIN_ID);
  assert.equal(parseChainId(undefined), DEFAULT_CHAIN_ID);
});

test("each option names its network, its assets and what an empty list means", () => {
  const testnet = networkOptionFor("mechain_400-1");
  assert.equal(testnet.network, "testnet");
  assert.equal(testnet.shortName, "Testnet");
  assert.deepEqual(testnet.assetSymbols, ["MEC"]);
  assert.match(testnet.emptyMeans, /not connected to an indexer/);
  const mainnet = networkOptionFor("me-chain");
  assert.equal(mainnet.network, "mainnet");
  assert.deepEqual(mainnet.assetSymbols, ["MEC", "USDT"]);
});

test("the cookie is read out of a Cookie header by exact name", () => {
  assert.equal(cookieFromHeader(`${NETWORK_COOKIE}=mainnet`, NETWORK_COOKIE), "mainnet");
  assert.equal(cookieFromHeader(`theme=dark; ${NETWORK_COOKIE}=testnet; other=1`, NETWORK_COOKIE), "testnet");
  assert.equal(cookieFromHeader(`x-${NETWORK_COOKIE}=mainnet`, NETWORK_COOKIE), undefined);
  assert.equal(cookieFromHeader("theme=dark", NETWORK_COOKIE), undefined);
  assert.equal(cookieFromHeader(null, NETWORK_COOKIE), undefined);
  assert.equal(cookieFromHeader(`${NETWORK_COOKIE}=%6Dainnet`, NETWORK_COOKIE), "mainnet");
  assert.equal(cookieFromHeader(`${NETWORK_COOKIE}=%E0`, NETWORK_COOKIE), "%E0", "a bad escape is kept, then refused by the parser");
});

test("a choice is written for the whole site, for a year, and sent on a link followed in", () => {
  const assignment = networkCookieAssignment("mainnet");
  assert.match(assignment, new RegExp(`^${NETWORK_COOKIE}=mainnet;`));
  assert.match(assignment, /; Path=\/;/);
  assert.match(assignment, new RegExp(`; Max-Age=${NETWORK_COOKIE_MAX_AGE_SECONDS};`));
  assert.equal(NETWORK_COOKIE_MAX_AGE_SECONDS, 31_536_000);
  assert.match(assignment, /; SameSite=Lax$/);
});
