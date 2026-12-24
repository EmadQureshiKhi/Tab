/** What a transaction did for each person on the sign sheet. */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { TxStatus } from "@trytabai/me";

import { recipientProgress } from "../src/tx/recipients";

const HASH = "AE774B0BE9B3C702CC84E55842E621F8D113B09E675BB39F6CC7770844A09E2B";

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
