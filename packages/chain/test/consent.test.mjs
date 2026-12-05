/**
 * The agent's add-agent consent: the four lines, the signature, its binding
 * to one chain, book and person, and the contract's golden vectors in
 * `contracts/packages/tab-types/golden/claims.json`.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { fromBase64, fromHex, toHex } from "@cosmjs/encoding";
import { sha256 } from "@cosmjs/crypto";

import { ADD_AGENT_DOMAIN, MeKey, addAgentConsentBytes, addAgentConsentDigest, signAddAgentConsent, verifyAddAgentConsent } from "../dist/index.js";

const golden = JSON.parse(readFileSync(new URL("../../../contracts/packages/tab-types/golden/claims.json", import.meta.url), "utf8"));
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};
const agentKey = () => value(MeKey.fromPrivateKey(fromHex(golden.keys.agent.private_key_hex)));
const CONSENT = { chainId: "mechain_400-1", book: "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z", ownerDid: "2612129581092" };

test("the consent is four lines joined by a newline, and its digest is their SHA-256", () => {
  const bytes = value(addAgentConsentBytes(CONSENT));
  assert.equal(Buffer.from(bytes).toString("utf8"), `${ADD_AGENT_DOMAIN}\nmechain_400-1\n${CONSENT.book}\n2612129581092`);
  assert.equal(toHex(value(addAgentConsentDigest(CONSENT))), toHex(sha256(bytes)));
  assert.equal(addAgentConsentBytes({ ...CONSENT, ownerDid: "" }).ok, false);
  assert.equal(addAgentConsentBytes({ ...CONSENT, book: "a\nb" }).ok, false);
});

test("the agent's signature verifies for exactly this chain, book and person, and is deterministic", () => {
  const key = agentKey();
  const signature = value(signAddAgentConsent(CONSENT, key));
  assert.equal(signature.length, 64);
  assert.deepEqual(value(signAddAgentConsent(CONSENT, key)), signature, "RFC 6979");
  assert.equal(value(verifyAddAgentConsent(CONSENT, key.pubkey, signature)), true);
  for (const other of [{ ...CONSENT, ownerDid: "2612129581093" }, { ...CONSENT, chainId: "me-chain" }, { ...CONSENT, book: golden.keys.agent.address }]) {
    assert.equal(value(verifyAddAgentConsent(other, key.pubkey, signature)), false);
  }
  assert.equal(verifyAddAgentConsent(CONSENT, key.pubkey, signature.slice(1)).ok, false);
});

test("an EVM-style key cannot consent as an agent", () => {
  const evm = value(MeKey.fromPrivateKey(fromHex(golden.keys.agent.private_key_hex), { kind: "ethsecp256k1" }));
  assert.equal(signAddAgentConsent(CONSENT, evm).ok, false);
});

test("the contract's add_agent golden vectors match", () => {
  const vectors = golden.add_agent;
  assert.ok(vectors !== undefined, "golden/claims.json carries add_agent vectors");
  const list = Array.isArray(vectors) ? vectors : (vectors.vectors ?? Object.values(vectors));
  assert.ok(list.length > 0);
  for (const vector of list) {
    const consent = { chainId: vector.chain_id, book: vector.book ?? vector.tab_book, ownerDid: vector.owner_did ?? vector.did };
    let checked = 0;
    if (typeof vector.bytes === "string" || typeof vector.bytes_utf8 === "string") {
      assert.equal(Buffer.from(value(addAgentConsentBytes(consent))).toString("utf8"), vector.bytes ?? vector.bytes_utf8);
      checked += 1;
    }
    if (typeof vector.bytes_hex === "string") {
      assert.equal(toHex(value(addAgentConsentBytes(consent))), vector.bytes_hex);
      checked += 1;
    }
    for (const field of ["digest_hex", "digest", "sha256_hex"]) {
      if (typeof vector[field] === "string") {
        assert.equal(toHex(value(addAgentConsentDigest(consent))), vector[field]);
        checked += 1;
      }
    }
    const keyName = vector.key ?? vector.signer ?? "agent";
    const key = golden.keys[keyName] === undefined ? undefined : value(MeKey.fromPrivateKey(fromHex(golden.keys[keyName].private_key_hex)));
    const expected = typeof vector.signature_hex === "string" ? fromHex(vector.signature_hex) : typeof vector.signature === "string" ? fromBase64(vector.signature) : undefined;
    if (key !== undefined && expected !== undefined) {
      assert.equal(toHex(value(signAddAgentConsent(consent, key))), toHex(expected));
      checked += 1;
    }
    assert.ok(checked > 0, `an add_agent vector in a shape this test does not read: ${JSON.stringify(Object.keys(vector))}`);
  }
});
