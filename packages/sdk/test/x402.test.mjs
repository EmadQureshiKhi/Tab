/**
 * The prepaid fallback's wire format: the offer a credit refusal carries and the
 * proof that pays it, each base64 of a JSON document, validated field by field.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  X402_HEADER,
  fromHeaderValue,
  paymentRequiredHeaders,
  paymentResponseHeaders,
  prepayProofHeaders,
  readPaymentRequired,
  readPrepayProof,
  toHeaderValue,
  validatePaymentRequirements,
} from "../dist/x402/index.js";
import { meAddress, txHash } from "./helpers.mjs";

const TAB_BOOK = meAddress(9, 32);

const offer = (overrides = {}) => ({
  scheme: "exact",
  network: "cosmos:mechain_400-1",
  asset: "umec",
  amount: "10000",
  payTo: TAB_BOOK,
  maxTimeoutSeconds: 300,
  extra: { service_id: "tab.demo.a", ref: "ref-0001-abcd" },
  ...overrides,
});

const required = (accepts = [offer()]) => ({ x402Version: 2, resource: { url: "https://service.example/meter/quote" }, accepts });

test("an offer round-trips through its header", () => {
  const headers = paymentRequiredHeaders(required());
  assert.equal(headers.ok, true);
  assert.deepEqual(Object.keys(headers.value), [X402_HEADER.paymentRequired]);
  const read = readPaymentRequired(headers.value);
  assert.equal(read.ok, true);
  assert.deepEqual(read.value, required());
  assert.deepEqual(readPaymentRequired({}), { ok: true, value: undefined }, "no header is no offer");
});

test("a proof round-trips through its header, and its hash is upper-cased", () => {
  const proof = { x402Version: 2, network: "cosmos:me-chain", txHash: txHash(0xab).toLowerCase(), ref: "ref-0001-abcd" };
  const headers = prepayProofHeaders(proof);
  assert.equal(headers.ok, true);
  const read = readPrepayProof(headers.value);
  assert.equal(read.ok, true);
  assert.equal(read.value.txHash, txHash(0xab));
  assert.equal(read.value.network, "cosmos:me-chain");
});

test("an offer is refused field by field", () => {
  for (const [overrides, code] of [
    [{ scheme: "upto" }, "X402_REQUIREMENTS_INVALID"],
    [{ network: "cosmos:otherchain-1" }, "X402_NETWORK_UNSUPPORTED"],
    [{ network: "mechain_400-1" }, "X402_NETWORK_UNSUPPORTED"],
    [{ asset: "1umec" }, "X402_REQUIREMENTS_INVALID"],
    [{ amount: "0" }, "X402_REQUIREMENTS_INVALID"],
    [{ amount: "1.5" }, "X402_REQUIREMENTS_INVALID"],
    [{ payTo: "me1nope" }, "X402_REQUIREMENTS_INVALID"],
    [{ maxTimeoutSeconds: 0 }, "X402_REQUIREMENTS_INVALID"],
    [{ extra: { service_id: "x", ref: "ref-0001-abcd" } }, "X402_REQUIREMENTS_INVALID"],
    [{ extra: { service_id: "tab.demo.a", ref: "" } }, "X402_REQUIREMENTS_INVALID"],
    [{ extra: { service_id: "tab.demo.a", ref: "ref with space" } }, "X402_REQUIREMENTS_INVALID"],
    [{ extra: { service_id: "tab.demo.a", ref: "r".repeat(65) } }, "X402_REQUIREMENTS_INVALID"],
  ]) {
    const checked = validatePaymentRequirements(offer(overrides));
    assert.equal(checked.ok, false, JSON.stringify(overrides));
    assert.equal(checked.error.code, code, JSON.stringify(overrides));
  }
  assert.equal(validatePaymentRequirements(offer()).ok, true);
});

test("the prepay ref grammar is the book's: [A-Za-z0-9._:-]{1,64}", () => {
  const common = readFileSync(new URL("../../../contracts/packages/tab-types/src/common.rs", import.meta.url), "utf8");
  assert.match(common, /pub const REF_MAX_LEN: usize = 64;/);
  for (const ref of ["r", "x402:abc-1.2_3", "R".repeat(64)]) {
    assert.equal(validatePaymentRequirements(offer({ extra: { service_id: "tab.demo.a", ref } })).ok, true, ref);
  }
});

test("a header that is not base64 of JSON, or the wrong version, is refused rather than thrown", () => {
  assert.equal(fromHeaderValue("not base64!", "X").ok, false);
  assert.equal(fromHeaderValue(btoa("{not json"), "X").ok, false);
  const wrongVersion = toHeaderValue({ ...required(), x402Version: 1 });
  const read = readPaymentRequired({ [X402_HEADER.paymentRequired]: wrongVersion.value });
  assert.equal(read.ok, false);
  assert.equal(read.error.code, "X402_VERSION_UNSUPPORTED");
  assert.equal(readPrepayProof({ [X402_HEADER.paymentSignature]: toHeaderValue({ x402Version: 2, network: "cosmos:me-chain", txHash: "abc", ref: "ref-0001-abcd" }).value }).ok, false);
});

test("non-ASCII text survives the codec", () => {
  const value = toHeaderValue({ note: "MEC paid in Nairobi, 10 élèves" });
  assert.equal(value.ok, true);
  assert.deepEqual(fromHeaderValue(value.value, "X").value, { note: "MEC paid in Nairobi, 10 élèves" });
});

test("the response header carries the accepted proof", () => {
  const headers = paymentResponseHeaders({ success: true, network: "cosmos:me-chain", txHash: txHash(1), ref: "ref-0001-abcd" });
  assert.equal(headers.ok, true);
  assert.deepEqual(fromHeaderValue(headers.value[X402_HEADER.paymentResponse], "X").value.success, true);
});
