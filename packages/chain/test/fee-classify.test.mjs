import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";

import {
  classifyTxFailure,
  contractMessageOf,
  DEFAULT_GAS_ADJUSTMENT_PERCENT,
  feeFor,
  parseGasPrice,
  publishedGasPrice,
} from "../dist/index.js";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/tx-failures.json", import.meta.url), "utf8")).samples;

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

test("parses the node config's gas price exactly", () => {
  const price = value(parseGasPrice("0.020000000000000000umec"));
  assert.equal(price.denom, "umec");
  assert.equal(price.source, "live");
  assert.equal(price.numerator * 100n, price.denominator * 2n);
  assert.deepEqual(value(parseGasPrice("3umec")), { numerator: 3n, denominator: 1n, denom: "umec", source: "live" });
  assert.equal(value(parseGasPrice("0.1", "umec", "published")).source, "published");
  for (const bad of ["", "abc", "-1umec", "0.02", "0umec", "1.umec"]) assert.equal(parseGasPrice(bad).ok, false, bad);
});

test("the published price of both networks is readable", () => {
  for (const network of [ME_TESTNET, ME_MAINNET]) {
    const price = publishedGasPrice(network);
    assert.equal(price.denom, "umec");
    assert.equal(price.source, "published");
  }
  assert.throws(() => publishedGasPrice({ ...ME_TESTNET, minGasPrice: "nope" }));
});

const price = value(parseGasPrice("0.020000000000000000umec"));

test("simulated gas must be a whole number", () => {
  for (const gasUsed of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = feeFor({ gasUsed, price, floor: 10_000n });
    assert.equal(result.ok, false, String(gasUsed));
    assert.match(result.error.message, /whole number/);
  }
  assert.ok(feeFor({ gasUsed: 1, price, floor: 10_000n }).ok);
});

test("a fee never goes under the 10,000 umec floor", () => {
  const fee = value(feeFor({ gasUsed: 165_270, price, floor: 10_000n }));
  assert.equal(fee.gasLimit, 214_851n, "ceil(165270 * 1.3)");
  assert.equal(fee.amount, 10_000n, "4,298 by price, raised to the floor");
  assert.deepEqual(fee.std, { amount: [{ denom: "umec", amount: "10000" }], gas: "214851" });
  assert.equal(DEFAULT_GAS_ADJUSTMENT_PERCENT, 130);
});

test("above the floor the fee is the price, rounded up", () => {
  // The probe's 50-output multi_send: 1,654,469 simulated gas, 43,017 umec paid.
  const fee = value(feeFor({ gasUsed: 1_654_469n, price, floor: 10_000n }));
  assert.equal(fee.gasLimit, 2_150_810n);
  assert.equal(fee.amount, 43_017n);
  const odd = value(feeFor({ gasUsed: 1, price: { numerator: 1n, denominator: 3n, denom: "umec", source: "live" }, floor: 0n, gasAdjustmentPercent: 100 }));
  assert.equal(odd.amount, 1n, "ceil(1/3)");
});

test("a granter is carried on the fee; blank means none", () => {
  const granter = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
  const fee = value(feeFor({ gasUsed: 100_000, price, floor: 10_000n, granter }));
  assert.equal(fee.granter, granter);
  assert.equal(fee.std.granter, granter);
  const none = value(feeFor({ gasUsed: 100_000, price, floor: 10_000n, granter: "  " }));
  assert.equal(none.granter, undefined);
  assert.equal("granter" in none.std, false);
});

test("bad fee inputs are refused", () => {
  assert.equal(feeFor({ gasUsed: -1, price, floor: 10_000n }).ok, false);
  assert.equal(feeFor({ gasUsed: 1, price, floor: -1n }).ok, false);
  assert.equal(feeFor({ gasUsed: 1, price, floor: 1n, gasAdjustmentPercent: 99 }).ok, false);
  assert.equal(feeFor({ gasUsed: 1, price, floor: 1n, gasAdjustmentPercent: 1_001 }).ok, false);
  assert.equal(feeFor({ gasUsed: 1, price, floor: 1n, gasAdjustmentPercent: 1.5 }).ok, false);
  assert.equal(feeFor({ gasUsed: 2_000_000_000n, price, floor: 1n }).ok, false);
});

for (const sample of fixtures) {
  test(`classifies the real testnet answer: ${sample.name}`, () => {
    const error = classifyTxFailure({ code: sample.code, codespace: sample.codespace, log: sample.log, stage: sample.stage, hash: "AB".repeat(32) });
    assert.equal(error.code, sample.expected);
    assert.equal(error.category, "CHAIN");
    assert.equal(error.details.stage, sample.stage);
    assert.equal(error.details.code, sample.code);
    assert.equal(error.details.txHash, "AB".repeat(32));
    if (sample.contractMessage !== undefined) assert.equal(error.details.contractMessage, sample.contractMessage);
  });
}

test("retryable is set where a fresh attempt can succeed", () => {
  const by = (code) => fixtures.find((sample) => sample.expected === code);
  const retry = (sample) => classifyTxFailure({ ...sample }).retryable;
  assert.equal(retry(by("SEQUENCE_MISMATCH")), true);
  assert.equal(retry(by("OUT_OF_GAS")), true);
  assert.equal(retry(by("FEE_GRANT_EXHAUSTED")), true, "retry paying the fee yourself");
  assert.equal(retry(by("CONTRACT_ERROR")), false);
  assert.equal(retry(by("INSUFFICIENT_FUNDS")), false);
});

test("stock SDK codes and log texts without a codespace are classified too", () => {
  const of = (failure) => classifyTxFailure({ stage: "deliver", ...failure }).code;
  assert.equal(of({ code: 4, codespace: "sdk", log: "unauthorized" }), "SIGNATURE_REJECTED");
  assert.equal(of({ code: 8, codespace: "sdk", log: "invalid pubkey" }), "SIGNATURE_REJECTED");
  assert.equal(of({ code: 9, codespace: "sdk", log: "unknown address" }), "ACCOUNT_NOT_FOUND");
  assert.equal(of({ code: 99, codespace: "other", log: "account sequence mismatch, expected 2, got 1" }), "SEQUENCE_MISMATCH");
  assert.equal(of({ code: 99, codespace: "other", log: "out of gas in location: x" }), "OUT_OF_GAS");
  assert.equal(of({ code: 99, codespace: "other", log: "insufficient fee" }), "INSUFFICIENT_FEE");
  assert.equal(of({ code: 99, codespace: "other", log: "insufficient funds" }), "INSUFFICIENT_FUNDS");
  assert.equal(of({ code: 99, codespace: "other", log: "signature verification failed" }), "SIGNATURE_REJECTED");
  assert.equal(of({ code: 5, codespace: "wasm", log: "something else" }), "CONTRACT_ERROR");
  assert.equal(of({ code: 3, codespace: "feegrant", log: "fee allowance expired" }), "FEE_GRANT_UNAVAILABLE");
  const other = classifyTxFailure({ code: 1, codespace: "bank", log: "x", stage: "check" });
  assert.equal(other.code, "TX_REFUSED");
  assert.match(other.message, /code 1 in bank/);
  const bare = classifyTxFailure({ code: 1, stage: "simulate" });
  assert.equal(bare.code, "TX_REFUSED");
  assert.equal(bare.details.codespace, "none");
  assert.match(bare.message, /failed in simulation/);
});

test("the contract's own message is lifted out of the wasm log", () => {
  assert.equal(contractMessageOf("failed to execute message; message index: 0: Unauthorized: execute wasm contract failed"), "Unauthorized");
  assert.equal(contractMessageOf("no contract here"), undefined);
});
