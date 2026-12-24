/**
 * The signed webhook request: its exact text, both key styles, and that a
 * signature works for nothing but the request it was made for.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { keccak256, sha256 } from "@cosmjs/crypto";
import { fromHex, toHex } from "@cosmjs/encoding";

import { MeKey, signAddAgentConsent, signWebhookRequest, verifyWebhookRequest, webhookRequestBytes, WEBHOOK_DOMAIN } from "../dist/index.js";

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};
const PRIVATE = fromHex("11".repeat(32));
const KEYS = { standard: value(MeKey.fromPrivateKey(PRIVATE)), evm: value(MeKey.fromPrivateKey(PRIVATE, { kind: "ethsecp256k1" })) };
const FILTER = { types: ["settlement.recorded", "round.*"], service: "tab.explain", did: null, round: 7 };
const add = (key) => ({
  chainId: "mechain_400-1",
  audience: "https://api.example",
  action: "add",
  address: key.address,
  id: null,
  url: "https://hooks.example/tab",
  filter: FILTER,
  expiresAt: 1_800_000_000,
  nonce: "abcdefghij_-0123",
});
const list = (key) => ({ ...add(key), action: "list", url: null, filter: null });

test("the text is ten lines, the filter in one spelling whatever order its keys came in", () => {
  const request = add(KEYS.standard);
  const text = [WEBHOOK_DOMAIN, "mechain_400-1", "https://api.example", "add", KEYS.standard.address, "-", "https://hooks.example/tab", '{"types":["settlement.recorded","round.*"],"service":"tab.explain","did":null,"round":7}', "1800000000", "abcdefghij_-0123"].join("\n");
  assert.equal(Buffer.from(value(webhookRequestBytes(request))).toString("utf8"), text);
  const shuffled = { ...request, filter: { round: 7, did: null, service: "tab.explain", types: FILTER.types } };
  assert.deepEqual(value(webhookRequestBytes(shuffled)), value(webhookRequestBytes(request)));
  assert.match(Buffer.from(value(webhookRequestBytes({ ...list(KEYS.standard), action: "rotate", id: "wh_1" }))).toString("utf8"), /\nrotate\nme1[a-z0-9]+\nwh_1\n-\n-\n/);
});

test("both key styles sign it, each over its own hash, and the style is found from the address", () => {
  assert.notEqual(KEYS.standard.address, KEYS.evm.address);
  for (const [style, key] of Object.entries(KEYS)) {
    const request = add(key);
    const signature = value(signWebhookRequest(request, key));
    const bytes = value(webhookRequestBytes(request));
    assert.equal(toHex(signature), toHex(key.signDigest(style === "evm" ? keccak256(bytes) : sha256(bytes))));
    assert.equal(value(verifyWebhookRequest(request, key.pubkey, signature)), true, style);
  }
  // The same key under its other address signs over the other hash, so one signature is never both.
  const signature = value(signWebhookRequest(add(KEYS.standard), KEYS.standard));
  assert.equal(value(verifyWebhookRequest(add(KEYS.evm), KEYS.evm.pubkey, signature)), false);
});

test("a signature works for no other chain, service, action, address, subscription, url, filter, time or nonce", () => {
  const key = KEYS.standard;
  const request = add(key);
  const signature = value(signWebhookRequest(request, key));
  const other = value(MeKey.fromPrivateKey(fromHex("22".repeat(32))));
  const changed = [
    { chainId: "me-chain" },
    { audience: "https://other.example" },
    { url: "https://hooks.example/other" },
    { filter: { ...FILTER, round: 8 } },
    { filter: { ...FILTER, types: ["round.*", "settlement.recorded"] } },
    { expiresAt: 1_800_000_001 },
    { nonce: "abcdefghij_-0124" },
    { address: other.address },
    { action: "list", url: null, filter: null },
    { action: "remove", url: null, filter: null, id: "wh_1" },
  ];
  for (const change of changed) assert.equal(value(verifyWebhookRequest({ ...request, ...change }, key.pubkey, signature)), false, JSON.stringify(change));
  // Another key's signature, and that key's own public key, for this address.
  const forged = other.signDigest(sha256(value(webhookRequestBytes(request))));
  assert.equal(value(verifyWebhookRequest(request, other.pubkey, forged)), false);
  assert.equal(value(verifyWebhookRequest(request, key.pubkey, forged)), false);
  // What else a key signs here is over another first line.
  const consent = value(signAddAgentConsent({ chainId: "mechain_400-1", book: "https://api.example", ownerDid: "add" }, key));
  assert.equal(value(verifyWebhookRequest(request, key.pubkey, consent)), false);
});

test("a request that does not hold together is refused before it is signed or checked", () => {
  const request = add(KEYS.standard);
  for (const change of [
    { action: "delete" },
    { address: "cosmos1abc" },
    { url: null },
    { filter: null },
    { id: "wh_1" },
    { action: "list" },
    { action: "test", url: null, filter: null },
    { expiresAt: 1.5 },
    { nonce: "short" },
    { nonce: "has a space in the nonce" },
    { url: "https://a.example/\nme-chain" },
    { audience: "" },
  ]) {
    assert.equal(signWebhookRequest({ ...request, ...change }, KEYS.standard).ok, false, JSON.stringify(change));
  }
  assert.equal(signWebhookRequest(request, KEYS.evm).ok, false, "a key signs for its own address only");
  assert.equal(verifyWebhookRequest(request, new Uint8Array(32), new Uint8Array(64)).ok, false);
  assert.equal(verifyWebhookRequest(request, KEYS.standard.pubkey, new Uint8Array(63)).ok, false);
  assert.equal(value(verifyWebhookRequest(request, Uint8Array.from([2, ...new Uint8Array(32).fill(255)]), new Uint8Array(64))), false, "no point of the curve");
});
