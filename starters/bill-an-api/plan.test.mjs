/** What the scripts would send, for a chain in each state. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { agentSpent, buyPlan, commandLine, mec, sellPlan, takeBackPlan, timeOf, umecOf } from "./plan.mjs";
import { prices, tools } from "./tools.mjs";

const NOW = 1_800_000_000;
const seller = { me: "me1seller", operator: "me1operator", serviceId: "acme.weather", prices: { forecast: "0.001" }, bond: 1_500_000n, longestWindow: 300 };
const buyer = { serviceId: "acme.weather", agent: { address: "me1agent", pubkey: "cHVia2V5" }, consent: "Y29uc2VudA==", cap: 1_000_000n, expiry: NOW + 86_400, now: NOW };
const live = { did: "7", revoked: false, expiry: NOW + 100 };
const messages = (steps) => steps.map(({ contract, msg, to, umec }) => (to === undefined ? [contract, Object.keys(msg)[0], umec ?? 0n] : ["send", to, umec]));

test("every tool has a price, and every price is an amount of MEC", () => {
  assert.deepEqual(Object.keys(prices).sort(), Object.keys(tools).sort());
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
  assert.deepEqual(messages(steps), [["registry", "register_service", 0n], ["send", "me1operator", 500_000n], ["bond", "deposit", 1_500_000n]]);
  assert.deepEqual(steps[0].msg.register_service, {
    service_id: "acme.weather",
    operator: "me1operator",
    collections: [{ denom: "umec", address: "me1seller" }],
    prices: [{ tool: "forecast", denom: "umec", unit_price: "100000" }],
    settlement_window_secs: 300,
    dispute_window_secs: 300,
  });
  const roomy = sellPlan({ service: null, position: undefined, operatorHolds: 0n }, { ...seller, longestWindow: 259_200 });
  assert.equal(roomy[0].msg.register_service.settlement_window_secs, 172_800);
});

test("a second run sends nothing, and a run after a half-done one sends the rest", () => {
  const service = { service_id: "acme.weather" };
  assert.deepEqual(sellPlan({ service, position: { free: "1500000", pending: "0" }, operatorHolds: 100_000n }, seller), []);
  assert.deepEqual(messages(sellPlan({ service, position: { free: "1000000", pending: "0" }, operatorHolds: 90_000n }, seller)), [["send", "me1operator", 410_000n], ["bond", "deposit", 500_000n]]);
  // A Bond on its way out is still there until it is collected: nothing is posted on top of it.
  assert.deepEqual(sellPlan({ service, position: { free: "0", pending: "1500000" }, operatorHolds: 100_000n }, seller), []);
});

test("the Bond is asked for once, waited for, and then collected", () => {
  assert.deepEqual(takeBackPlan(undefined, "acme.weather", NOW), { steps: [] });
  assert.deepEqual(takeBackPlan({ free: "1500000", pending: "0", notice_ends: null }, "acme.weather", NOW).steps[0].msg, { request_withdraw: { service_id: "acme.weather", denom: "umec", amount: "1500000" } });
  // Asking again would start the notice again, so a second run only says when.
  assert.deepEqual(takeBackPlan({ free: "10", pending: "1500000", notice_ends: NOW + 840 }, "acme.weather", NOW), { steps: [], waitUntil: NOW + 840 });
  assert.deepEqual(takeBackPlan({ free: "0", pending: "1500000", notice_ends: NOW }, "acme.weather", NOW).steps[0].msg, { withdraw: { service_id: "acme.weather", denom: "umec" } });
});

test("a new customer registers, adds the agent, funds it and lets the service bill it", () => {
  const steps = buyPlan({ owner: null, agentRecord: null, agentHolds: 0n, authorisation: null }, buyer);
  assert.deepEqual(messages(steps), [["book", "register_owner", 0n], ["book", "add_agent", 0n], ["send", "me1agent", 500_000n], ["book", "authorise", 0n]]);
  assert.deepEqual(steps[1].msg, {
    add_agent: { agent: "me1agent", pubkey: "cHVia2V5", label: "first-call", caps: [{ denom: "umec", max_spend: "1000000" }], expiry: NOW + 86_400, signature: "Y29uc2VudA==" },
  });
  assert.deepEqual(steps[3].msg, { authorise: { service_id: "acme.weather", denom: "umec", max: "1000000", expiry: NOW + 86_400 } });
  // Only the agent may authorise a service; the rest is yours to sign.
  assert.deepEqual(steps.map(({ by = "you" }) => by), ["you", "you", "you", "agent"]);
});

test("a customer who is set up is sent nothing, and one whose authorisation ran out gives it again", () => {
  assert.deepEqual(buyPlan({ owner: {}, agentRecord: live, agentHolds: 400_000n, authorisation: { expiry: NOW + 1 } }, buyer), []);
  const again = buyPlan({ owner: {}, agentRecord: live, agentHolds: 400_000n, authorisation: { expiry: NOW } }, buyer);
  assert.deepEqual(messages(again), [["book", "authorise", 0n]]);
  // Never beyond the time the agent itself has left.
  assert.equal(again[0].msg.authorise.expiry, live.expiry);
});

test("an agent that cannot buy for you any more says why", () => {
  assert.equal(agentSpent(null, "7", NOW), undefined);
  assert.equal(agentSpent(live, "7", NOW), undefined);
  assert.match(agentSpent({ ...live, revoked: true }, "7", NOW), /revoked/);
  assert.match(agentSpent({ ...live, expiry: NOW }, "7", NOW), /run out/);
  assert.match(agentSpent(live, "8", NOW), /somebody else's/);
});

test("a time is printed in UTC, to the second, so what it says can be collected can be", () => {
  assert.equal(timeOf(59), "1970-01-01 00:00:59 UTC");
});

test("a script to run next is printed as a line that can be pasted", () => {
  assert.equal(commandLine("me.mnemonic", "register"), "KEY_FILE=me.mnemonic npm run register");
  assert.equal(commandLine("../keys/me.mnemonic", "first-call", "--revoke", "--send"), "KEY_FILE=../keys/me.mnemonic npm run first-call -- --revoke --send");
  assert.equal(commandLine("my keys/it's me", "register"), "KEY_FILE='my keys/it'\\''s me' npm run register");
});
