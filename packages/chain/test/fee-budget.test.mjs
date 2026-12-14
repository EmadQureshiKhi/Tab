import assert from "node:assert/strict";
import test from "node:test";

import { chainFeeBudget, coinAmount, cometFeeHistory, DailyFeeBudget, FEE_BUDGET_ERROR } from "../dist/index.js";

const ADDRESS = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const DAY = Date.UTC(2026, 11, 15);
const TODAY = DAY / 1000;

/** A key's history: sequence -> { time (unix seconds), amount }. `reads` counts lookups. */
function history(entries, { failAt, missingAt } = {}) {
  const reads = [];
  return {
    reads,
    feeAt: async (address, sequence) => {
      reads.push(sequence);
      assert.equal(address, ADDRESS);
      if (sequence === failAt) return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: "socket hang up", retryable: true } };
      if (sequence === missingAt) return { ok: true, value: null };
      const entry = entries[sequence];
      if (entry === undefined) return { ok: true, value: null };
      return { ok: true, value: { sequence, height: 1000 + sequence, time: entry.time, amount: entry.amount } };
    },
  };
}

const budget = (source, options = {}) => new DailyFeeBudget({ address: ADDRESS, limit: 100_000n, denom: "umec", source, now: () => DAY + 12 * 3_600_000, ...options });

test("today's fees are summed back from the signing sequence and stop at the first transaction of an earlier day", async () => {
  const source = history({
    0: { time: TODAY - 90_000, amount: 50_000n },
    1: { time: TODAY - 10, amount: 70_000n },
    2: { time: TODAY + 5, amount: 30_000n },
    3: { time: TODAY + 60, amount: 20_000n },
  });
  const b = budget(source);
  const spent = await b.spentBefore(4);
  assert.ok(spent.ok);
  assert.equal(spent.value.spent, 50_000n);
  assert.equal(spent.value.largest, 30_000n);
  assert.deepEqual(source.reads, [3, 2, 1], "stops at yesterday's sequence 1 and never reads 0");
  // Cached: a second check reads only the new sequence.
  source.reads.length = 0;
  const again = await b.spentBefore(4);
  assert.equal(again.value.spent, 50_000n);
  assert.deepEqual(source.reads, []);
});

test("a fee that would pass the daily limit is refused with what was spent; one that fits is allowed and counted", async () => {
  const refusals = [];
  const source = history({ 0: { time: TODAY + 1, amount: 60_000n }, 1: { time: TODAY + 2, amount: 30_000n } });
  const b = budget(source, { onRefuse: (error) => refusals.push(error.code) });
  const fits = await b.check({ amount: 10_000n, denom: "umec" }, 2);
  assert.ok(fits.ok, "60k + 30k + 10k is exactly the 100k limit");
  assert.equal(b.status().spent, "100000");
  assert.equal(b.status().remaining, "0");
  assert.equal(b.hasRoomFor(1n), false);
  const over = await b.check({ amount: 10_001n, denom: "umec" }, 2);
  assert.equal(over.ok, false);
  assert.equal(over.error.code, FEE_BUDGET_ERROR.exhausted);
  assert.match(over.error.message, /has paid 90000 umec in fees today .* would pass the daily budget of 100000\. Nothing was signed/);
  assert.deepEqual(refusals, [FEE_BUDGET_ERROR.exhausted]);
  assert.equal(b.status().refused.code, FEE_BUDGET_ERROR.exhausted);
});

test("failed transactions count: the chain charges their fee, and the history lists them like any other", async () => {
  // The source does not know success from failure; every sequence the key used is read and counted.
  const source = history({ 0: { time: TODAY + 1, amount: 99_000n } });
  const b = budget(source);
  const refused = await b.check({ amount: 10_000n, denom: "umec" }, 1);
  assert.equal(refused.ok, false);
});

test("a new UTC day has room once it is read, and the earlier day's sequences are not read again", async () => {
  let now = DAY + 23 * 3_600_000;
  const source = history({ 0: { time: TODAY + 1, amount: 95_000n } });
  const b = budget(source, { now: () => now });
  assert.equal((await b.check({ amount: 10_000n, denom: "umec" }, 1)).ok, false);
  assert.equal(b.hasRoomFor(10_000n), false);
  now = DAY + 86_400_000 + 60_000;
  assert.equal(b.hasRoomFor(10_000n), false, "fails closed until the new day is read");
  source.reads.length = 0;
  assert.ok((await b.refresh(1)).ok);
  assert.equal(b.hasRoomFor(10_000n), true, "nothing paid yet today");
  assert.deepEqual(source.reads, [], "sequence 0 is cached and lies before the new day");
  const next = await b.check({ amount: 10_000n, denom: "umec" }, 1);
  assert.ok(next.ok);
  assert.deepEqual(source.reads, [], "sequence 0 is cached and lies before the new day");
  assert.equal(b.status().day, "2026-12-16");
  assert.equal(b.status().spent, "10000");
});

test("it fails closed: an unreadable history, a missing sequence, a foreign denom or too long a walk refuses the send", async () => {
  const failing = budget(history({ 0: { time: TODAY + 1, amount: 1n } }, { failAt: 0 }));
  const a = await failing.check({ amount: 1n, denom: "umec" }, 1);
  assert.equal(a.error.code, FEE_BUDGET_ERROR.unreadable);
  assert.match(a.error.message, /socket hang up/);

  const missing = budget(history({}, { missingAt: 3 }));
  const b = await missing.check({ amount: 1n, denom: "umec" }, 4);
  assert.equal(b.error.code, FEE_BUDGET_ERROR.unreadable);
  assert.match(b.error.message, /no transaction .* at sequence 3/);

  const c = await budget(history({})).check({ amount: 1n, denom: "uusdt" }, 0);
  assert.equal(c.ok, false);

  const long = {};
  for (let n = 0; n < 20; n += 1) long[n] = { time: TODAY + n, amount: 1n };
  const d = await budget(history(long), { maxLookback: 5 }).check({ amount: 1n, denom: "umec" }, 20);
  assert.equal(d.error.code, FEE_BUDGET_ERROR.unreadable);
  assert.match(d.error.message, /more than 5 transactions/);
  assert.throws(() => budget(history({}), { limit: 0n }), /positive limit/);
});

test("a key that never signed before has spent nothing", async () => {
  const b = budget(history({}));
  const first = await b.check({ amount: 10_000n, denom: "umec" }, 0);
  assert.ok(first.ok);
  assert.equal(b.status().spent, "10000");
});

test("coin lists read only the budget's denom", () => {
  assert.equal(coinAmount("10000umec", "umec"), 10_000n);
  assert.equal(coinAmount("", "umec"), 0n);
  assert.equal(coinAmount("5uusdt,10000umec", "umec"), null);
  assert.equal(coinAmount("ten umec", "umec"), null);
});

test("the CometBFT history searches the exact acc_seq and reads the ante handler's fee and the block time", async () => {
  const queries = [];
  const comet = {
    txSearch: async (params) => {
      queries.push(params.query);
      if (params.query.endsWith("/7'")) return { totalCount: 0, txs: [] };
      return {
        totalCount: 1,
        txs: [{ height: 1234, result: { code: 5, events: [{ type: "tx", attributes: [{ key: "fee", value: "12000umec" }] }, { type: "tx", attributes: [{ key: "acc_seq", value: `${ADDRESS}/6` }] }] } }],
      };
    },
    blockchain: async (min, max) => ({ blockMetas: [{ header: { height: 1234, time: new Date(DAY + 5_000) } }].filter((meta) => meta.header.height >= min && meta.header.height <= max) }),
  };
  const source = cometFeeHistory(comet, "umec", { attempts: 1 });
  const found = await source.feeAt(ADDRESS, 6);
  assert.ok(found.ok, found.ok ? "" : found.error.message);
  assert.deepEqual(found.value, { sequence: 6, height: 1234, time: TODAY + 5, amount: 12_000n });
  assert.deepEqual(queries, [`tx.acc_seq='${ADDRESS}/6'`]);
  const none = await source.feeAt(ADDRESS, 7);
  assert.deepEqual(none, { ok: true, value: null });
  const bad = await source.feeAt("not-an-address", 1);
  assert.equal(bad.ok, false);
  const b = chainFeeBudget({ comet }, { address: ADDRESS, limit: 20_000n, denom: "umec", now: () => DAY + 60_000 });
  assert.equal((await b.check({ amount: 9_000n, denom: "umec" }, 7)).ok, false, "12,000 paid at sequence 6 today plus 9,000 passes 20,000");
});

test("a fresh start knows nothing until it reads the chain; a failed read keeps it closed; a read of a spent day stays closed", async () => {
  let fail = true;
  const entries = { 0: { time: TODAY + 1, amount: 60_000n }, 1: { time: TODAY + 2, amount: 30_000n } };
  const source = {
    feeAt: async (address, sequence) => (fail ? { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true } } : history(entries).feeAt(address, sequence)),
  };
  const b = budget(source);
  assert.equal(b.hasRoomFor(1n), false, "nothing read yet");
  assert.equal(b.status().spent, null);
  const failed = await b.refresh(2);
  assert.equal(failed.ok, false);
  assert.equal(b.hasRoomFor(1n), false, "a failed read keeps it closed");
  assert.equal(b.status().refused.code, FEE_BUDGET_ERROR.unreadable);
  fail = false;
  assert.ok((await b.refresh(2)).ok);
  assert.equal(b.status().spent, "90000");
  assert.equal(b.status().refused, null);
  // The next transaction is reckoned at the larger of the reserve and today's largest fee.
  assert.equal(b.hasRoomFor(10_000n), false, "90,000 paid plus the largest fee today (60,000) would pass 100,000");
  assert.equal(budget(history({ 0: { time: TODAY + 1, amount: 20_000n } })).hasRoomFor(1n), false);
  const roomy = budget(history({ 0: { time: TODAY + 1, amount: 20_000n } }));
  assert.ok((await roomy.refresh(1)).ok);
  assert.equal(roomy.hasRoomFor(50_000n), true, "20,000 + 50,000 fits in 100,000");
  assert.equal(roomy.hasRoomFor(90_000n), false);
});
