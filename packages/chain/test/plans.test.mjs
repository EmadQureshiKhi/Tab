/** A plan's label and its periods. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_LABEL_BYTES, periodAt, periodStart, planEnd, planLabel, readPlanLabel, sameTerms } from "../dist/index.js";

const at = (text) => Date.parse(text) / 1000;
const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const terms = (over = {}) => ({ id: "pro", denom: "umec", unitPrice: 5_000_000n, every: "month", payments: 12, ...over });

test("a label says the terms, and reads back as the same terms", () => {
  assert.equal(planLabel(terms()), "Plan pro: 12 x 0.05 MEC / month");
  assert.equal(planLabel(terms({ denom: "uusdt", unitPrice: 5_000_000n, every: "year", payments: 1 })), "Plan pro: 1 x 5 USDT / year");
  assert.equal(planLabel(terms({ every: 300, payments: 120 })), "Plan pro: 120 x 0.05 MEC / 300s");
  for (const every of ["day", "week", "month", "year", 60, 366 * 86_400]) {
    for (const unitPrice of [1n, 12_345_678n, 99_999_999_999n]) {
      const plan = terms({ id: "a".repeat(20), every, unitPrice, payments: 120 });
      const label = planLabel(plan);
      assert.ok(label.length <= MAX_LABEL_BYTES, label);
      assert.ok(sameTerms(readPlanLabel(label), plan), label);
    }
  }
  assert.equal(planLabel(terms({ denom: "uatom" })), undefined);
  assert.equal(planLabel(terms({ id: "a".repeat(20), unitPrice: 10n ** 38n })), undefined);
});

test("anything else in a label is no plan", () => {
  for (const label of [
    "",
    "App account",
    "Plan pro",
    "plan pro: 12 x 0.05 MEC / month",
    "Plan pro: 0 x 0.05 MEC / month",
    "Plan pro: 121 x 0.05 MEC / month",
    "Plan pro: 12 x 0 MEC / month",
    "Plan pro: 12 x 0.050000001 USDT / month",
    "Plan pro: 12 x 0.05 MEC / 59s",
    "Plan pro: 12 x 0.05 MEC / month ",
    "Plan pro: 12 x 0.05 ATOM / month",
    "Plan pro: 12 x 1.2.3 MEC / month",
  ])
    assert.equal(readPlanLabel(label), undefined, label);
  assert.equal(sameTerms(undefined, undefined), false);
});

test("a month keeps its day, and takes the last day of a shorter month", () => {
  const start = at("2027-01-31T22:15:07Z");
  assert.deepEqual([1, 2, 3, 4, 13, 14].map((n) => iso(periodStart(start, "month", n))), [
    "2027-01-31T22:15:07Z",
    "2027-02-28T22:15:07Z",
    "2027-03-31T22:15:07Z",
    "2027-04-30T22:15:07Z",
    "2028-01-31T22:15:07Z",
    "2028-02-29T22:15:07Z",
  ]);
  assert.equal(iso(periodStart(at("2028-02-29T00:00:00Z"), "year", 2)), "2029-02-28T00:00:00Z");
  assert.equal(iso(periodStart(at("2028-02-29T00:00:00Z"), "year", 5)), "2032-02-29T00:00:00Z");
  assert.equal(iso(periodStart(at("2026-12-05T01:00:00Z"), "month", 2)), "2027-01-05T01:00:00Z");
  assert.equal(periodStart(1000, 300, 3), 1600);
  assert.equal(periodStart(1000, "day", 2), 87_400);
  assert.equal(periodStart(1000, "week", 2), 1000 + 7 * 86_400);
});

test("periods follow one another without a gap, and end with the last payment", () => {
  for (const every of ["day", "week", "month", "year", 60]) {
    const plan = { every, payments: 24 };
    const start = at("2027-08-31T23:59:59Z");
    for (let n = 1; n <= plan.payments; n += 1) {
      const from = periodStart(start, every, n);
      const next = periodStart(start, every, n + 1);
      assert.ok(next > from, `${every} ${n}`);
      assert.equal(periodAt(start, plan, from), n);
      assert.equal(periodAt(start, plan, next - 1), n);
    }
    assert.equal(periodAt(start, plan, start - 1), 0);
    assert.equal(periodAt(start, plan, planEnd(start, plan)), 25);
    assert.equal(periodAt(start, plan, planEnd(start, plan) + 10 ** 9), 25);
  }
});
