/**
 * The round's final payout rules: pay from the cursor, retry skipped lines,
 * pay around a stuck line, close only when every line is paid before pay_by,
 * and the create-time caps (two approvers, quorum two, deadline windows).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { MEC } from "@tabai/shared";

import { checkRoundForm } from "../components/app/screens/rounds";
import { roundActions } from "../src/rounds/rules";

const NOW = 1_800_000_000;
const A = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const B = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";

const round = (patch: Partial<Rounds.RoundInfo>): Rounds.RoundInfo =>
  ({ id: 1, status: "approved", line_count: 3, cursor: 0, processed: 0, approve_by: NOW - 10, pay_by: NOW + 1000, ...patch }) as Rounds.RoundInfo;
const line = (index: number, state: Rounds.LineState): Rounds.Line => ({ index, address: A, did: String(index), amount: "1", note_hash: "", state });

test("an approved round pays from the cursor, retries skipped lines and pays around a stuck one", () => {
  const actions = roundActions(round({ cursor: 1 }), [line(0, { skipped: { reason: "kyc" } }), line(1, "pending"), line(2, "pending")], NOW);
  assert.equal(actions.pay, true);
  assert.deepEqual(actions.retrySkipped, [0]);
  assert.deepEqual(actions.payAround, [2]);
  assert.equal(actions.close.allowed, false);
  assert.match(actions.close.reason ?? "", /every line is paid/);
});

test("closing: every line paid, no quorum by approve_by, or pay_by passed; nothing after it ends", () => {
  const paid = [line(0, "paid"), line(1, "paid"), line(2, "paid")];
  assert.equal(roundActions(round({ processed: 3, cursor: 3 }), paid, NOW).close.allowed, true);
  assert.equal(roundActions(round({ status: "sealed", approve_by: NOW }), [], NOW).close.allowed, true);
  assert.equal(roundActions(round({ status: "sealed", approve_by: NOW + 1 }), [], NOW).close.allowed, false);
  const late = roundActions(round({ pay_by: NOW }), [line(0, { skipped: { reason: "region" } })], NOW);
  assert.equal(late.close.allowed, true);
  assert.deepEqual(late.retrySkipped, []);
  assert.equal(late.pay, false);
  assert.equal(roundActions(round({ status: "closed" }), paid, NOW).close.allowed, false);
  assert.equal(roundActions(round({}), paid, undefined).close.allowed, false);
});

test("create: two to nine approvers, a quorum of two or more, and both deadlines inside their caps", () => {
  const base = { title: "t", purpose: "", region: "ken", minKyc: "1", pool: "1", denom: "umec", approvers: `${A}\n${B}`, quorum: "2", refundTo: A };
  const at = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 16);
  const ok = checkRoundForm({ ...base, approveBy: at(NOW + 86_400), payBy: at(NOW + 2 * 86_400) }, [MEC], NOW);
  assert.ok(ok.msg !== undefined);
  assert.match(checkRoundForm({ ...base, approvers: A, quorum: "1", approveBy: at(NOW + 86_400), payBy: at(NOW + 2 * 86_400) }, [MEC], NOW).errors["approvers"] ?? "", /Two to nine/);
  assert.match(checkRoundForm({ ...base, quorum: "1", approveBy: at(NOW + 86_400), payBy: at(NOW + 2 * 86_400) }, [MEC], NOW).errors["quorum"] ?? "", /At least 2/);
  assert.match(checkRoundForm({ ...base, approveBy: at(NOW + 22 * 86_400), payBy: at(NOW + 23 * 86_400) }, [MEC], NOW).errors["approveBy"] ?? "", /21 days/);
  assert.match(checkRoundForm({ ...base, approveBy: at(NOW + 86_400), payBy: at(NOW + 9 * 86_400) }, [MEC], NOW).errors["payBy"] ?? "", /7 days/);
  assert.match(checkRoundForm({ ...base, approveBy: at(NOW + 86_400), payBy: at(NOW + 86_400) }, [MEC], NOW).errors["payBy"] ?? "", /A minute to 7 days/);
});
