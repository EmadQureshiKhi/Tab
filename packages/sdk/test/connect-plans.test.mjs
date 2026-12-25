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
  // Paid at another pace it is another plan, which nobody has approved.
  const oftener = value(await setUp({ plans: { pro: { tool: "pro", denom: "umec", every: 3_600, payments: 5 } } }));
  assert.equal(value(await oftener.subscription("ada", "pro")).reason.code, "NOT_CONNECTED");
  assert.equal(delivered(ada.did).length, 1);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true, "and at the old terms it goes on");
});

test("how long a payment lasts is not the customer's to write", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  const { agent } = await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  const rename = async (label) => value(await ada.signer.executeContract(chain.book, { update_agent: { agent, label } }));
  // The label on chain is the customer's to change in Tab.
  for (const label of ["Plan pro: 120 x 0.05 MEC / year", "Plan pro: 5 x 0.05 MEC / year", "my shop"]) {
    await rename(label);
    for (const server of [connect, value(await setUp())]) {
      const told = value(await server.connection("ada", { plan: "pro" }));
      assert.equal(told.paidThrough, start + DAY, label);
      assert.equal(told.reason.code, "TERMS_CHANGED");
    }
  }
  chain.advance(DAY);
  const over = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([over.active, over.reason.code, over.paidThrough], [false, "TERMS_CHANGED", start + DAY]);
  // What a new approval goes on from is not theirs to write either.
  await connected(ada, "ada", { plan: "pro" });
  const back = value(await connect.subscription("ada", "pro"));
  assert.equal(back.charge.amount, PRO, "the first payment is due at once");
  assert.equal(delivered(ada.did).length, 2);
  // Renamed to what was approved, it goes on as if nothing had been.
  await rename("Plan pro: 5 x 0.05 MEC / day");
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
});

test("a payment that lands just after a new approval pays for its period, and the new approval goes on from there", async () => {
  const { chain, connect, connected, approve, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  chain.advance(DAY);
  // The second day's payment is on its way, sent by another server, when the customer approves anew.
  const other = value(await setUp());
  const { execute } = chain;
  let held;
  chain.execute = (...args) => {
    chain.execute = execute;
    held = args;
    return err(tabError("CHAIN", "TX_TIMEOUT", "not seen in time"));
  };
  assert.equal(refusal(await other.subscription("ada", "pro")).code, "CHARGE_UNCONFIRMED");
  const { code } = value(await connect.invite("ada", { plan: "pro", again: true }));
  value((await approve(ada, code, connect)).sent);
  // It lands once the new approval has been looked at, and before anything of the new one does.
  chain.execute = (...args) => {
    chain.execute = execute;
    value(execute.apply(chain, held));
    return execute.apply(chain, args);
  };
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).paidThrough, start + DAY);
  await connect.drained();
  assert.equal(delivered(ada.did).length, 2);
  const now = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([now.active, now.charge, now.paidThrough], [true, null, start + 2 * DAY]);
  assert.equal(delivered(ada.did).length, 2);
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

/** What was disputed on the tab, given back a moment later. */
function giveBack(chain, did, seq, service = SERVICE) {
  chain.openDispute(did, service, "umec", seq);
  chain.advance(60);
  chain.refund(did, service, "umec", seq);
  chain.advance(60);
}

test("a payment that was given back pays for nothing any more, and the plan goes on with the next one", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  // While it is in dispute, nobody has decided yet.
  chain.openDispute(ada.did, SERVICE, "umec", 1);
  chain.advance(90);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
  chain.refund(ada.did, SERVICE, "umec", 1);
  chain.advance(90);

  const back = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([back.active, back.reason.code, back.connection.state, back.charge], [false, "GIVEN_BACK", "blocked", null]);
  assert.equal(back.nextPayment, start + DAY);
  assert.equal(back.paidThrough, null, "nothing was paid that they did not get back");
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).reason.code, "GIVEN_BACK");
  assert.equal(delivered(ada.did).length, 1, "the same day is not charged again");

  chain.advance(DAY);
  const next = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([next.active, next.reason, next.paidThrough], [true, null, start + 2 * DAY]);
  chain.advance(90);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true, "yesterday's refund is yesterday's");
  // The one before is given back late: today was paid all the same.
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "active");
});

test("only the payment for today counts: not one before it, not another account's, not what was bought by use", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  chain.advance(DAY);
  value(await connect.subscription("ada", "pro"));
  await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "one" }));
  await connected(ada, "adas-son", { plan: "pro" });
  value(await connect.subscription("adas-son", "pro"));
  assert.equal(delivered(ada.did).length, 4);
  for (const seq of [1, 3, 4]) giveBack(chain, ada.did, seq);
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
  assert.equal(value(await connect.subscription("adas-son", "pro")).active, false);
  // Asked for again, a charge by use says that it was given back, and is not charged again.
  const again = value(await connect.charge("ada", { tool: "photo", id: "one" }));
  assert.deepEqual([again.before, again.givenBack, again.amount], [true, true, PHOTO]);
  giveBack(chain, ada.did, 2);
  const second = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([second.active, second.paidThrough], [false, start + DAY], "the first day was paid, and stays so");
  assert.equal(delivered(ada.did).length, 4);
});

test("cancelled and given back, it is over at once, and a new approval starts and is paid at once", async () => {
  const { chain, connect, connected, delivered, open } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  giveBack(chain, ada.did, 1);
  value(await connect.end("ada", { plan: "pro" }));
  const over = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([over.active, over.connection.state, over.nextPayment], [false, "ended", null]);

  chain.advance(3_600);
  const { code } = value(await connect.invite("ada", { plan: "pro" }));
  assert.equal((await open(code)).request.plan.startsAt, null, "the first payment is due at once");
  await connected(ada, "ada", { plan: "pro" });
  const anew = value(await connect.subscription("ada", "pro"));
  assert.equal(anew.active, true);
  assert.equal(anew.paidThrough, [...chain.agents.values()].at(-1).addedAt + DAY);
  assert.equal(delivered(ada.did).length, 2);
});

test("still approved and given back, it goes on at once when approved again", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  giveBack(chain, ada.did, 1);
  value(await connect.invite("ada", { plan: "pro" }));
  const { connection } = await connected(ada, "ada", { plan: "pro", again: true });
  assert.deepEqual([connection.state, connection.reason], ["active", null], "nothing stands in the way of the first payment");
  assert.equal(refusal(await connect.invite("ada", { plan: "pro" })).code, "ALREADY_CONNECTED");
  assert.equal(value(await connect.subscription("ada", "pro")).active, true);
  assert.equal(delivered(ada.did).length, 2);
});

test("money that goes back after a new approval never moves what was paid under it", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  chain.advance(3_600);
  await connected(ada, "ada", { plan: "pro", again: true });
  giveBack(chain, ada.did, 1);
  const back = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([back.active, back.reason.code, back.nextPayment, delivered(ada.did).length], [false, "GIVEN_BACK", start + DAY, 1]);
  chain.advance(DAY);
  assert.equal(value(await connect.subscription("ada", "pro")).paidThrough, start + 2 * DAY);
  // The same from a server that knows nothing yet, and a day later.
  const fresh = value(await setUp());
  assert.equal(value(await fresh.subscription("ada", "pro")).paidThrough, start + 2 * DAY);
  chain.advance(DAY);
  assert.equal(value(await connect.subscription("ada", "pro")).paidThrough, start + 3 * DAY);
  assert.equal(value(await fresh.connection("ada", { plan: "pro" })).paidThrough, start + 3 * DAY);
  assert.equal(delivered(ada.did).length, 3);
});

test("the last payment of a plan given back is said to be that, and stays given back", async () => {
  const { chain, connect, connected } = await shop({ plans: { pro: { tool: "pro", denom: "umec", every: "day", payments: 2 } } });
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  const start = [...chain.agents.values()][0].addedAt;
  value(await connect.subscription("ada", "pro"));
  chain.advance(DAY);
  value(await connect.subscription("ada", "pro"));
  giveBack(chain, ada.did, 2);
  const back = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([back.active, back.reason.code, back.connection.state, back.nextPayment, back.paidThrough], [false, "LAST_GIVEN_BACK", "ended", null, start + DAY]);
  chain.advance(2 * DAY);
  const later = value(await connect.subscription("ada", "pro"));
  assert.deepEqual([later.active, later.connection.state, later.paidThrough], [false, "ended", start + DAY]);
});

test("a request that was made before the money went back is not given out again after it", async () => {
  const { chain, connect, connected, open } = await shop();
  const ada = personOf(chain, "11", FAR);
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  const first = value(await connect.invite("ada", { plan: "pro", again: true }));
  assert.ok((await open(first.code)).request.plan.startsAt > chain.time);
  assert.equal(value(await connect.invite("ada", { plan: "pro", again: true })).code, first.code, "the same one while nothing changed");
  giveBack(chain, ada.did, 1);
  const next = value(await connect.invite("ada", { plan: "pro", again: true }));
  assert.notEqual(next.code, first.code);
  assert.equal((await open(next.code)).request.plan.startsAt, null);
});

test("however many other charges were given back, a plan costs few reads", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", { limit: 100_000n * PRO });
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  await connected(ada, "ada");
  for (let n = 0; n < 40; n += 1) value(await connect.charge("ada", { tool: "photo", id: `${n}` }));
  for (const { seq } of delivered(ada.did).slice(1)) chain.openDispute(ada.did, SERVICE, "umec", seq);
  for (const { seq } of delivered(ada.did).slice(1)) chain.refund(ada.did, SERVICE, "umec", seq);
  const { smartQuery } = chain;
  let reads = 0;
  chain.smartQuery = (contract, msg) => ((reads += 1), smartQuery.call(chain, contract, msg));
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "active");
  const first = reads;
  reads = 0;
  assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "active");
  assert.ok(reads <= 10 && first >= reads + 40, `${first} reads the first time and ${reads} after it`);
});

test("an old refund never counts for a later period, also when a node is a block behind", async () => {
  for (const every of ["day", 60]) {
    const { chain, connect, connected, delivered, setUp } = await shop({ plans: { pro: { tool: "pro", denom: "umec", every, payments: 5 } } });
    const ada = personOf(chain, "11", FAR);
    await connected(ada, "ada", { plan: "pro" });
    const length = every === "day" ? DAY : 60;
    if (every === "day") chain.advance(DAY - 3_600);
    value(await connect.subscription("ada", "pro"));
    chain.advance(every === "day" ? 2 * 3_600 : 60);
    // The payment of the period before goes back once the next one has begun.
    chain.openDispute(ada.did, SERVICE, "umec", 1);
    chain.advance(5);
    chain.refund(ada.did, SERVICE, "umec", 1);
    chain.advance(5);
    const { smartQuery } = chain;
    let behind = 0;
    chain.smartQuery = async (contract, msg) => {
      const answer = await smartQuery.call(chain, contract, msg);
      if (msg.deliveries === undefined || delivered(ada.did).length < 2 || behind > 0) return answer;
      behind += 1;
      return { ok: true, value: { deliveries: answer.value.deliveries.filter(({ seq }) => seq !== 2) } };
    };
    assert.equal(value(await connect.subscription("ada", "pro")).charge.seq, 2, String(every));
    assert.equal(value(await connect.connection("ada", { plan: "pro" })).state, "active", "once the node has caught up");
    chain.advance(every === "day" ? 4 * 3_600 : 20);
    const later = value(await connect.subscription("ada", "pro"));
    assert.deepEqual([later.active, later.reason], [true, null], `${length} s`);
    assert.equal(value(await value(await setUp()).subscription("ada", "pro")).active, true);
    assert.equal(delivered(ada.did).length, 2);
  }
});
