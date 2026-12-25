/** What the scripts would send, for a chain in each state. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { commandLine, mec, sellPlan, takeBackPlan, timeOf, umecOf } from "./plan.mjs";
import { prices } from "./sells.mjs";

const NOW = 1_800_000_000;
const seller = { me: "me1seller", operator: "me1operator", serviceId: "acme.posters", prices: { poster: "0.002" }, bond: 1_500_000n, longestWindow: 300 };
const messages = (steps) => steps.map(({ contract, msg, to, umec }) => (to === undefined ? [contract, Object.keys(msg)[0], umec ?? 0n] : ["send", to, umec]));

test("every price is an amount of MEC", () => {
  for (const price of Object.values(prices)) assert.ok(umecOf(price) > 0n);
});

test("amounts are exact in both directions, and what is no amount is refused", () => {
  assert.equal(umecOf("0.001"), 100_000n);
  assert.equal(umecOf("0.00000001"), 1n);
  assert.equal(mec("100000"), "0.001 MEC");
  for (const wrong of ["", "0", "-1", "1,5", "0.000000001", undefined]) assert.throws(() => umecOf(wrong), /is not an amount of MEC/, String(wrong));
});

test("a new service is registered, its operator funded, its Bond posted", () => {
  const steps = sellPlan({ service: null, position: undefined, operatorHolds: 0n }, seller);
  assert.deepEqual(messages(steps), [["registry", "register_service", 0n], ["send", "me1operator", 2_000_000n], ["bond", "deposit", 1_500_000n]]);
  assert.deepEqual(steps[0].msg.register_service, {
    service_id: "acme.posters",
    operator: "me1operator",
    collections: [{ denom: "umec", address: "me1seller" }],
    prices: [{ tool: "poster", denom: "umec", unit_price: "200000" }],
    settlement_window_secs: 300,
    dispute_window_secs: 300,
  });
  const roomy = sellPlan({ service: null, position: undefined, operatorHolds: 0n }, { ...seller, longestWindow: 259_200 });
  assert.equal(roomy[0].msg.register_service.settlement_window_secs, 172_800);
});

test("a second run sends nothing, and a run after a half-done one sends the rest", () => {
  const service = { service_id: "acme.posters" };
  assert.deepEqual(sellPlan({ service, position: { free: "1500000", pending: "0" }, operatorHolds: 500_000n }, seller), []);
  assert.deepEqual(messages(sellPlan({ service, position: { free: "1000000", pending: "0" }, operatorHolds: 490_000n }, seller)), [["send", "me1operator", 1_510_000n], ["bond", "deposit", 500_000n]]);
  // A Bond on its way out is still there until it is collected: nothing is posted on top of it.
  assert.deepEqual(sellPlan({ service, position: { free: "0", pending: "1500000" }, operatorHolds: 500_000n }, seller), []);
});

test("the Bond is asked for once, waited for, and then collected", () => {
  assert.deepEqual(takeBackPlan(undefined, "acme.posters", NOW), { steps: [] });
  assert.deepEqual(takeBackPlan({ free: "1500000", pending: "0", notice_ends: null }, "acme.posters", NOW).steps[0].msg, { request_withdraw: { service_id: "acme.posters", denom: "umec", amount: "1500000" } });
  // Asking again would start the notice again, so a second run only says when.
  assert.deepEqual(takeBackPlan({ free: "10", pending: "1500000", notice_ends: NOW + 840 }, "acme.posters", NOW), { steps: [], waitUntil: NOW + 840 });
  assert.deepEqual(takeBackPlan({ free: "0", pending: "1500000", notice_ends: NOW }, "acme.posters", NOW).steps[0].msg, { withdraw: { service_id: "acme.posters", denom: "umec" } });
});

test("a time is printed in UTC, to the second, so what it says can be collected can be", () => {
  assert.equal(timeOf(59), "1970-01-01 00:00:59 UTC");
});

test("a script to run next is printed as a line that can be pasted", () => {
  assert.equal(commandLine("me.mnemonic", "register"), "KEY_FILE=me.mnemonic npm run register");
  assert.equal(commandLine("../keys/me.mnemonic", "register", "--take-back", "--send"), "KEY_FILE=../keys/me.mnemonic npm run register -- --take-back --send");
  assert.equal(commandLine("my keys/it's me", "register"), "KEY_FILE='my keys/it'\\''s me' npm run register");
});
