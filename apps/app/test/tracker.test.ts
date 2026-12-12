/**
 * The transaction tracker: pending, included, final, failed and not found,
 * driven by a scripted REST and a fake clock, and the recipient lines that
 * follow it (a payee a round skipped is named as skipped).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { failureReason, recipientProgress, statusFromTxAnswer, trackTx, type TxStatus } from "../src/tx/tracker";

const HASH = "AE774B0BE9B3C702CC84E55842E621F8D113B09E675BB39F6CC7770844A09E2B";

function world(script: { appearsAfter: number; code?: number; log?: string; tipAfter?: number[] }) {
  let clock = 0;
  let searches = 0;
  const tips = [...(script.tipAfter ?? [101])];
  const get = async (path: string) => {
    if (path.startsWith("/cosmos/tx/v1beta1/txs?")) {
      searches += 1;
      assert.match(path, new RegExp(`tx.hash%3D'${HASH}'`));
      return { status: 200, body: { total: searches > script.appearsAfter ? "1" : "0", tx_responses: [] } };
    }
    if (path === `/cosmos/tx/v1beta1/txs/${HASH}`) {
      return {
        status: 200,
        body: {
          tx_response: {
            height: "100",
            code: script.code ?? 0,
            raw_log: script.log ?? "",
            gas_used: "165327",
            timestamp: "2026-12-13T03:06:27Z",
            events: [{ type: "wasm-tab_line_skipped", attributes: [{ key: "address", value: "me1b" }, { key: "reason", value: "region" }] }],
          },
          tx: { auth_info: { fee: { granter: "me1granter" } } },
        },
      };
    }
    if (path === "/cosmos/base/tendermint/v1beta1/blocks/latest") return { status: 200, body: { sdk_block: { header: { height: String(tips.shift() ?? 101) } } } };
    throw new Error(`unexpected ${path}`);
  };
  return { get, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
}

test("pending until seen, then included, then final once a later block lands", async () => {
  const updates: TxStatus[] = [];
  const w = world({ appearsAfter: 2, tipAfter: [100, 100, 102] });
  const last = await trackTx(HASH.toLowerCase(), { ...w, onUpdate: (s) => updates.push(s), intervalMs: 1000 });
  assert.equal(last.phase, "final");
  assert.equal(last.height, 100);
  assert.equal(last.feeGranter, "me1granter");
  const phases = updates.map((s) => s.phase);
  assert.equal(phases[0], "pending");
  assert.ok(phases.includes("included"));
  assert.equal(phases.at(-1), "final");
  assert.ok(phases.indexOf("included") < phases.indexOf("final"));
});

test("a transaction in a block with a non-zero code is failed, with the contract's reason", async () => {
  const w = world({ appearsAfter: 0, code: 5, log: "failed to execute message; message index: 0: owner is frozen: execute wasm contract failed" });
  const last = await trackTx(HASH, { ...w, onUpdate: () => undefined });
  assert.equal(last.phase, "failed");
  assert.equal(last.reason, "owner is frozen");
});

test("never seen within the timeout is not_found, with the hash kept and nothing sent again", async () => {
  const w = world({ appearsAfter: 1_000 });
  const last = await trackTx(HASH, { ...w, onUpdate: () => undefined, timeoutMs: 10_000, intervalMs: 2_500 });
  assert.equal(last.phase, "not_found");
  assert.equal(last.hash, HASH);
});

test("a lookup that throws is retried, not reported as a failure", async () => {
  const w = world({ appearsAfter: 0 });
  let first = true;
  const get = async (path: string) => {
    if (first) {
      first = false;
      throw new Error("network down");
    }
    return w.get(path);
  };
  const last = await trackTx(HASH, { ...w, get, onUpdate: () => undefined });
  assert.equal(last.phase, "final");
});

test("something that is not a hash fails at once", async () => {
  const last = await trackTx("nope", { get: async () => ({ status: 200, body: {} }), onUpdate: () => undefined });
  assert.equal(last.phase, "failed");
});

test("a REST answer is read into a status, and anything else is not yet there", () => {
  assert.equal(statusFromTxAnswer(HASH, 404, { code: 5 }, 1), undefined);
  assert.equal(statusFromTxAnswer(HASH, 200, {}, 1), undefined);
  assert.equal(statusFromTxAnswer(HASH, 200, { tx_response: { height: "3", code: 0 } }, 1)?.phase, "included");
});

test("failure reasons are plain", () => {
  assert.equal(failureReason("failed to execute message; message index: 0: funds in umec: expected 5, got 4: execute wasm contract failed"), "funds in umec: expected 5, got 4");
  assert.equal(failureReason("insufficient funds: 3umec is smaller than 10000umec"), "the account does not hold enough to cover this");
  assert.equal(failureReason("out of gas in location: wasm"), "it ran out of gas");
  assert.equal(failureReason(""), "the network gave no reason");
});

test("recipient lines follow the transaction, and a skipped payee says why", () => {
  assert.deepEqual(recipientProgress(["me1a"], undefined).map((p) => p.state), ["waiting"]);
  const included: TxStatus = {
    hash: HASH,
    phase: "final",
    checks: 1,
    events: [{ type: "wasm-tab_line_skipped", attributes: [{ key: "address", value: "me1b" }, { key: "reason", value: "region" }] }],
  };
  const lines = recipientProgress(["me1a", "me1b"], included);
  assert.deepEqual(lines.map((p) => p.state), ["untouched", "skipped"]);
  assert.equal(lines[1]?.note, "skipped: outside the round's region");
  assert.deepEqual(recipientProgress(["me1a", "me1b"], { hash: HASH, phase: "failed", checks: 1 }).map((p) => p.state), ["failed", "failed"]);
  const payout: TxStatus = {
    hash: HASH,
    phase: "final",
    checks: 1,
    events: [
      { type: "wasm-tab_round_paid", attributes: [{ key: "round_id", value: "1" }] },
      { type: "wasm-tab_line_paid", attributes: [{ key: "address", value: "me1a" }, { key: "index", value: "0" }] },
      { type: "wasm-tab_line_skipped", attributes: [{ key: "address", value: "me1b" }, { key: "reason", value: "kyc" }] },
    ],
  };
  assert.deepEqual(recipientProgress(["me1a", "me1b", "me1c"], payout).map((p) => [p.state, p.note]), [
    ["paid", undefined],
    ["skipped", "skipped: KYC level too low"],
    ["untouched", "not reached in this call"],
  ]);
});
