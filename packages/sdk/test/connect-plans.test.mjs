/** Plans over Tab Connect: a fixed amount each period, never twice, with no database and no clock of its own. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { err } from "@tabai/shared";

import { tabError } from "../dist/index.js";
import { DAY, personOf, PHOTO, PRO, refusal, SERVICE, shop, value } from "./connect-world.mjs";

const FAR = { limit: 1_000n * PRO };

test("a plan is paid once each period, by whoever asks, and says through when", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  const none = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([none.active, none.reason.code, none.connection.state, none.nextPayment], [false, "NOT_CONNECTED", "none", null]);

  const { connection } = await connected(ada, "ada", { plan: "pro" });
  assert.equal(connection.state, "active");
  assert.equal(connection.plan, "pro");
  assert.equal(connection.paidThrough, null, "looking does not charge");
  assert.equal(delivered(ada.did).length, 0);
  const start = [...chain.agents.values()][0].addedAt;

  const first = value(await connect.subscription("ada", "pro"));
  assert.equal(first.active, true);
  assert.equal(first.paidThrough, start + DAY);
  assert.equal(first.nextPayment, start + DAY);
  assert.equal(first.charge.amount, PRO);
  assert.equal(first.connection.spent, PRO);
  assert.equal(first.connection.state, "active");
  assert.deepEqual({ ...value(await connect.subscription("ada", "pro")), connection: null }, { ...first, charge: null, connection: null });

  // Another server, and a restarted one, at once.
  const [other, another] = [value(await setUp()), value(await setUp())];
  chain.advance(DAY);
  const answers = (await Promise.all([connect.subscription("ada", "pro"), connect.subscription("ada", "pro"), other.subscription("ada", "pro"), another.subscription("ada", "pro")])).map(value);
  assert.ok(answers.every((answer) => answer.active && answer.paidThrough === start + 2 * DAY));
  assert.equal(delivered(ada.did).length, 2);
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).paidThrough, start + 2 * DAY);
});

test("a period nobody asked for is not charged later, and the plan ends when its time is over", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  chain.advance(3 * DAY);
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "active");
  const fourth = value(await connect.subscription("ada", "pro"));
  assert.equal(fourth.paidThrough, start + 4 * DAY);
  assert.equal(delivered(ada.did).length, 2);
  chain.advance(DAY);
  const last = value(await connect.subscription("ada", "pro"));
  assert.equal(last.active, true);
  assert.equal(last.paidThrough, start + 5 * DAY);
  assert.equal(last.nextPayment, null);
  assert.equal(last.connection.state, "ended");
  assert.equal(last.connection.reason.code, "PLAN_DONE");
  chain.advance(DAY);
  const over = value(await connect.subscription("ada", "pro"));
  assert.equal(over.active, false);
  assert.equal(over.paidThrough, start + 5 * DAY);
  assert.equal(delivered(ada.did).length, 3);
});

test("a cancelled plan stays to the end of what was paid, and coming back early pays for no day twice", async () => {
  const { chain, connect, connected, delivered, open } = await shop();
  const ada = personOf(chain, "11", FAR);
  const { agent } = await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  value(await ada.signer.executeContract(chain.book, { revoke_agent: { agent } }));
  chain.advance(3_600);
  const cancelled = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([cancelled.active, cancelled.reason.code, cancelled.nextPayment, cancelled.paidThrough], [true, "STOPPED", null, start + DAY]);

  const { code } = value(await connect.invite("ada", { plan: "pro" }));
  assert.equal((await open(code)).request.plan.startsAt, start + DAY, "the page can say when the first payment is due");
  await connected(ada, "ada", { plan: "pro" });
  const back = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([back.active, back.reason, back.nextPayment, back.paidThrough, back.charge], [true, null, start + DAY, start + DAY, null]);
  assert.equal(back.connection.state, "active");
  assert.equal(delivered(ada.did).length, 1);
  chain.advance(DAY);
  const next = value(await connect.subscription("ada", "pro"));
  assert.equal(next.paidThrough, start + 2 * DAY);
  assert.equal(delivered(ada.did).length, 2);

  // Ended by the website, and back once it had run out: from the day of the new approval.
  value(await connect.end("ada", { plan: "pro" }));
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
  chain.advance(3 * DAY);
  assert.equal(value(await connect.subscription("ada", "pro")).active, false);
  await connected(ada, "ada", { plan: "pro" });
  const third = [...chain.agents.values()].at(-1).addedAt;
  assert.equal(value(await connect.subscription("ada", "pro")).paidThrough, third + DAY);
  assert.equal(delivered(ada.did).length, 3);
});

test("a new approval of a plan that is still running goes on from what was paid", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  assert.equal(refusal(await connect.invite("ada", { plan: "pro" })).code, "ALREADY_CONNECTED");
  await connected(ada, "ada", { plan: "pro", again: true });
  const now = value(await connect.subscription("ada", "pro"));
  assert.equal(now.active, true);
  assert.equal(now.nextPayment, start + DAY);
  assert.equal(delivered(ada.did).length, 1);
});

test("other terms than the approved ones are never charged", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  chain.advance(DAY);
  chain.setPrice(SERVICE, "pro", "umec", PRO + 1n);
  const dearer = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([dearer.active, dearer.reason.code, dearer.nextPayment], [false, "TERMS_CHANGED", null]);
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "blocked");
  assert.ok((await connect.invite("ada", { plan: "pro" })).ok, "it can be approved anew without more ado");
  chain.setPrice(SERVICE, "pro", "umec", PRO);
  const oftener = value(await setUp({ plans: { pro: { tool: "pro", denom: "umec", every: 3_600, payments: 5 } } }));
  assert.equal(value(await oftener.subscription("ada", "pro")).reason.code, "TERMS_CHANGED");
  assert.equal(delivered(ada.did).length, 1);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true, "and at the old terms it goes on");
});

test("a period that cannot be paid says why, and is paid when it can", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", { limit: PRO - 1n });
  await connected(ada, "ada", { plan: "pro" });
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).reason.code, "CREDIT_TOO_SMALL");
  const small = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([small.active, small.reason.code, small.paidThrough], [false, "CREDIT_TOO_SMALL", null]);
  assert.ok(small.nextPayment <= chain.time, "it is due now");
  const refused = chain.txs.length;
  assert.equal(value(await connect.subscription("ada", "pro")).reason.code, "CREDIT_TOO_SMALL");
  assert.equal(chain.txs.length, refused, "a page opened again and again costs the operator nothing more");
  chain.setLimit(ada.did, "umec", 10n * PRO, PRO - 1n);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true, "a limit the book has yet to raise is raised");
  chain.advance(DAY);
  chain.markDelinquent(ada.did, SERVICE, "umec");
  assert.equal(value(await connect.subscription("ada", "pro")).reason.code, "OVERDUE");
  assert.equal(delivered(ada.did).length, 1);
});

test("a payment whose answer was lost is one payment", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const { execute } = chain;
  chain.execute = (...args) => {
    chain.execute = execute;
    execute.apply(chain, args);
    return err(tabError("CHAIN", "TX_TIMEOUT", "not seen in time"));
  };
  assert.equal(refusal(await connect.subscription("ada", "pro")).code, "CHARGE_UNCONFIRMED");
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
  assert.equal(delivered(ada.did).length, 1);
});

test("by use and several plans stand beside each other, each with its own key and end", async () => {
  const { chain, connect, connected, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  const usage = await connected(ada, "ada");
  const pro = await connected(ada, "ada", { plan: "pro" });
  assert.notEqual(usage.agent, pro.agent);
  value(await connect.subscription("ada", "pro"));
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  value(await connect.end("ada", { plan: "pro" }));
  assert.equal(value(await connect.connection("ada")).state, "active");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "2" })).before, false);

  const plansOnly = value(await setUp({ usage: undefined }));
  assert.equal(refusal(await plansOnly.charge("ada", { tool: "photo", id: "3" })).code, "PLAN_MISSING");
  assert.equal(refusal(await connect.subscription("ada", "gold")).code, "PLAN_UNKNOWN");
});

test("a customer who lowers the cap of a plan in Tab is not charged past it", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  const { agent } = await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  value(await ada.signer.executeContract(chain.book, { update_agent: { agent, caps: [{ denom: "umec", max_spend: (PRO + 1n).toString() }] } }));
  chain.advance(DAY);
  const answer = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([answer.active, answer.reason.code], [false, "CAP_TOO_SMALL"]);
  assert.equal(delivered(ada.did).length, 1);
});
