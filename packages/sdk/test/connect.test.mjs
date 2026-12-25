/** Tab Connect, the server's side, from a customer's first press to a stop. */

import assert from "node:assert/strict";
import { test } from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { connectKeyBytes, readConnectCode, readConnectRequest, verifyConnectOrigin } from "@tabai/chain";
import { err } from "@tabai/shared";

import { tabError } from "../dist/index.js";
import { DAY, keyOf, personOf, PHOTO, PRO, refusal, SERVICE, shop, SITE, value } from "./connect-world.mjs";

const messagesTo = (chain, name) => chain.executed.filter((entry) => Object.hasOwn(entry.msg, name));

test("a customer approves once, and is charged by use: once for each id", async () => {
  const { chain, connect, relay, approve, delivered } = await shop();
  const ada = personOf(chain, "11");
  assert.equal(value(await connect.connection("ada")).state, "none");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-1" })).code, "NOT_CONNECTED");

  const { code, url, expiresAt, ticket } = value(await connect.invite("ada", { account: "ada@example.com" }));
  assert.match(code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(url, `https://tabai.tech/approve/${code}?chain=mechain_400-1`);
  assert.equal(expiresAt, chain.time + 900);
  assert.deepEqual(value(await connect.progress("ada", ticket)), { status: "open", opened: false });

  const { sent, agent, request } = await approve(ada, code, connect, { customer: "ada", ticket });
  value(sent);
  assert.equal(request.account, "ada@example.com");
  assert.equal(request.answerUrl, `${SITE}/tab/answer`);
  assert.ok(!request.ref.includes("ada"), "the note names nobody to whoever carries it");
  assert.deepEqual(value(await connect.progress("ada", ticket)), { status: "approved", opened: true });

  // The page of the website asks again and again, and the server finishes on the way.
  const first = value(await connect.connection("ada"));
  assert.equal(first.state, "finishing");
  assert.equal(first.key, agent);
  await connect.drained();
  const now = value(await connect.connection("ada"));
  assert.deepEqual({ ...now, until: undefined }, { state: "active", reason: null, plan: null, key: agent, did: ada.did, denom: "umec", cap: 50_000_000n, spent: 0n, until: undefined, paidThrough: null });
  const auth = chain.auths.get(`${agent} ${SERVICE} umec`);
  assert.equal(auth.max, 50_000_000n);
  assert.equal(auth.expiry % 2, 0);
  assert.ok(auth.expiry <= now.until && auth.expiry >= now.until - 1);
  assert.equal(chain.balance(agent, "umec"), 0n, "the customer's key never holds anything");

  const charge = value(await connect.charge("ada", { tool: "photo", units: 3, id: "order-1" }));
  assert.deepEqual({ ...charge, txHash: null }, { tool: "photo", units: 3, denom: "umec", amount: 3n * PHOTO, did: ada.did, seq: 1, txHash: null, before: false, givenBack: false });
  assert.match(charge.txHash, /^[0-9A-F]{64}$/);
  const again = value(await connect.charge("ada", { tool: "photo", units: 3, id: "order-1" }));
  assert.deepEqual(again, { ...charge, txHash: null, before: true });
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", units: 4, id: "order-1" })).code, "CHARGE_ID_USED");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-2" })).seq, 2);
  assert.equal(delivered(ada.did).length, 2);
  assert.equal(value(await connect.connection("ada")).spent, 4n * PHOTO);
  assert.equal(refusal(await connect.invite("ada")).code, "ALREADY_CONNECTED");
  assert.ok(relay.calls.length > 0);
});

test("after a restart the same secret knows every customer and every charge", async () => {
  const world = await shop();
  const { chain, setUp, connected, delivered } = world;
  const ada = personOf(chain, "11");
  await connected(ada, "ada");
  value(await world.connect.charge("ada", { tool: "photo", id: "order-1" }));

  const restarted = value(await setUp());
  assert.equal(value(await restarted.connection("ada")).state, "active");
  assert.equal(value(await restarted.charge("ada", { tool: "photo", id: "order-1" })).before, true);
  assert.equal(value(await restarted.charge("ada", { tool: "photo", id: "order-2" })).before, false);
  assert.equal(delivered(ada.did).length, 2);
  const stranger = value(await setUp({ secret: "another secret of the tests, of more than 32 bytes" }));
  assert.equal(value(await stranger.connection("ada")).state, "none", "another secret holds none of them");
});

test("charges made at once are each made once, in one or two transactions", async () => {
  const { chain, connect, connected, delivered, waits } = await shop();
  const ada = personOf(chain, "11");
  const bob = personOf(chain, "12");
  await connected(ada, "ada");
  await connected(bob, "bob");
  const before = messagesTo(chain, "record_deliveries").length;
  const asked = ["a", "b", "c", "a", "b"].flatMap((id) => ["ada", "bob"].map((who) => connect.charge(who, { tool: "photo", id })));
  const made = (await Promise.all(asked)).map(value);
  assert.equal(made.filter((charge) => !charge.before).length, 6);
  assert.equal(delivered(ada.did).length, 3);
  assert.equal(delivered(bob.did).length, 3);
  assert.ok(messagesTo(chain, "record_deliveries").length - before <= 2);
  assert.deepEqual(waits, [], "and none was refused for its place in the line");

  // Two that ask for different things under one id: one is made, the other told so.
  const [one, other] = await Promise.all([connect.charge("ada", { tool: "photo", id: "x" }), connect.charge("ada", { tool: "video", id: "x" })]);
  assert.equal(value(one).tool, "photo");
  assert.equal(refusal(other).code, "CHARGE_ID_USED");
});

test("a charge whose answer was lost is made once, whether it had landed or not", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11");
  await connected(ada, "ada");
  const lost = tabError("CHAIN", "TX_TIMEOUT", "the transaction was not seen in a block in time");

  // It never landed.
  chain.failNextExecute = lost;
  const unknown = refusal(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  assert.equal(unknown.code, "CHARGE_UNCONFIRMED");
  assert.equal(unknown.retryable, true);
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-1" })).before, false);
  assert.equal(delivered(ada.did).length, 1);

  // It landed after all, between the question and the answer.
  const landsUnseen = (then) => {
    const { execute } = chain;
    chain.execute = (...args) => {
      chain.execute = execute;
      const landed = execute.apply(chain, args);
      then?.();
      return landed.ok ? err(lost) : landed;
    };
  };
  landsUnseen();
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-2" })).code, "CHARGE_UNCONFIRMED");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-2" })).before, true);
  landsUnseen();
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-3" })).code, "CHARGE_UNCONFIRMED");
  assert.equal(value(await value(await setUp()).charge("ada", { tool: "photo", id: "order-3" })).before, true, "a restart in between changes nothing");
  assert.equal(delivered(ada.did).length, 3);
});

test("one that lands late takes the nonce it had, so asking again charges nothing more", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11");
  await connected(ada, "ada");
  // The transaction is on its way somewhere and lands only while the second is asked for, just before it.
  const { execute } = chain;
  let late;
  chain.execute = (...args) => {
    if (late === undefined) {
      late = args;
      return err(tabError("CHAIN", "TX_TIMEOUT", "not seen in time"));
    }
    chain.execute = execute;
    execute.apply(chain, late);
    return execute.apply(chain, args);
  };
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-1" })).code, "CHARGE_UNCONFIRMED");
  const again = value(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  assert.equal(again.before, true);
  assert.equal(delivered(ada.did).length, 1);
});

test("one that is in doubt keeps its nonce also while others of the same customer go on", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11");
  await connected(ada, "ada");
  const { execute } = chain;
  let late;
  chain.execute = (...args) => {
    late = args;
    chain.execute = execute;
    return err(tabError("CHAIN", "TX_TIMEOUT", "not seen in time"));
  };
  refusal(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  // It lands after both were signed, and before either is recorded.
  chain.execute = (...args) => {
    chain.execute = execute;
    execute.apply(chain, late);
    return execute.apply(chain, args);
  };
  const [other, again] = await Promise.all([connect.charge("ada", { tool: "video", id: "order-2" }), connect.charge("ada", { tool: "photo", id: "order-1" })]);
  assert.equal(value(other).before, false);
  assert.equal(value(again).before, true);
  assert.deepEqual(delivered(ada.did).map((delivery) => delivery.tool), ["photo", "video"]);
});

test("a customer who comes back after a stop gets a new key, and nothing of the old one is charged again", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11");
  const first = await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  value(await ada.signer.executeContract(chain.book, { revoke_agent: { agent: first.agent } }));
  const stopped = value(await connect.connection("ada"));
  assert.equal(stopped.state, "ended");
  assert.equal(stopped.reason.code, "STOPPED");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-2" })).code, "STOPPED");
  assert.deepEqual(value(await connect.check("ada", { tool: "photo" })), { chargeable: false, amount: PHOTO, reason: { code: "STOPPED", message: "This was stopped in Tab. Approve it again to go on." } });

  const second = await connected(ada, "ada");
  assert.notEqual(second.agent, first.agent);
  assert.equal(second.connection.state, "active");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-1" })).before, true, "the order was paid under the first");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-2" })).before, false);
  assert.equal(delivered(ada.did).length, 2);

  // Now with another ME ID: what the first person paid stays theirs.
  value(await connect.end("ada"));
  const bob = personOf(chain, "12");
  await connected(bob, "ada");
  const old = value(await connect.charge("ada", { tool: "photo", id: "order-2" }));
  assert.equal(old.before, true);
  assert.equal(old.did, ada.did);
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-3" })).did, bob.did);
  assert.equal(delivered(bob.did).length, 1);
});

test("the website ends an approval, and it stays ended whatever the customer changes", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  const { agent, ticket } = await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  const ended = value(await connect.end("ada"));
  assert.equal(ended.state, "ended");
  assert.equal(ended.reason.code, "ENDED_HERE");
  const auth = chain.auths.get(`${agent} ${SERVICE} umec`);
  assert.equal(auth.max, PHOTO, "no more than was spent");
  assert.equal(auth.expiry % 2, 1);
  value(await ada.signer.executeContract(chain.book, { update_agent: { agent, caps: [{ denom: "umec", max_spend: "90000000" }], expiry: chain.time + 60 * DAY } }));
  chain.advance(300);
  assert.equal(value(await connect.connection("ada", { wait: true })).state, "ended");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-2" })).code, "ENDED_HERE");
  assert.equal(value(await connect.end("ada")).state, "ended", "ending it twice is no matter");
  assert.equal(value(await connect.connection("nobody")).state, "none");
  assert.equal(value(await connect.end("nobody")).state, "none");
  assert.equal(value(await connect.progress("ada", ticket)).status, "approved");
});

test("ending while the customer is frozen: taken back once it was charged, else said to be impossible yet", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  await connected(ada, "ada");
  chain.freeze(ada.did);
  assert.equal(value(await connect.connection("ada")).reason.code, "FROZEN");
  const cannot = refusal(await connect.end("ada"));
  assert.equal(cannot.code, "CANNOT_END_YET");
  assert.equal(cannot.retryable, true);
  chain.freeze(ada.did, false);
  value(await connect.charge("ada", { tool: "photo", id: "order-1" }));
  chain.freeze(ada.did);
  assert.equal(value(await connect.end("ada")).state, "ended");
  chain.freeze(ada.did, false);
  assert.equal(value(await connect.connection("ada", { wait: true })).reason.code, "ENDED_HERE");
});

test("a new approval on top of a live one: for a higher cap, and the old one ends", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  const first = await connected(ada, "ada", { cap: 2n * PHOTO });
  assert.equal(first.connection.cap, 2n * PHOTO, "the cap is the one that was approved, not the one that was asked for");
  value(await connect.charge("ada", { tool: "photo", units: 2, id: "order-1" }));
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "order-2" })).code, "CAP_USED");
  await connected(ada, "ada", { cap: 5n * PHOTO });
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", units: 9, id: "order-2" })).code, "CAP_TOO_SMALL");

  const third = await connected(ada, "ada", { again: true, cap: 20n * PHOTO });
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 9, id: "order-2" })).before, false);
  const agents = [...chain.agents.values()];
  assert.equal(agents.length, 3);
  assert.equal(agents[2].address, third.agent);
  assert.equal(chain.auths.get(`${agents[1].address} ${SERVICE} umec`).expiry % 2, 1, "the one it replaced was ended");
});

test("what the customer changes in Tab is what counts: cap, end and services", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  const { agent } = await connected(ada, "ada", { cap: PHOTO, lasts: DAY });
  const update = async (change) => value(await ada.signer.executeContract(chain.book, { update_agent: { agent, ...change } }));
  assert.equal(refusal(await connect.charge("ada", { tool: "video", id: "v" })).code, "CAP_TOO_SMALL");
  await update({ caps: [{ denom: "umec", max_spend: (30n * PHOTO).toString() }], expiry: chain.time + 90 * DAY });
  assert.equal(value(await connect.charge("ada", { tool: "video", id: "v" })).amount, 10n * PHOTO);
  assert.equal(value(await connect.connection("ada")).cap, 30n * PHOTO);
  chain.advance(2 * DAY);
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "p" })).amount, PHOTO, "and it lasts as long as the customer says");

  await update({ services: ["other.service"] });
  assert.equal(value(await connect.connection("ada")).reason.code, "TAKEN_OFF");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "q" })).code, "TAKEN_OFF");
  assert.ok((await connect.invite("ada")).ok, "a new approval can be asked for without more ado");
  await update({ services: [SERVICE] });
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "q" })).amount, PHOTO);
  await update({ expiry: chain.time + 60 });
  chain.advance(61);
  assert.equal(value(await connect.connection("ada")).reason.code, "RAN_OUT");
});

test("a limit the book worked out before this service counted is raised, not held against the customer", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11");
  const refreshes = () => chain.executed.filter(({ msg }) => "refresh_limit" in msg).length;
  chain.setLimit(ada.did, "umec", 5n * PHOTO, 2n * PHOTO);
  await connected(ada, "ada");
  assert.deepEqual(value(await connect.check("ada", { tool: "photo", units: 4 })).reason, null);
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 2, id: "a" })).units, 2);
  assert.equal(refreshes(), 0, "not before it is needed");
  assert.equal(value(await connect.connection("ada")).state, "active");
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 3, id: "b" })).units, 3);
  assert.equal(refreshes(), 1);
  // What even a fresh limit does not carry is refused, without working it out again.
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "c" })).code, "CREDIT_USED");
  assert.equal(refreshes(), 1);
  assert.equal(delivered(ada.did).length, 2);
});

test("somebody who is refused and tries over and over costs the operator one transaction", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", { limit: 3n * PHOTO });
  await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", units: 3, id: "all" }));
  const before = chain.txs.length;
  for (let n = 0; n < 5; n += 1) assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: `more-${n}` })).code, "CREDIT_USED");
  assert.equal(chain.txs.length - before, 1);
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 3, id: "all" })).before, true, "and what was charged is still found");
  // Once it can be charged, it is.
  chain.setLimit(ada.did, "umec", 6n * PHOTO);
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "more-0" })).before, false);
  const sent = chain.txs.length;
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", units: 60, id: "far" })).code, "CAP_TOO_SMALL");
  assert.equal(chain.txs.length, sent, "more than was approved needs no transaction to be refused");
  assert.equal(delivered(ada.did).length, 2);
});

test("what stands in the way is said in words for the customer, and nothing is recorded", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", { limit: 3n * PHOTO });
  await connected(ada, "ada");
  const reasonOf = async () => {
    const { state, reason } = value(await connect.connection("ada"));
    const charge = await connect.charge("ada", { tool: "photo", id: "never" });
    const checked = value(await connect.check("ada", { tool: "photo" }));
    assert.equal(state, "blocked");
    assert.equal(refusal(charge).code, reason.code);
    assert.equal(checked.reason.code, reason.code);
    return reason.code;
  };
  assert.equal(refusal(await connect.charge("ada", { tool: "video", id: "v" })).code, "CREDIT_TOO_SMALL");
  assert.equal(value(await connect.check("ada", { tool: "video" })).reason.code, "CREDIT_TOO_SMALL");
  value(await connect.charge("ada", { tool: "photo", units: 3, id: "all" }));
  assert.equal(await reasonOf(), "CREDIT_USED");
  chain.setLimit(ada.did, "umec", 100n * PHOTO);
  assert.deepEqual(value(await connect.check("ada", { tool: "photo", units: 2 })), { chargeable: true, amount: 2n * PHOTO, reason: null });

  chain.setMeId(ada.address, { did: ada.did, active: true, kycLevel: 1, regionId: "me_earth" });
  assert.equal(await reasonOf(), "ME_ID_LEVEL");
  chain.setMeId(ada.address, { did: ada.did, active: false, kycLevel: 2, regionId: "me_earth" });
  assert.equal(await reasonOf(), "ME_ID_INACTIVE");
  chain.setMeId(ada.address, "fail");
  assert.equal(await reasonOf(), "ME_ID_UNREADABLE");
  chain.setMeId(ada.address, { did: ada.did, active: true, kycLevel: 2, regionId: "me_earth" });
  chain.freeze(ada.did);
  assert.equal(await reasonOf(), "FROZEN");
  chain.freeze(ada.did, false);
  chain.services.get(SERVICE).paused = true;
  assert.equal(await reasonOf(), "SERVICE_PAUSED");
  chain.services.get(SERVICE).paused = false;
  chain.markDelinquent(ada.did, SERVICE, "umec");
  assert.equal(await reasonOf(), "OVERDUE");
  assert.equal(refusal(await connect.charge("ada", { tool: "nothing", id: "n" })).code, "NOT_PRICED");
  assert.equal(delivered(ada.did).length, 1);
});

test("what a customer owes and by when: their own unpaid charges, and the oldest of them", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  assert.equal(value(await connect.owed("ada")), null, "nobody has approved yet");
  await connected(ada, "ada");
  const nothing = { did: ada.did, denom: "umec", amount: 0n, settleBy: null, overdue: false };
  assert.deepEqual(value(await connect.owed("ada")), nothing);

  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  const first = chain.time + 300;
  chain.advance(120);
  value(await connect.charge("ada", { tool: "photo", units: 2, id: "2" }));
  assert.deepEqual(value(await connect.owed("ada")), { ...nothing, amount: 3n * PHOTO, settleBy: first });
  // A plan goes on the same tab with this service, and so does another account that the same person pays for: each is told its own.
  await connected(ada, "ada", { plan: "pro" });
  value(await connect.subscription("ada", "pro"));
  assert.equal(value(await connect.owed("ada", { plan: "pro" })).amount, PRO);
  await connected(ada, "her-daughter");
  assert.deepEqual(value(await connect.owed("her-daughter")), nothing, "one who was charged nothing learns nothing of what the person owes");
  value(await connect.charge("her-daughter", { tool: "photo", id: "1" }));
  assert.equal(value(await connect.owed("her-daughter")).amount, PHOTO);
  assert.equal(value(await connect.owed("ada")).amount, 3n * PHOTO);

  // Due at the second itself is still in time; one second later it is not.
  chain.advance(first - chain.time);
  assert.equal(value(await connect.owed("ada")).overdue, false);
  chain.advance(1);
  assert.deepEqual(value(await connect.owed("ada")), { ...nothing, amount: 3n * PHOTO, settleBy: first, overdue: true });

  // What is disputed is not due, and what is settled is gone.
  chain.openDispute(ada.did, SERVICE, "umec", 1);
  assert.notEqual(value(await connect.owed("ada")).settleBy, first);
  const tab = chain.tabs.get(`${ada.did} ${SERVICE} umec`);
  value(await ada.signer.executeContract(chain.book, { settle: { did: ada.did, service_id: SERVICE, denom: "umec", through_seq: tab.lastSeq } }, [{ denom: "umec", amount: 3n * PHOTO + PRO }]));
  assert.deepEqual(value(await connect.owed("ada")), nothing);
  // It can still be asked after the approval ended: what was charged stays to be settled.
  value(await connect.end("ada"));
  assert.deepEqual(value(await connect.owed("ada")), nothing);
  assert.equal(refusal(await connect.owed("ada", { plan: "gone" })).code, "PLAN_UNKNOWN");
});

test("a price that changes: the charge is made at the new one", async () => {
  const { chain, connect, connected } = await shop();
  await connected(personOf(chain, "11"), "ada");
  const { execute } = chain;
  chain.execute = (...args) => {
    chain.execute = execute;
    chain.setPrice(SERVICE, "photo", "umec", 2n * PHOTO);
    return execute.apply(chain, args);
  };
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "order-1" })).amount, 2n * PHOTO);
});

test("two people open one request: both are answered, and the first on chain has it", async () => {
  const { chain, connect, approve, ask, relay } = await shop();
  const [ada, bob] = [personOf(chain, "11"), personOf(chain, "12")];
  const { code, ticket } = value(await connect.invite("ada"));
  ask(readConnectCode(code), ada.did);
  ask(readConnectCode(code), bob.did);
  value(await connect.progress("ada", ticket));
  const consents = relay.requests.get(readConnectCode(code)).people;
  value((await approve(bob, code, undefined, { consent: consents.get(bob.did) })).sent);
  const second = await approve(ada, code, undefined, { consent: consents.get(ada.did) });
  assert.match(refusal(second.sent).message, /already|never/);
  const connection = value(await connect.connection("ada", { wait: true }));
  assert.equal(connection.did, bob.did);
  assert.equal(value(await connect.progress("ada", ticket)).status, "approved");
});

test("a request is only for the server that made it, and only while it lasts", async () => {
  const { chain, connect, open, setUp, relay } = await shop();
  const ada = personOf(chain, "11");
  const { code, ticket } = value(await connect.invite("ada"));
  const { request } = await open(code);
  const proof = value(connect.prove(request.ref, "a-challenge-of-the-page"));
  assert.ok(verifyConnectOrigin({ chainId: request.chainId, origin: SITE, service: SERVICE, request: request.nonce, challenge: "a-challenge-of-the-page" }, connectKeyBytes(request.key), fromHex(proof.signature)));
  assert.equal(refusal(await connect.consent(`${request.ref.slice(0, -2)}AA`, ada.did)).code, "NOTE_INVALID");
  assert.equal(refusal(await value(await setUp({ secret: "another secret of the tests, of more than 32 bytes" })).consent(request.ref, ada.did)).code, "NOTE_INVALID");
  value(await connect.consent(request.ref, ada.did));
  chain.advance(901);
  assert.equal(refusal(await connect.consent(request.ref, ada.did)).code, "CONNECT_REQUEST_EXPIRED");
  assert.equal(refusal(connect.prove(request.ref, "x")).code, "CONNECT_REQUEST_EXPIRED");
  assert.equal(value(await connect.progress("ada", ticket)).status, "expired");
  // Nothing is asked of the relay for a code somebody made up, or for somebody else's request.
  const asked = relay.calls.length;
  for (const made of [code, "ZZZZ-ZZZZ", "", request.ref, `${ticket.slice(0, -2)}AA`]) assert.equal(refusal(await connect.progress("ada", made)).code, "TICKET_INVALID");
  assert.equal(refusal(await connect.progress("bob", ticket)).code, "TICKET_INVALID", "and only for the customer it was made for");
  assert.equal(relay.calls.length, asked);
  relay.requests.clear();
  assert.equal(value(await connect.progress("ada", ticket)).status, "expired", "also once the relay has forgotten it");
  chain.advance(3_600);
  relay.down = true;
  assert.equal(value(await connect.progress("ada", ticket)).status, "expired");
});

test("Tab's page says that it landed, and the answer is that it can be used", async () => {
  const { chain, connect, approve } = await shop();
  const ada = personOf(chain, "11");
  const { code } = value(await connect.invite("ada"));
  const { request } = await approve(ada, code, connect);
  chain.advance(900);
  assert.equal(value(await connect.landed(request.ref)).state, "active", "also when it was approved in the last second");
  assert.equal(refusal(await connect.consent(request.ref, ada.did)).code, "CONNECT_REQUEST_EXPIRED");
  assert.equal(refusal(await connect.landed("nothing")).code, "NOTE_INVALID");
});

test("the fees of a customer's key are the operator's, once for each transaction that needs them", async () => {
  const { chain, connect, connected, operator } = await shop();
  const ada = personOf(chain, "11");
  const { agent } = await connected(ada, "ada");
  const grant = chain.feeGrants.get(`${operator.address} ${agent}`);
  assert.ok(grant.left > 0n && grant.left < 40_000n);
  assert.ok(grant.expiration <= chain.time + 600);
  value(await connect.end("ada"));
  assert.equal(value(await connect.connection("ada")).state, "ended");
  assert.equal(chain.txs.filter((tx) => new TextDecoder().decode(tx.tx).includes("grant fees")).length, 1, "what was left paid for the second");
  chain.advance(700);
  await connected(ada, "ada");
});

test("an operator without money for fees leaves an approval unfinished, and it is finished later", async () => {
  const { chain, connect, approve, operator } = await shop();
  const ada = personOf(chain, "11");
  const { code } = value(await connect.invite("ada"));
  value((await approve(ada, code, connect)).sent);
  const had = chain.balance(operator.address, "umec");
  chain.fund(operator.address, "umec", -had);
  const waiting = value(await connect.connection("ada", { wait: true }));
  assert.equal(waiting.state, "finishing");
  assert.equal(waiting.reason.code, "FINISHING");
  chain.fund(operator.address, "umec", had);
  assert.equal(value(await connect.connection("ada", { wait: true })).state, "active");
});

test("an approval by somebody who cannot be charged says why, and is finished once they can", async () => {
  const { chain, connect, approve } = await shop();
  const ada = personOf(chain, "11");
  const { code } = value(await connect.invite("ada"));
  value((await approve(ada, code, connect)).sent);
  chain.freeze(ada.did);
  const blocked = value(await connect.connection("ada", { wait: true }));
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.reason.code, "FROZEN");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "a" })).code, "FROZEN");
  chain.freeze(ada.did, false);
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "a" })).before, false);
});

test("a person whose account has used 32 services is told so", async () => {
  const { chain, connect, approve } = await shop();
  const ada = personOf(chain, "11");
  chain.counterparties.set(`${ada.did} umec`, new Set(Array.from({ length: 32 }, (_, i) => `s${i}`)));
  const { code } = value(await connect.invite("ada"));
  value((await approve(ada, code, connect)).sent);
  assert.equal(value(await connect.connection("ada", { wait: true })).reason.code, "TOO_MANY_SERVICES");
});

test("pressed again, a customer gets the request that is open, and nobody uses up what the website may ask", async () => {
  const { chain, connect, relay, ask, approve } = await shop();
  const ada = personOf(chain, "11");
  const first = value(await connect.invite("ada", { account: "ada@example.com" }));
  assert.deepEqual(value(await connect.invite("ada", { account: "ada@example.com" })), first);
  assert.equal(relay.requests.size, 1);
  assert.notEqual(value(await connect.invite("ada", { plan: "pro" })).code, first.code, "a plan is another request");
  assert.notEqual(value(await connect.invite("bob")).code, first.code);

  // One that is of no more use is not given again: turned down, full of people, or nearly over.
  chain.advance(1);
  const held = relay.requests.get(readConnectCode(first.code));
  for (let i = 0; i < 5; i += 1) ask(held.code, `30000000000${i}`);
  const second = value(await connect.invite("ada", { account: "ada@example.com" }));
  assert.notEqual(second.code, first.code);
  relay.requests.get(readConnectCode(second.code)).declined = true;
  assert.equal(value(await connect.progress("ada", second.ticket)).status, "declined");
  chain.advance(1);
  const third = value(await connect.invite("ada", { account: "ada@example.com" }));
  assert.notEqual(third.code, second.code);
  chain.advance(601);
  const fourth = value(await connect.invite("ada", { account: "ada@example.com" }));
  assert.notEqual(fourth.code, third.code);

  // Somebody who turns every one down and asks again waits after five; others do not.
  for (let i = 0; ; i += 1) {
    chain.advance(1);
    const more = await connect.invite("ada", { account: `${i}` });
    if (more.ok) continue;
    assert.equal(i, 4);
    assert.equal(more.error.code, "ASKED_TOO_OFTEN");
    break;
  }
  value(await connect.invite("eve"));
  chain.advance(300);
  const last = value(await connect.invite("ada"));
  relay.full = true;
  assert.equal(refusal(await connect.invite("zoe")).code, "TAB_BUSY", "in words for the customer, not the relay's own");
  relay.full = false;
  value((await approve(ada, last.code, connect)).sent);
  assert.equal(value(await connect.connection("ada", { wait: true })).state, "active");
});

test("a look from before an end never undoes it", async () => {
  const { chain, connect, connected, setUp } = await shop();
  const ada = personOf(chain, "11");
  const { agent } = await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  // The customer raises the cap in Tab: whoever looks next has the key authorise the rest.
  value(await ada.signer.executeContract(chain.book, { update_agent: { agent, caps: [{ denom: "umec", max_spend: "60000000" }] } }));
  const other = value(await setUp());
  const [ended] = await Promise.all([connect.end("ada"), connect.connection("ada"), connect.charge("ada", { tool: "photo", id: "2" }), connect.connection("ada", { wait: true })]);
  assert.equal(value(ended).state, "ended");
  await connect.drained();
  chain.advance(200);
  for (const server of [connect, other]) {
    assert.equal(value(await server.connection("ada")).reason.code, "ENDED_HERE");
    assert.equal(refusal(await server.charge("ada", { tool: "photo", id: "3" })).code, "ENDED_HERE");
  }
});

test("a node that is a block behind does not make a live approval look ended", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  const { agent } = await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  const id = `${agent} ${SERVICE} umec`;
  const auth = chain.auths.get(id);
  const { smartQuery } = chain;
  let behind = 0;
  chain.smartQuery = async (contract, msg) => {
    if (!Object.hasOwn(msg, "authorisations")) return smartQuery.call(chain, contract, msg);
    chain.smartQuery = smartQuery;
    behind += 1;
    chain.auths.delete(id);
    const answer = await smartQuery.call(chain, contract, msg);
    chain.auths.set(id, auth);
    return answer;
  };
  assert.equal(value(await connect.connection("ada")).state, "active");
  assert.equal(behind, 1);
});

test("two servers of one website finish, charge and end the same approval without harm", async () => {
  const { chain, connect, approve, setUp, delivered } = await shop();
  const other = value(await setUp());
  const ada = personOf(chain, "11");
  const { code } = value(await connect.invite("ada"));
  value((await approve(ada, code, connect)).sent);
  const both = await Promise.all([connect.connection("ada", { wait: true }), other.connection("ada", { wait: true })]);
  assert.deepEqual(both.map((one) => value(one).state), ["active", "active"]);
  const made = await Promise.all([connect.charge("ada", { tool: "photo", id: "a" }), other.charge("ada", { tool: "photo", id: "a" })]);
  assert.deepEqual(made.map((one) => value(one).before).sort(), [false, true]);
  assert.equal(delivered(ada.did).length, 1);
  await Promise.all([connect.end("ada"), other.end("ada")]);
  assert.equal(value(await connect.connection("ada")).state, "ended");
});

test("the request says what is asked, at the registry's price, and keeps to what fits", async () => {
  const { connect, open, chain } = await shop({ siteUrl: "http://localhost:3000" });
  const { code } = value(await connect.invite("ada", { plan: "pro" }));
  const { request } = await open(code);
  assert.equal(request.answerUrl, null, "Tab's page cannot call somebody's own machine");
  assert.equal(request.returnUrl, "http://localhost:3000/");
  assert.equal(request.kind, "plan");
  assert.deepEqual(request.plan, { id: "pro", tool: "pro", unitPrice: PRO.toString(), denom: "umec", every: "day", payments: 5, startsAt: null });
  assert.deepEqual(request.caps, [{ denom: "umec", max: (5n * PRO).toString() }]);
  assert.equal(request.issuedAt, chain.time);
  assert.equal(value(readConnectRequest(JSON.stringify(request))).service, SERVICE);
  assert.equal(refusal(await connect.invite("ada", { plan: "nope" })).code, "PLAN_UNKNOWN");
  assert.equal(refusal(await connect.invite("", {})).code, "CUSTOMER_INVALID");
  assert.equal(refusal(await connect.invite("x".repeat(201), {})).code, "CUSTOMER_INVALID");
  // Whatever a customer is called, they can connect: what would hide or run on is tidied, never refused.
  const shownAs = async (account) => {
    const { code } = value(await connect.invite("ada", { account }));
    return (await open(code)).request.account;
  };
  assert.equal(await shownAs("line one\nline two"), "line one line two");
  assert.equal(await shownAs(`${"a".repeat(70)}@example.com`), `${"a".repeat(63)}…`);
  assert.equal(await shownAs("\u202e "), null);
  chain.setPrice(SERVICE, "pro", "umec", undefined);
  assert.equal(refusal(await connect.invite("ada", { plan: "pro" })).code, "NOT_PRICED");
});

test("it refuses to start on anything that would not work", async () => {
  const { setUp, chain, relay } = await shop({ start: false });
  const code = async (more) => refusal(await setUp(more)).code;
  assert.equal(await code({ secret: "short" }), "CONNECT_SECRET_WEAK");
  assert.equal(await code({ secret: "a".repeat(64) }), "CONNECT_SECRET_WEAK");
  assert.equal(await code({ siteUrl: "shop.example" }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ siteUrl: "http://shop.example" }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ siteUrl: "https://shop.example/pay" }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ path: "tab" }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: undefined, plans: {} }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: { cap: "0", denom: "umec", lasts: "30d" } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: { cap: 0.5, denom: "umec", lasts: "30d" } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: { cap: "0.5", denom: "umec", lasts: "30" } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: { cap: "0.5", denom: "umec", lasts: "2000d" } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ usage: { cap: "0.5", denom: "uatom", lasts: "30d" } }), "DENOM_INVALID");
  assert.equal(await code({ plans: { "Pro Plan": { tool: "pro", denom: "umec", every: "month", payments: 12 } } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ plans: { pro: { tool: "pro", denom: "umec", every: "fortnight", payments: 12 } } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ plans: { pro: { tool: "pro", denom: "umec", every: "month", payments: 121 } } }), "CONNECT_OPTIONS_INVALID");
  assert.equal(await code({ key: keyOf("7b") }), "OPERATOR_MISMATCH");
  assert.equal(await code({ serviceId: "other.example" }), "SERVICE_UNKNOWN");
  chain.bookVersion = "0.5.0";
  assert.equal(await code({}), "BOOK_TOO_OLD");
  chain.bookVersion = "0.6.0";
  const connect = value(await setUp());
  relay.down = true;
  assert.equal((await connect.invite("ada")).ok, false, "a relay that does not answer is an answer too");
  assert.equal(value(await connect.connection("ada")).state, "none", "and nothing else needs it");
});

/** A charge that the person disputed and the shop gave back. */
function giveBack(chain, did, seq) {
  chain.openDispute(did, SERVICE, "umec", seq);
  chain.advance(60);
  chain.refund(did, SERVICE, "umec", seq);
}

test("a refund on an approval that was used up is room again, and looking costs nothing", async () => {
  const { chain, connect, connected, delivered, operator } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  const { agent } = await connected(ada, "ada", { cap: 3n * PHOTO });
  value(await connect.charge("ada", { tool: "photo", units: 3, id: "1" }));
  assert.equal(value(await connect.connection("ada")).reason.code, "CAP_USED");
  giveBack(chain, ada.did, 1);

  const again = value(await connect.connection("ada", { wait: true }));
  assert.deepEqual([again.state, again.spent, again.cap], ["active", 0n, 3n * PHOTO]);
  await connect.drained();
  const held = chain.balance(operator.address, "umec");
  for (let looks = 0; looks < 20; looks += 1) {
    chain.advance(5);
    assert.equal(value(await connect.connection("ada")).state, "active");
  }
  await connect.drained();
  assert.equal(chain.balance(operator.address, "umec"), held, "nothing was sent for a look");
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 2, id: "2" })).before, false);
  // What is left of the cap is what the book lets through, and no more.
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", units: 2, id: "3" })).code, "CAP_TOO_SMALL");
  assert.equal(value(await connect.charge("ada", { tool: "photo", id: "3" })).before, false);
  assert.equal(chain.agents.get(agent).caps.get("umec").spent, 3n * PHOTO);
  assert.equal(delivered(ada.did).length, 3);
});

test("a refund while part of the cap is left: what is left can be charged in one go", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  await connected(ada, "ada", { cap: 5n * PHOTO });
  value(await connect.charge("ada", { tool: "photo", units: 4, id: "1" }));
  giveBack(chain, ada.did, 1);
  assert.equal(value(await connect.check("ada", { tool: "photo", units: 5 })).chargeable, true);
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 5, id: "2" })).before, false);
});

test("asked again for what was charged, it says so also once nothing more can be", async () => {
  const { chain, connect, connected, delivered, setUp } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  const { agent } = await connected(ada, "ada", { cap: 2n * PHOTO });
  const first = value(await connect.charge("ada", { tool: "photo", units: 2, id: "1" }));
  const found = { ...first, before: true, txHash: null };
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "2" })).code, "CAP_USED");
  assert.deepEqual(value(await connect.charge("ada", { tool: "photo", units: 2, id: "1" })), found);
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "1" })).code, "CHARGE_ID_USED");
  value(await ada.signer.executeContract(chain.book, { revoke_agent: { agent } }));
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "2" })).code, "STOPPED");
  // Another server of the site, which charged nothing itself.
  const other = value(await setUp());
  assert.deepEqual(value(await other.charge("ada", { tool: "photo", units: 2, id: "1" })), found);
  assert.equal(refusal(await other.charge("somebody", { tool: "photo", units: 2, id: "1" })).code, "NOT_CONNECTED");
  assert.equal(delivered(ada.did).length, 1);
  // That it could not be looked up is no refusal: the site asks again.
  const { smartQueryAt } = chain;
  chain.smartQueryAt = async () => ({ ok: false, error: { category: "UPSTREAM", code: "RPC_FAILED", message: "no answer", retryable: true } });
  const unread = refusal(await other.charge("ada", { tool: "photo", units: 2, id: "1" }));
  chain.smartQueryAt = smartQueryAt;
  assert.deepEqual([unread.retryable, unread.details?.reason], [true, undefined]);
});

test("an approval that a node does not show yet is being finished, and nothing is charged for it", async () => {
  const { chain, connect, operator, approve } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  for (const plan of [undefined, "pro"]) {
    const { code } = value(await connect.invite("ada", { plan }));
    const { sent, agent } = await approve(ada, code, connect);
    value(sent);
    // The first look sees it; the node asked next is a block behind.
    const { smartQuery } = chain;
    let looks = 0;
    chain.smartQuery = async (contract, msg) => {
      if (msg.agent?.agent !== agent || (looks += 1) !== 2) return smartQuery.call(chain, contract, msg);
      const added = chain.agents.get(agent);
      chain.agents.delete(agent);
      const answer = await smartQuery.call(chain, contract, msg);
      chain.agents.set(agent, added);
      return answer;
    };
    const held = chain.balance(operator.address, "umec");
    const answer = plan === undefined ? value(await connect.connection("ada", { wait: true })) : value(await connect.subscription("ada", plan)).connection;
    chain.smartQuery = smartQuery;
    assert.ok(looks >= 2, "the second look was the one behind");
    assert.deepEqual([answer.state, answer.reason.code], ["finishing", "FINISHING"]);
    assert.equal(chain.balance(operator.address, "umec"), held);
    assert.equal(value(await connect.connection("ada", { plan, wait: true })).state, "active");
  }
});

test("what is owed counts what somebody else approved before", async () => {
  const { chain, connect, connected } = await shop();
  const [ada, bob] = [personOf(chain, "11"), personOf(chain, "12")];
  await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  const by = chain.time + 300;
  chain.advance(60);
  await connected(bob, "ada", { again: true });
  assert.deepEqual(value(await connect.owed("ada")), { did: bob.did, denom: "umec", amount: PHOTO, settleBy: by, overdue: false });
  value(await connect.charge("ada", { tool: "photo", units: 2, id: "2" }));
  assert.equal(value(await connect.owed("ada")).amount, 3n * PHOTO);
});

test("what the website ended stays ended: after a refund, a raised cap, and for a node that is behind", async () => {
  const { chain, connect, connected, delivered } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  const { agent } = await connected(ada, "ada", { cap: 3n * PHOTO });
  for (const [id, units] of [["1", 2], ["2", 1]]) value(await connect.charge("ada", { tool: "photo", units, id }));
  chain.openDispute(ada.did, SERVICE, "umec", 1);
  assert.equal(value(await connect.connection("ada")).reason.code, "CAP_USED");
  assert.equal(value(await connect.end("ada")).reason.code, "ENDED_HERE", "used up is not ended: it could have room again");
  chain.refund(ada.did, SERVICE, "umec", 1);
  value(await ada.signer.executeContract(chain.book, { update_agent: { agent, caps: [{ denom: "umec", max_spend: String(9n * PHOTO) }] } }));
  chain.advance(3_600);
  assert.equal(value(await connect.connection("ada", { wait: true })).state, "ended");
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "3" })).code, "ENDED_HERE");

  // Both looks at the authorisation come from before the end.
  await connected(ada, "bea");
  value(await connect.charge("bea", { tool: "photo", units: 2, id: "1" }));
  giveBack(chain, ada.did, 3);
  const [now, before] = [chain.auths, structuredClone(chain.auths)];
  value(await connect.end("bea"));
  const { smartQuery } = chain;
  let old = 0;
  chain.smartQuery = async (contract, msg) => {
    if (msg.authorisations === undefined || old === 2) return smartQuery.call(chain, contract, msg);
    old += 1;
    chain.auths.clear();
    for (const [id, auth] of before) now.set(id, auth);
    return smartQuery.call(chain, contract, msg);
  };
  assert.equal(value(await connect.connection("bea", { wait: true })).state, "ended");
  await connect.drained();
  assert.equal(refusal(await connect.charge("bea", { tool: "photo", id: "2" })).code, "ENDED_HERE");
  assert.equal(delivered(ada.did).length, 3);
});

test("a repeat within the same block, from a node that is behind, is found and not refused", async () => {
  for (const cap of [5n, 7n]) {
    const { chain, connect, connected, delivered, waits } = await shop();
    const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
    await connected(ada, "ada", { cap: cap * PHOTO });
    const first = value(await connect.charge("ada", { tool: "photo", units: 5, id: "1" }));
    // The next look at one height is at the one before the charge.
    const { smartQueryAt } = chain;
    const asked = waits.length;
    chain.smartQueryAt = async (contract, msg, height) => {
      if (waits.length > asked) return smartQueryAt.call(chain, contract, msg, height);
      if (msg.nonce !== undefined) return { ok: true, value: { nonce: 0 } };
      if (msg.tab !== undefined) return { ok: true, value: { tab: { last_seq: 0, settled_seq: 0, open: "0" } } };
      return smartQueryAt.call(chain, contract, msg, height);
    };
    const again = value(await connect.charge("ada", { tool: "photo", units: 5, id: "1" }));
    assert.deepEqual(again, { ...first, before: true, txHash: null }, `cap ${cap}`);
    assert.equal(delivered(ada.did).length, 1);
  }
});

test("a node that has the nonce of a charge and not yet the charge, or stays behind: asked again later, and never refused", async () => {
  for (const cap of [5n, 7n]) {
    const { chain, connect, connected, delivered } = await shop();
    const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
    await connected(ada, "ada", { cap: cap * PHOTO });
    value(await connect.charge("ada", { tool: "photo", units: 5, id: "1" }));
    const { smartQueryAt } = chain;
    let reads = 0;
    chain.smartQueryAt = async (contract, msg, height) => {
      if ((reads += 1) > 200) throw new Error("it goes on asking");
      const answer = await smartQueryAt.call(chain, contract, msg, height);
      if (msg.tab !== undefined) return { ok: true, value: { tab: { last_seq: 0, settled_seq: 0, open: "0" } } };
      if (msg.agent !== undefined) return { ok: true, value: { agent: { ...answer.value.agent, caps: answer.value.agent.caps.map((one) => ({ ...one, spent: "0" })) } } };
      return answer;
    };
    const again = refusal(await connect.charge("ada", { tool: "photo", units: 5, id: "1" }));
    assert.deepEqual([again.code, again.retryable, again.details?.reason], ["NODE_BEHIND", true, undefined], `cap ${cap}`);
    chain.smartQueryAt = smartQueryAt;
    assert.equal(value(await connect.charge("ada", { tool: "photo", units: 5, id: "1" })).before, true);
    assert.equal(delivered(ada.did).length, 1);
  }
  // Refused before, so what stands in the way is asked first; that question does not start the tries anew.
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  await connected(ada, "ada");
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  chain.freeze(ada.did);
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "2" })).code, "FROZEN");
  chain.freeze(ada.did, false);
  const { smartQueryAt } = chain;
  let asked = 0;
  chain.smartQueryAt = async (contract, msg, height) => {
    if (msg.nonce === undefined) return smartQueryAt.call(chain, contract, msg, height);
    if ((asked += 1) > 20) throw new Error("it goes on asking");
    return asked === 4 ? smartQueryAt.call(chain, contract, msg, height) : { ok: true, value: { nonce: 0 } };
  };
  assert.equal(refusal(await connect.charge("ada", { tool: "photo", id: "2" })).code, "NODE_BEHIND");
  assert.equal(asked, 5);
});

test("a cap raised a moment ago counts, though the first node asked did not know", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11", { limit: 1_000n * PHOTO });
  const { agent } = await connected(ada, "ada", { cap: 2n * PHOTO });
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  const before = structuredClone(chain.agents.get(agent));
  value(await ada.signer.executeContract(chain.book, { update_agent: { agent, caps: [{ denom: "umec", max_spend: String(9n * PHOTO) }] } }));
  const { smartQuery } = chain;
  let old = true;
  chain.smartQuery = async (contract, msg) => {
    if (!old || msg.agent?.agent !== agent) return smartQuery.call(chain, contract, msg);
    old = false;
    const now = chain.agents.get(agent);
    chain.agents.set(agent, before);
    const answer = await smartQuery.call(chain, contract, msg);
    chain.agents.set(agent, now);
    return answer;
  };
  assert.equal(value(await connect.charge("ada", { tool: "photo", units: 4, id: "2" })).before, false);
});

test("a read that nobody waited for and that failed ends no process", async () => {
  const { chain, connect, connected } = await shop();
  const ada = personOf(chain, "11");
  await connected(ada, "ada", { cap: PHOTO });
  value(await connect.charge("ada", { tool: "photo", id: "1" }));
  const unheard = [];
  const note = (error) => unheard.push(error);
  process.on("unhandledRejection", note);
  const { smartQuery } = chain;
  chain.smartQuery = async (contract, msg) => (msg.owner === undefined ? smartQuery.call(chain, contract, msg) : { ok: true, value: {} });
  assert.equal(value(await connect.connection("ada")).reason.code, "CAP_USED");
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off("unhandledRejection", note);
  assert.deepEqual(unheard, []);
});
