import assert from "node:assert/strict";
import test from "node:test";

import { HaltTracker } from "../src/halts.js";
import { Sender } from "../src/sender.js";
import { newClaimMemory } from "../src/claims.js";
import { runTick, type TickDeps, type TickOptions } from "../src/tick.js";
import { BOOK, delivery, FakeChain, FakeFeed, FakePort, lines, ROUNDS, roundInfo, tabInfo } from "./fakes.js";

const DID = "did:me:alice";
const A = "tab.demo.a";
const ref = { did: DID, serviceId: A, denom: "umec" };
const options: TickOptions = { broadcast: true, stallSecs: 60, maxSends: 20, maxRefreshes: 5 };

function setup(overrides: { broadcast?: boolean; noKey?: boolean } = {}) {
  const chain = new FakeChain();
  const feed = new FakeFeed();
  const port = new FakePort();
  let wall = chain.time * 1000 + 5_000;
  const sender = overrides.noKey === true ? null : new Sender(port, { holdSeconds: 600, now: () => wall });
  const halts = new HaltTracker({ gapSeconds: 600, lookbackSeconds: 3_600 });
  const deps: TickDeps = { chain, feed, sender, halts, book: BOOK, rounds: ROUNDS, now: () => wall, claims: newClaimMemory() };
  const tickOptions = { ...options, broadcast: overrides.broadcast ?? true };
  return {
    chain,
    feed,
    port,
    sender,
    halts,
    deps,
    tick: () => runTick(deps, tickOptions),
    advance: (seconds: number) => {
      chain.height += Math.ceil(seconds / 5);
      chain.time += seconds;
      wall += seconds * 1000;
    },
    setWall: (ms: number) => {
      wall = ms;
    },
  };
}

test("mark_delinquent: the oldest unsettled open delivery past its own settle_by is marked, once", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  // Seq 1 is disputed (out of the clock); seq 2 is overdue; seq 3 is not yet.
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, now - 900, 300, "disputed"), delivery(2, now - 400, 300), delivery(3, now - 100, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 2 }, { ...ref, seq: 3 }];
  k.port.effect = (msg) => {
    if (msg["mark_delinquent"] !== undefined) k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0, msg["mark_delinquent"].seq));
  };
  const report = await k.tick();
  assert.equal(report.chain, "ok");
  assert.deepEqual(report.errors, []);
  assert.equal(k.feed.befores[0], now);
  const marks = report.actions.filter((a) => a.kind === "mark_delinquent");
  assert.deepEqual(marks.map((a) => [a.target, a.outcome]), [[`${DID}/${A}/umec#2`, "sent"]]);
  assert.deepEqual(k.port.sent.map((s) => s.msg), [{ mark_delinquent: { did: DID, service_id: A, denom: "umec", seq: 2 } }]);
  assert.equal(k.port.sent[0]?.contract, BOOK);
  assert.equal(k.port.simulated.length, 1);

  // Next tick: already marked, nothing sent.
  const again = await k.tick();
  assert.match(again.actions[0]?.reason ?? "", /already marked at delivery 2/);
  assert.equal(k.port.sent.length, 1);
});

test("mark_delinquent: a hint the chain does not bear out is skipped with the reason", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 2));
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, now - 900, 300), delivery(2, now - 900, 300), delivery(3, now - 100, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 1 }, { did: "did:me:nobody", serviceId: A, denom: "umec", seq: 1 }];
  const report = await k.tick();
  assert.deepEqual(
    report.actions.map((a) => [a.outcome, a.reason]),
    [
      ["skipped", "no unsettled open delivery is past its settle_by on chain"],
      ["skipped", "the book holds no such tab"],
    ],
  );
  assert.equal(k.port.sent.length, 0);
});

test("mark_delinquent: marks wait one settlement window after a halt of more than ten minutes", async () => {
  const k = setup();
  const start = k.chain.time;
  // Blocks every 5 s, then a 20-minute gap ending 100 s ago.
  for (let h = 1; h <= k.chain.height; h += 1) k.chain.times.set(h, start - (k.chain.height - h) * 5 - 1_200);
  k.chain.times.set(k.chain.height - 20, start - 100);
  for (let h = k.chain.height - 19; h < k.chain.height; h += 1) k.chain.times.set(h, start - 100 + (h - (k.chain.height - 20)) * 5);
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, start - 2_000, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 1 }];

  const report = await k.tick();
  assert.equal(report.halts.length, 1);
  assert.equal(report.halts[0]?.gapSeconds, 1_205);
  const skipped = report.actions[0];
  assert.equal(skipped?.outcome, "skipped");
  assert.match(skipped?.reason ?? "", /halted for 1205 s .* until \d+/);
  assert.equal(k.port.sent.length, 0);

  // One window after the chain resumed, the mark goes out.
  k.advance(210);
  const later = await k.tick();
  assert.equal(later.actions[0]?.outcome, "sent");
  assert.equal(k.port.sent.length, 1);
});

test("resolve_expired: a live dispute past its deadline is resolved; a resolved or early one is not", async () => {
  const k = setup();
  const now = k.chain.time;
  const dispute = (seq: number, status: "open" | "contested" | "refunded", deadline: number) => ({
    did: DID,
    service_id: A,
    denom: "umec",
    seq,
    amount: "100",
    opened_at: 1,
    reason_hash: "aa",
    contest_hash: null,
    status,
    deadline,
    resolved_by: null,
    resolved_at: null,
    financed: false,
    credit: "0",
  });
  k.chain.disputes.set(`${DID}/${A}/umec#1`, dispute(1, "contested", now - 1));
  k.chain.disputes.set(`${DID}/${A}/umec#2`, dispute(2, "refunded", now - 50));
  k.chain.disputes.set(`${DID}/${A}/umec#3`, dispute(3, "open", now));
  k.feed.disputeHints = [1, 2, 3, 4].map((seq) => ({ ...ref, seq }));
  const report = await k.tick();
  assert.deepEqual(
    report.actions.map((a) => [a.target.split("#")[1], a.outcome]),
    [["1", "sent"], ["2", "skipped"], ["3", "skipped"], ["4", "skipped"]],
  );
  assert.deepEqual(k.port.sent[0]?.msg, { resolve_expired: { did: DID, service_id: A, denom: "umec", seq: 1 } });
});

test("resolve_expired: an escalated dispute curation let expire is resolved on either book version, and a split one is over", async () => {
  // tab-book 0.5.0 refunds an escalated dispute that expires; 0.6.0 splits it 50/50. The keeper's part is the same:
  // send resolve_expired once the deadline has passed, and leave a dispute that already ended, split included.
  const k = setup();
  const now = k.chain.time;
  const dispute = (seq: number, status: "escalated" | "split", deadline: number) => ({
    did: DID,
    service_id: A,
    denom: "umec",
    seq,
    amount: "100",
    opened_at: 1,
    reason_hash: "aa",
    contest_hash: null,
    status,
    deadline,
    resolved_by: status === "split" ? ("deadline" as const) : null,
    resolved_at: status === "split" ? now - 10 : null,
    financed: false,
    credit: "0",
  });
  k.chain.disputes.set(`${DID}/${A}/umec#1`, dispute(1, "escalated", now - 1));
  k.chain.disputes.set(`${DID}/${A}/umec#2`, dispute(2, "split", now - 50));
  k.chain.disputes.set(`${DID}/${A}/umec#3`, dispute(3, "escalated", now + 60));
  k.feed.disputeHints = [1, 2, 3].map((seq) => ({ ...ref, seq }));
  const report = await k.tick();
  assert.deepEqual(
    report.actions.map((a) => [a.target.split("#")[1], a.outcome, a.reason ?? null]),
    [
      ["1", "sent", null],
      ["2", "skipped", "the dispute is already split"],
      ["3", "skipped", `the deadline ${now + 60} has not passed at ${now}`],
    ],
  );
  assert.deepEqual(k.port.sent.map((sent) => sent.msg), [{ resolve_expired: { did: DID, service_id: A, denom: "umec", seq: 1 } }]);
});

test("pay: an approved round is paid in chunks, a refused chunk is retried smaller, and the round is closed when done", async () => {
  const k = setup();
  k.chain.rounds.set(7, roundInfo(7, { line_count: 120, cursor: 0 }));
  k.feed.roundIds = [7];
  // A chunk that reaches line 70 fails (a payee the bank refuses), until the cursor passes it.
  k.port.refuseSimulation = (msg) => {
    const pay = msg["pay"];
    if (pay === undefined) return null;
    const round = k.chain.rounds.get(7)!;
    return round.cursor <= 70 && round.cursor + pay.limit > 70 ? "multi_send: invalid output" : null;
  };
  k.port.effect = (msg) => {
    const round = k.chain.rounds.get(7)!;
    if (msg["pay"] !== undefined) {
      const cursor = Math.min(round.line_count, round.cursor + msg["pay"].limit);
      k.chain.rounds.set(7, { ...round, cursor, processed: cursor });
    }
  };
  const report = await k.tick();
  const pays = report.actions.filter((a) => a.kind === "pay");
  // 50 lines land; every later chunk holding line 70 is refused and halved until only line 70 is left.
  assert.ok(pays.some((a) => a.outcome === "refused"));
  const landed = k.port.sent.map((s) => s.msg["pay"].limit);
  assert.equal(landed[0], 50);
  const round = k.chain.rounds.get(7)!;
  assert.equal(round.cursor, 70, `the cursor stops at the stuck line: ${JSON.stringify(landed)}`);
  const stuck = pays.at(-1);
  assert.equal(stuck?.outcome, "skipped");
  assert.match(stuck?.reason ?? "", /line 70 cannot be paid on its own/);
  assert.ok(!report.actions.some((a) => a.kind === "close_round"));

  // The bad line is fixed (or skipped by the contract); the rest is paid and the round closed.
  k.port.refuseSimulation = () => null;
  k.port.effect = (msg) => {
    const current = k.chain.rounds.get(7)!;
    if (msg["pay"] !== undefined) {
      const cursor = Math.min(current.line_count, current.cursor + msg["pay"].limit);
      k.chain.rounds.set(7, { ...current, cursor, processed: cursor });
    }
    if (msg["close_round"] !== undefined) k.chain.rounds.set(7, { ...current, status: "closed" });
  };
  const next = await k.tick();
  assert.equal(k.chain.rounds.get(7)?.status, "closed");
  assert.deepEqual(next.actions.filter((a) => a.outcome === "sent").map((a) => a.kind), ["pay", "close_round"]);
});

test("pay_lines: the pending lines after a stuck one are paid around it, where the contract offers pay_lines", async () => {
  const k = setup();
  k.chain.rounds.set(9, roundInfo(9, { line_count: 10, cursor: 3, processed: 3 }));
  k.chain.lineLists.set(9, lines(10).map((line) => (line.index < 3 ? { ...line, state: "paid" as const } : line)));
  k.feed.roundIds = [9];
  k.port.refuseSimulation = (msg) => (msg["pay"] !== undefined ? "multi_send: invalid output for line 3" : null);
  k.port.effect = (msg) => {
    const indices: number[] = msg["pay_lines"]?.indices ?? [];
    k.chain.lineLists.set(9, (k.chain.lineLists.get(9) ?? []).map((line) => (indices.includes(line.index) ? { ...line, state: "paid" as const } : line)));
    const round = k.chain.rounds.get(9)!;
    k.chain.rounds.set(9, { ...round, processed: round.processed + indices.length });
  };
  const report = await k.tick();
  assert.deepEqual(k.port.sent.map((s) => s.msg), [{ pay_lines: { round_id: 9, indices: [4, 5, 6, 7, 8, 9] } }]);
  const stuck = report.actions.find((a) => a.kind === "pay" && a.outcome === "skipped");
  assert.match(stuck?.reason ?? "", /line 3 cannot be paid on its own .* 6 later lines were paid around it with pay_lines/);
  assert.ok(!report.actions.some((a) => a.kind === "close_round"));
  assert.equal(k.chain.rounds.get(9)?.cursor, 3, "pay_lines leaves the cursor");

  // Next tick nothing is left to pay around the stuck line, and nothing is sent again.
  const next = await k.tick();
  assert.equal(k.port.sent.length, 1);
  assert.match(next.actions.find((a) => a.outcome === "skipped")?.reason ?? "", /no pending line follows it/);

  // A rounds contract without pay_lines refuses the simulation; the keeper says so and waits for pay_by.
  const old = setup();
  old.chain.rounds.set(9, roundInfo(9, { line_count: 10, cursor: 3, processed: 3 }));
  old.chain.lineLists.set(9, lines(10));
  old.feed.roundIds = [9];
  old.port.refuseSimulation = (msg) => (msg["pay"] !== undefined ? "multi_send failed" : "unknown variant `pay_lines`");
  const refused = await old.tick();
  assert.equal(old.port.sent.length, 0);
  assert.match(refused.actions.find((a) => a.kind === "pay" && a.outcome === "skipped")?.reason ?? "", /pay_lines around it was refused \(unknown variant `pay_lines`\)/);
});

test("close_round: from approve_by without quorum and from pay_by; early only when every line is paid; never with skips before pay_by", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.rounds.set(1, roundInfo(1, { status: "sealed", approve_by: now }));
  k.chain.rounds.set(2, roundInfo(2, { status: "approved", line_count: 10, cursor: 4, processed: 6, pay_by: now }));
  k.chain.rounds.set(3, roundInfo(3, { status: "sealed", approve_by: now + 100 }));
  k.chain.rounds.set(4, roundInfo(4, { status: "closed", pay_by: now - 10 }));
  // Every line processed, one skipped: the skipped payee keeps its chance until pay_by.
  k.chain.rounds.set(5, roundInfo(5, { status: "approved", line_count: 3, cursor: 3, processed: 3, skipped: "500" }));
  // Every line paid: closes early.
  k.chain.rounds.set(6, roundInfo(6, { status: "approved", line_count: 3, cursor: 3, processed: 3, paid: "1000" }));
  // Lines processed by pay_lines beyond the cursor, none pending: nothing to pay, nothing to close yet.
  k.chain.rounds.set(7, roundInfo(7, { status: "approved", line_count: 3, cursor: 1, processed: 3, skipped: "10" }));
  k.feed.roundIds = [1, 2, 3, 4, 5, 6, 7];
  const report = await k.tick();
  assert.deepEqual(k.port.sent.map((s) => [s.contract, s.msg]), [
    [ROUNDS, { close_round: { round_id: 1 } }],
    [ROUNDS, { close_round: { round_id: 2 } }],
    [ROUNDS, { close_round: { round_id: 6 } }],
  ]);
  assert.ok(!report.actions.some((a) => a.kind === "pay"));

  // Round 5 closes once pay_by has come.
  const later = setup();
  later.chain.rounds.set(5, roundInfo(5, { status: "approved", line_count: 3, cursor: 3, processed: 3, skipped: "500", pay_by: later.chain.time }));
  later.feed.roundIds = [5];
  await later.tick();
  assert.deepEqual(later.port.sent.map((s) => s.msg), [{ close_round: { round_id: 5 } }]);
});

test("refresh_limit: sent where the full recomputation is above the cache, for people in credit and not delinquent", async () => {
  const k = setup();
  const limit = (did: string, computed: string, cached: string | null, tier = "credit", delinquent = false) => ({
    did,
    denom: "umec",
    tier: tier as "credit",
    computed,
    effective: computed,
    delinquent,
    cached: cached === null ? null : { tier: "credit" as const, value: cached, computed_at: 1 },
  });
  k.chain.limits.set("did:me:grow/umec", limit("did:me:grow", "500", "300"));
  k.chain.limits.set("did:me:new/umec", limit("did:me:new", "200", null));
  k.chain.limits.set("did:me:same/umec", limit("did:me:same", "300", "300"));
  k.chain.limits.set("did:me:late/umec", limit("did:me:late", "900", "300", "credit", true));
  k.chain.limits.set("did:me:verified/umec", limit("did:me:verified", "900", "0", "verified"));
  k.feed.limitHints = ["grow", "new", "same", "late", "verified", "gone"].map((name) => ({ did: `did:me:${name}`, denom: "umec" }));
  const report = await k.tick();
  assert.deepEqual(k.port.sent.map((s) => s.msg["refresh_limit"].did), ["did:me:grow", "did:me:new"]);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0]?.stage ?? "", /did:me:gone/);
});

test("while no block arrives the keeper reports ME Network paused, with the upgrade plan, and sends nothing", async () => {
  const k = setup();
  k.chain.plan = { name: "v2.0.20", height: 6_000_000 };
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, k.chain.time - 900, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 1 }];
  k.setWall((k.chain.time + 120) * 1000);
  const report = await k.tick();
  assert.equal(report.chain, "ME Network paused");
  assert.deepEqual(report.upgradePlan, { name: "v2.0.20", height: 6_000_000 });
  assert.equal(report.actions.length, 0);
  assert.equal(k.port.simulated.length, 0);
});

test("a broadcast with an unknown outcome holds every other send until it is found by hash, and is never sent again", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  k.chain.tabs.set(`${DID}/tab.demo.b/umec`, tabInfo(DID, "tab.demo.b", 0));
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, now - 900, 300)]);
  k.chain.deliveryLists.set(`${DID}/tab.demo.b/umec`, [delivery(1, now - 900, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 1 }, { did: DID, serviceId: "tab.demo.b", denom: "umec", seq: 1 }];
  k.port.timeouts = 1;
  const first = await k.tick();
  assert.deepEqual(first.actions.map((a) => a.outcome), ["pending", "held"]);
  assert.equal(k.port.sent.length, 1);
  const pendingHash = k.sender?.pending?.hash;
  assert.ok(typeof pendingHash === "string", "the fake's timeout reports a hash");

  // Still not found and the sequence has not moved: everything waits.
  const second = await k.tick();
  assert.equal(second.pending?.outcome, "waiting");
  assert.ok(second.actions.every((a) => a.outcome === "held"));
  assert.equal(k.port.sent.length, 1);

  // It lands: the pending entry clears and the tick goes on, judged again from chain state.
  k.port.landed.set(pendingHash, { height: 1001, code: 0 });
  k.port.sequenceNumber += 1;
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0, 1));
  const third = await k.tick();
  assert.equal(third.pending?.outcome, "landed");
  assert.deepEqual(third.actions.map((a) => a.outcome), ["skipped", "sent"]);
  assert.equal(k.port.sent.filter((s) => s.msg["mark_delinquent"]?.service_id === A).length, 1);
});

test("a dry run simulates and sends nothing; with no key nothing is simulated; a refused simulation is reported", async () => {
  const dry = setup({ broadcast: false });
  dry.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  dry.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, dry.chain.time - 900, 300)]);
  dry.feed.overdueHints = [{ ...ref, seq: 1 }];
  assert.equal((await dry.tick()).actions[0]?.outcome, "would-send");
  assert.equal(dry.port.simulated.length, 1);
  assert.equal(dry.port.sent.length, 0);

  const keyless = setup({ noKey: true });
  keyless.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  keyless.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, keyless.chain.time - 900, 300)]);
  keyless.feed.overdueHints = [{ ...ref, seq: 1 }];
  assert.equal((await keyless.tick()).actions[0]?.outcome, "unverified");
  assert.equal(keyless.port.simulated.length, 0);

  const refused = setup();
  refused.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  refused.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, refused.chain.time - 900, 300)]);
  refused.feed.overdueHints = [{ ...ref, seq: 1 }];
  refused.port.refuseSimulation = () => "delivery 1 is settled";
  const report = await refused.tick();
  assert.equal(report.actions[0]?.outcome, "refused");
  assert.equal(report.actions[0]?.error?.message, "delivery 1 is settled");
  assert.equal(refused.port.sent.length, 0);
});

test("a failing feed or head is reported per stage and the other stages still run; the send budget is kept", async () => {
  const k = setup();
  k.feed.failing = "disputes";
  k.chain.rounds.set(1, roundInfo(1, { status: "sealed", approve_by: k.chain.time - 1 }));
  k.feed.roundIds = [1];
  const report = await k.tick();
  assert.deepEqual(report.errors.map((e) => e.stage), ["disputes"]);
  assert.equal(report.actions.find((a) => a.kind === "close_round")?.outcome, "sent");

  const budget = setup();
  const now = budget.chain.time;
  for (let i = 0; i < 3; i += 1) {
    budget.chain.tabs.set(`${DID}/s${i}.svc/umec`, tabInfo(DID, `s${i}.svc`, 0));
    budget.chain.deliveryLists.set(`${DID}/s${i}.svc/umec`, [delivery(1, now - 900, 300)]);
    budget.feed.overdueHints.push({ did: DID, serviceId: `s${i}.svc`, denom: "umec", seq: 1 });
  }
  const limited = await runTick(budget.deps, { ...options, maxSends: 2 });
  assert.deepEqual(limited.actions.map((a) => a.outcome), ["sent", "sent", "skipped"]);

  const down = setup();
  down.chain.failHead = true;
  const failed = await down.tick();
  assert.equal(failed.chain, "unknown");
  assert.equal(failed.errors[0]?.stage, "head");
});

const creditLimit = (did: string, computed: string, cached: string | null) => ({
  did,
  denom: "umec",
  tier: "credit" as const,
  computed,
  effective: computed,
  delinquent: false,
  cached: cached === null ? null : { tier: "credit" as const, value: cached, computed_at: 1 },
});

test("refresh_limit: a gain under the minimum share is not worth a fee unless the open total is near the cached limit", async () => {
  const k = setup();
  // 300 -> 302 is under 1% of 300 (3).
  k.chain.limits.set("did:me:idle/umec", creditLimit("did:me:idle", "302", "300"));
  k.chain.limits.set("did:me:busy/umec", creditLimit("did:me:busy", "302", "300"));
  k.chain.limits.set("did:me:exact/umec", creditLimit("did:me:exact", "303", "300"));
  k.chain.opens.set("did:me:idle/umec", "100");
  // 280 is within 10% of 300 (at or above 270).
  k.chain.opens.set("did:me:busy/umec", "280");
  k.feed.limitHints = ["idle", "busy", "exact"].map((name) => ({ did: `did:me:${name}`, denom: "umec" }));
  const report = await k.tick();
  assert.deepEqual(k.port.sent.map((s) => s.msg["refresh_limit"].did), ["did:me:busy", "did:me:exact"]);
  assert.deepEqual(
    report.actions.filter((a) => a.kind === "refresh_limit").map((a) => a.target.split(" ").at(-1)),
    ["(headroom)", "(gain)"],
  );
  // The headroom is read only where the gain alone does not decide.
  assert.equal(k.chain.headroomReads, 2);
});

test("refresh_limit: the thresholds are configurable, and a failed headroom read is reported and nothing is sent", async () => {
  const k = setup();
  k.chain.limits.set("did:me:a/umec", creditLimit("did:me:a", "302", "300"));
  k.chain.opens.set("did:me:a/umec", "100");
  k.chain.limits.set("did:me:gone/umec", creditLimit("did:me:gone", "301", "300"));
  k.feed.limitHints = [{ did: "did:me:a", denom: "umec" }, { did: "did:me:gone", denom: "umec" }];
  const strict = await runTick(k.deps, { ...options, refreshMinGainBps: 100, refreshHeadroomMarginBps: 0 });
  assert.equal(k.port.sent.length, 0);
  assert.deepEqual(strict.errors.map((e) => e.stage), ["headroom did:me:gone/umec"]);
  await runTick(k.deps, { ...options, refreshMinGainBps: 50 });
  assert.deepEqual(k.port.sent.map((s) => s.msg["refresh_limit"].did), ["did:me:a"]);
});

test("refresh_limit: at most once per person and denom per interval of block time", async () => {
  const k = setup();
  const deps = { ...k.deps, refreshed: new Map<string, number>() };
  k.chain.limits.set("did:me:grow/umec", creditLimit("did:me:grow", "500", "300"));
  k.feed.limitHints = [{ did: "did:me:grow", denom: "umec" }];
  await runTick(deps, options);
  assert.equal(k.port.sent.length, 1);
  // The ramp raised the limit again a minute later; the cache still lags, but the interval holds.
  k.advance(60);
  k.chain.limits.set("did:me:grow/umec", creditLimit("did:me:grow", "600", "300"));
  await runTick(deps, options);
  assert.equal(k.port.sent.length, 1);
  k.advance(240);
  await runTick(deps, options);
  assert.equal(k.port.sent.length, 2);
  // A shorter interval, and a refresh that was only simulated, is not remembered.
  const dry = setup({ broadcast: false });
  const dryDeps = { ...dry.deps, refreshed: new Map<string, number>() };
  dry.chain.limits.set("did:me:grow/umec", creditLimit("did:me:grow", "500", "300"));
  dry.feed.limitHints = [{ did: "did:me:grow", denom: "umec" }];
  await runTick(dryDeps, { ...options, broadcast: false });
  assert.equal(dryDeps.refreshed.size, 0);
});

test("fee budget: once the key's daily budget refuses a send, nothing else is simulated or sent that tick, and the tick reports it", async () => {
  const k = setup();
  const now = k.chain.time;
  const B = "tab.demo.b";
  k.chain.tabs.set(`${DID}/${A}/umec`, tabInfo(DID, A, 0));
  k.chain.tabs.set(`${DID}/${B}/umec`, tabInfo(DID, B, 0));
  k.chain.deliveryLists.set(`${DID}/${A}/umec`, [delivery(1, now - 900, 300)]);
  k.chain.deliveryLists.set(`${DID}/${B}/umec`, [delivery(1, now - 900, 300)]);
  k.feed.overdueHints = [{ ...ref, seq: 1 }, { did: DID, serviceId: B, denom: "umec", seq: 1 }];
  let spent = true;
  k.port.refuseSend = () => (spent ? { category: "UNAVAILABLE", code: "FEE_BUDGET_EXHAUSTED", message: "today's fees would pass the daily budget", retryable: true } : null);
  const report = await k.tick();
  const marks = report.actions.filter((a) => a.kind === "mark_delinquent");
  assert.deepEqual(marks.map((a) => a.outcome), ["skipped", "skipped"]);
  assert.match(marks[0]?.reason ?? "", /daily fee budget refused it \(FEE_BUDGET_EXHAUSTED\)/);
  assert.equal(marks[0]?.error?.code, "FEE_BUDGET_EXHAUSTED");
  assert.match(marks[1]?.reason ?? "", /nothing more is sent this tick/);
  assert.equal(k.port.simulated.length, 1, "the second action is not even simulated");
  assert.equal(k.port.sent.length, 0);
  assert.deepEqual(report.errors.map((e) => [e.stage, e.code]), [["fee budget", "FEE_BUDGET_EXHAUSTED"]]);

  // The next day the budget has room again and both are marked.
  spent = false;
  const next = await k.tick();
  assert.deepEqual(next.actions.filter((a) => a.kind === "mark_delinquent").map((a) => a.outcome), ["sent", "sent"]);
});
