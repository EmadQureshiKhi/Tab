/**
 * The agent key's consent to work for an owner: the exact bytes it signs, a
 * real signature checked, and every way the form refuses one (missing when
 * required, malformed, made for another ME ID or another network).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { Secp256k1, sha256 } from "@cosmjs/crypto";
import { keyAddress, toBase64, toHex } from "@trytabai/explain";
import { MEC } from "@tabai/shared";

import { addAgentConsentBytes, checkAgentForm, parsePastedKey, signatureBytes, verifyAgentConsent } from "../src/screens/agent-input";

const BOOK = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const DID = "2612129581092";

async function agent() {
  const pair = await Secp256k1.makeKeypair(new Uint8Array(32).fill(7));
  const pubkey = Secp256k1.compressPubkey(pair.pubkey);
  const signed = await Secp256k1.createSignature(sha256(addAgentConsentBytes("mechain_400-1", BOOK, DID)), pair.privkey);
  return { pubkey, address: keyAddress(pubkey), signature: new Uint8Array([...signed.r(32), ...signed.s(32)]) };
}

test("the consent bytes are the four lines joined by newlines", () => {
  assert.equal(new TextDecoder().decode(addAgentConsentBytes("mechain_400-1", BOOK, DID)), `tab-on-me/add-agent/v1\nmechain_400-1\n${BOOK}\n${DID}`);
});

test("a real consent verifies, and one for another ME ID, network or key does not", async () => {
  const a = await agent();
  assert.equal(await verifyAgentConsent(a.pubkey, a.signature, "mechain_400-1", BOOK, DID), true);
  assert.equal(await verifyAgentConsent(a.pubkey, a.signature, "mechain_400-1", BOOK, "2612129581093"), false);
  assert.equal(await verifyAgentConsent(a.pubkey, a.signature, "me-chain", BOOK, DID), false);
  const other = Secp256k1.compressPubkey((await Secp256k1.makeKeypair(new Uint8Array(32).fill(9))).pubkey);
  assert.equal(await verifyAgentConsent(other, a.signature, "mechain_400-1", BOOK, DID), false);
  assert.deepEqual(signatureBytes(toBase64(a.signature)), a.signature);
  assert.deepEqual(signatureBytes(toHex(a.signature)), a.signature);
  assert.equal(signatureBytes("abcd"), undefined);
});

test("the CLI's three lines and its JSON are both read, consent included", async () => {
  const a = await agent();
  const lines = parsePastedKey(`address  ${a.address}\npubkey   ${toBase64(a.pubkey)}\nconsent  ${toBase64(a.signature)}`);
  assert.deepEqual(lines, { address: a.address, pubkey: toBase64(a.pubkey), signature: toBase64(a.signature) });
  assert.equal(parsePastedKey(JSON.stringify({ address: a.address, pubkey: toBase64(a.pubkey), consent: toBase64(a.signature) })).signature, toBase64(a.signature));
  const pasted = parsePastedKey(JSON.stringify({ address: a.address, pubkey: toBase64(a.pubkey), signature: toBase64(a.signature) }));
  assert.equal(pasted.signature, toBase64(a.signature));
});

test("the form refuses an add without a valid consent, and sends the consent in add_agent", async () => {
  const a = await agent();
  const form = { address: a.address, pubkey: toBase64(a.pubkey), label: "bot", caps: { umec: "0.5" }, expiry: "2099-01-01T00:00" };
  assert.match(checkAgentForm(form, [MEC], 0, "add", "missing").errors.signature ?? "", /tab agent new/);
  assert.match(checkAgentForm(form, [MEC], 0, "add", "malformed").errors.signature ?? "", /64 bytes/);
  assert.match(checkAgentForm(form, [MEC], 0, "add", "invalid").errors.signature ?? "", /not made by this agent key/);
  const sent = checkAgentForm({ ...form, signature: toHex(a.signature) }, [MEC], 0, "add", "valid");
  assert.equal(sent.msg?.add_agent.signature, toBase64(a.signature));
  assert.equal(checkAgentForm(form, [MEC], 0, "edit", "missing").errors.signature, undefined);
});

test("service rules: a change's window, and what keeps a counterparty", async () => {
  const { changeWindow, counterpartyBlocked } = await import("../src/screens/service-rules");
  assert.equal(changeWindow({ eta: 10, expires_at: 20 }, 9), "timelock");
  assert.equal(changeWindow({ eta: 10, expires_at: 20 }, 10), "open");
  assert.equal(changeWindow({ eta: 10, expires_at: 20 }, 20), "expired");
  const clear = { tab: null, openDisputes: 0, liveAuthorisations: 0, historyRecords: 0 };
  assert.equal(counterpartyBlocked(clear), undefined);
  assert.match(counterpartyBlocked({ ...clear, openDisputes: 1 }) ?? "", /dispute/);
  assert.match(counterpartyBlocked({ ...clear, liveAuthorisations: 2 }) ?? "", /authorisation/);
  assert.match(counterpartyBlocked({ ...clear, historyRecords: 1 }) ?? "", /history/);
  assert.match(
    counterpartyBlocked({ ...clear, tab: { did: "7", service_id: "s", denom: "umec", last_seq: 3, settled_seq: 1, open: "1", prepaid: "0", financed_seq: 0, covered: "0" } }) ?? "",
    /unsettled/,
  );
});
