/** What the button says, and what its React component is on a server. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { amountOf, dateOf, lengthOf, offerWords, owedWords, standingWords } from "../dist/button/words.js";
import { PayWithTab } from "../dist/react/index.js";

const MEC = { symbol: "MEC", decimals: 8 };
const USDT = { symbol: "USDT", decimals: 6 };

test("amounts are exact, however small or large", () => {
  for (const [base, asset, text] of [
    ["0", MEC, "0 MEC"],
    ["1", MEC, "0.00000001 MEC"],
    ["50000000", MEC, "0.5 MEC"],
    ["100000000", MEC, "1 MEC"],
    ["123450000000", MEC, "1234.5 MEC"],
    ["340282366920938463463374607431768211455", USDT, "340282366920938463463374607431768.211455 USDT"],
  ]) assert.equal(amountOf(base, asset), text);
});

test("lengths and offers read as a person says them", () => {
  assert.deepEqual([60, 90, 3_600, 7_200, 86_400, 30 * 86_400, 90_000].map(lengthOf), ["1 minute", "90 seconds", "1 hour", "2 hours", "1 day", "30 days", "25 hours"]);
  const plan = { plan: "pro", asset: MEC, unitPrice: "5000000", payments: 12 };
  assert.equal(offerWords({ plan: null, asset: MEC, cap: "50000000", lasts: 30 * 86_400 }), "Pay for what you use: 0.5 MEC at most, for 30 days");
  assert.equal(offerWords({ ...plan, every: "month" }), "0.05 MEC every month, 12 payments at most");
  assert.equal(offerWords({ ...plan, every: 86_400 }), "0.05 MEC every day, 12 payments at most");
  assert.equal(offerWords({ ...plan, every: 300, payments: 1 }), "0.05 MEC every 5 minutes, one payment");
  // An answer with less in it than expected says nothing rather than something wrong.
  assert.equal(offerWords({ plan: null, asset: MEC }), "");
});

test("a connection says what was used, or until when it is paid", () => {
  const until = Math.floor(Date.now() / 1000) + 90 * 86_400;
  const usage = { state: "active", reason: null, plan: null, key: null, did: null, cap: "50000000", spent: "1000000", until, paidThrough: null, asset: MEC };
  const offer = { plan: null, asset: MEC, cap: "50000000", lasts: 90 * 86_400 };
  assert.equal(standingWords(usage, offer), `0.01 MEC used of 0.5 MEC, until ${dateOf(until)}`);
  assert.equal(standingWords({ ...usage, until: null }, offer), "0.01 MEC used of 0.5 MEC");
  const pro = { plan: "pro", asset: MEC, unitPrice: "5000000", every: "month", payments: 12 };
  assert.equal(standingWords({ ...usage, plan: "pro" }, pro), "0.05 MEC every month. Your first payment is on its way");
  assert.equal(standingWords({ ...usage, plan: "pro", paidThrough: until }, pro), `0.05 MEC every month. Paid until ${dateOf(until)}`);
  assert.equal(standingWords({ ...usage, plan: "pro", paidThrough: until }, { plan: "pro", asset: MEC }), `Paid until ${dateOf(until)}`);
  assert.equal(standingWords({ ...usage, plan: "pro", paidThrough: until - 91 * 86_400 }, pro), `0.05 MEC every month. Was paid until ${dateOf(until - 91 * 86_400)}`);
  // Within a day or so the hour counts.
  const now = Date.UTC(2027, 0, 5, 12);
  assert.match(dateOf(now / 1000 + 3_600, now), /\d:\d\d/);
  assert.doesNotMatch(dateOf(now / 1000 + 10 * 86_400, now), /\d:\d\d/);
});

test("what is owed says how much and by when, and stands out once it is late", () => {
  const settleBy = Math.floor(Date.now() / 1000) + 2 * 86_400;
  const words = (owed) => owedWords({ owed, asset: MEC });
  assert.equal(words({ amount: "2200000", settleBy, overdue: false }), `0.022 MEC on your tab here, to settle by ${dateOf(settleBy)}.`);
  assert.equal(words({ amount: "2200000", settleBy, overdue: true }), `0.022 MEC on your tab here, due since ${dateOf(settleBy)}.`);
  assert.equal(words({ amount: "2200000", settleBy: null, overdue: false }), "0.022 MEC on your tab here.");
  assert.equal(words(null), "");
  assert.equal(words(undefined), "");
});

test("on a server the React component is an empty tag with its attributes", () => {
  assert.equal(renderToStaticMarkup(createElement(PayWithTab, {})), '<pay-with-tab theme="auto"></pay-with-tab>');
  assert.equal(
    renderToStaticMarkup(createElement(PayWithTab, { endpoint: "/billing", plan: "pro", theme: "dark", label: "Go Pro", className: "buy", style: { marginTop: 8 }, onChange: () => undefined })),
    '<pay-with-tab endpoint="/billing" plan="pro" theme="dark" label="Go Pro" class="buy" style="margin-top:8px"></pay-with-tab>',
  );
});
