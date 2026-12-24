import assert from "node:assert/strict";
import test from "node:test";

import { ME_TESTNET } from "@tabai/shared";

import type { Sql } from "../src/db.js";
import { EVENT_NAMES, EVENT_SPEC } from "../src/decode.js";
import { bodyFields, eventKeys, expandTypes, isTypeFilter, PUBLIC_EVENTS, PUBLIC_TYPES } from "../src/events.js";
import { backfillFeed, FEED_WINDOW, feedCursor, feedTip, readFeed, readFeedCursor, syncFeed, type FeedFilter, type PublicEventView } from "../src/feed.js";
import { rebuild, redecodeProblems, rewindCursor } from "../src/store.js";
import { CONTRACTS, FakeChain } from "./fake-chain.js";
import { freshDatabase, postgresSkip } from "./pg.js";
import { A, call, DID, MERKLE_ROUND, playStory } from "./story.js";
import { catchUp, indexed } from "./world.js";

const skip = await postgresSkip();
const ALL: FeedFilter = { types: [] };

/** A project that polls: it keeps its cursor and everything it was ever given. */
class Poller {
  readonly seen: PublicEventView[] = [];
  readonly #sql: Sql;
  readonly #filter: FeedFilter;
  cursor: string | undefined;

  constructor(sql: Sql, filter: FeedFilter = ALL) {
    this.#sql = sql;
    this.#filter = filter;
  }

  async poll(): Promise<void> {
    for (;;) {
      const tip = await feedTip(this.#sql);
      const after = readFeedCursor(this.cursor, tip);
      if (!after.ok) throw new Error(after.error.code);
      const page = await readFeed(this.#sql, ME_TESTNET, tip, after.value, this.#filter, 7);
      this.seen.push(...page.events.map((item) => item.event));
      this.cursor = feedCursor(tip.generation, page.through);
      if (!page.hasMore) return;
    }
  }

  get ids(): string[] {
    return this.seen.map((event) => event.id);
  }
}

const logIds = async (sql: Sql): Promise<string[]> =>
  (await sql<{ id: string }[]>`SELECT tx_hash || '-' || event_index AS id FROM indexer.raw_event WHERE problem IS NULL ORDER BY height, tx_index, event_index`).map((row) => row.id);

test("every contract event has a public type, a body for every attribute and the keys it is filtered by", () => {
  for (const name of EVENT_NAMES) {
    const { type, summary } = PUBLIC_EVENTS[name];
    assert.match(type, /^[a-z]+\.[a-z_]+$/, name);
    assert.ok(summary.endsWith("."), name);
    const fields = bodyFields(name).map((field) => field.name);
    assert.equal(new Set(fields).size, fields.length, name);
    const spec = Object.keys(EVENT_SPEC[name]);
    assert.ok(fields.length >= spec.length, name);
    const keys = eventKeys(name);
    // An attribute that names a service, a person or a round is what the event is found by.
    assert.equal(keys.service, spec.includes("service_id") ? "service_id" : spec.includes("target") ? "target" : null, name);
    assert.equal(keys.round, spec.includes("round_id") ? "round_id" : null, name);
    if (spec.some((key) => key.endsWith("did"))) assert.notEqual(keys.did, null, name);
  }
  // Two kinds of seal are one type; every other event has its own.
  assert.equal(PUBLIC_TYPES.length, EVENT_NAMES.length - 1);
});

test("a type filter is a type, a family or everything", () => {
  assert.ok(["*", "round.*", "settlement.recorded"].every(isTypeFilter));
  assert.ok(!["", "round", "round.", "rounds.*", "round.nope", "*.*", "settled"].some(isTypeFilter));
  assert.equal(expandTypes([]), null);
  assert.equal(expandTypes(["round.closed", "*"]), null);
  assert.deepEqual(expandTypes(["settlement.recorded", "delivery.*"]), ["delivery.recorded", "delivery.rejected", "delivery.request_bound", "settlement.recorded"]);
});

test("the feed gives every applied event once, in chain order, with its amounts' denom beside them", { skip }, async () => {
  const { sql } = await indexed();
  try {
    const poller = new Poller(sql);
    await poller.poll();
    assert.deepEqual(poller.ids, await logIds(sql));
    assert.deepEqual([...new Set(poller.seen.map((event) => event.type))].sort(), [...PUBLIC_TYPES], "the story plays every type");
    for (const event of poller.seen) {
      const round = event.type.startsWith("round.") && Object.keys(event.data).some((key) => /amount|total|pool|returned|contribution/i.test(key));
      if (round) assert.equal(event.data["denom"], "umec", event.type);
      assert.match(event.timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    }
    const sealed = poller.seen.filter((event) => event.type === "round.sealed").map((event) => [event.data["roundId"], event.data["root"] === null]);
    assert.ok(sealed.some(([, none]) => none === true) && sealed.some(([, none]) => none === false));
    const added = poller.seen.find((event) => event.type === "agent.added");
    assert.ok(Array.isArray(added?.data["caps"]) && typeof (added.data["caps"] as { denom: string }[])[0]?.denom === "string");

    // Nothing new: the same cursor, no events.
    const before = poller.cursor;
    await poller.poll();
    assert.equal(poller.cursor, before);
  } finally {
    await sql.end();
  }
});

test("a poller misses nothing and repeats nothing across rescans, a late event, a cleared problem and rebuilds", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const at = playStory(chain);
  chain.idle(2);
  // The node's search leaves out one height the first time.
  const late = at["registered"] as number;
  chain.searchLagsAt.add(late);
  try {
    await catchUp(sql, chain);
    const poller = new Poller(sql);
    await poller.poll();
    const first = [...poller.ids];
    const missing = chain.txs.filter((tx) => tx.height === late).map((tx) => tx.hash);
    assert.ok(missing.length > 0 && !first.some((id) => missing.includes(id.slice(0, 64))));

    // Rescans that find the same events, and a rebuild, add nothing.
    await rewindCursor(sql, late + 1);
    await catchUp(sql, chain);
    await rebuild(sql);
    await poller.poll();
    assert.deepEqual(poller.ids, first);

    // The rescan that finds the late height appends its events, though they sit below everything already read.
    chain.searchLagsAt.clear();
    await rewindCursor(sql, late);
    await catchUp(sql, chain);
    await poller.poll();
    const added = poller.ids.slice(first.length);
    assert.ok(added.length > 0 && added.every((id) => missing.includes(id.slice(0, 64))));

    // A row an earlier build could not decode enters when it is cleared and folded.
    const row = (await sql`SELECT height, tx_index, event_index, tx_hash, contract, name FROM indexer.raw_event WHERE name = 'settled' LIMIT 1`)[0];
    assert.ok(row !== undefined);
    const id = `${row["tx_hash"]}-${row["event_index"]}`;
    await sql`UPDATE indexer.raw_event SET problem = 'unknown to an earlier build' WHERE tx_hash = ${row["tx_hash"]} AND event_index = ${row["event_index"]}`;
    await sql`DELETE FROM indexer.feed WHERE event_id = ${id}`;
    poller.seen.splice(poller.ids.indexOf(id), 1);
    await rebuild(sql);
    await poller.poll();
    assert.ok(!poller.ids.includes(id));
    assert.equal(await redecodeProblems(sql, Object.values(CONTRACTS)), 1);
    await rebuild(sql);
    await poller.poll();
    assert.equal(poller.ids.at(-1), id);

    // New blocks go on from there.
    chain.block([[call(CONTRACTS.book, ["limit_refreshed", { did: DID, denom: "umec", tier: "credit", limit: "5" }])]]);
    chain.idle(1);
    await catchUp(sql, chain);
    await poller.poll();
    assert.deepEqual(poller.seen.at(-1)?.data, { did: DID, denom: "umec", tier: "credit", limit: "5" });

    assert.equal(new Set(poller.ids).size, poller.ids.length, "an event was given twice");
    assert.deepEqual([...poller.ids].sort(), (await logIds(sql)).sort(), "an event was missed");
  } finally {
    await sql.end();
  }
});

test("events another build stored without the feed are appended by the next batch, or at start", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const poller = new Poller(sql);
    await poller.poll();
    const known = poller.ids.length;
    // As a build that does not know the feed would leave it: events in the log, no entries, synced_to behind.
    const { synced_to: synced } = (await sql<{ synced_to: number }[]>`SELECT synced_to FROM indexer.feed_state`)[0] as { synced_to: number };
    const write = async () => {
      const hash = chain.block([[call(CONTRACTS.book, ["unfrozen", { did: DID }])]])[0] as string;
      chain.idle(1);
      const tx = chain.txs.at(-1);
      const index = tx?.events.findIndex((event) => event.type.startsWith("wasm-tab_")) as number;
      await sql`INSERT INTO indexer.raw_event (height, tx_index, event_index, tx_hash, block_time, contract, name, attributes)
        VALUES (${tx?.height as number}, 0, ${index}, ${hash}, 1, ${CONTRACTS.book}, 'unfrozen', ${sql.json({ did: DID })})`;
      await sql`UPDATE indexer.cursor SET last_height = ${tx?.height as number}`;
      return `${hash}-${index}`;
    };
    const one = await write();
    await poller.poll();
    assert.equal(poller.ids.length, known);
    assert.equal(await backfillFeed(sql), 1);
    assert.equal(await backfillFeed(sql), 0);
    await poller.poll();
    assert.deepEqual(poller.ids.slice(known), [one]);

    const two = await write();
    chain.idle(2);
    await catchUp(sql, chain);
    await poller.poll();
    assert.deepEqual(poller.ids.slice(known), [one, two]);
    assert.ok(synced < ((await sql<{ synced_to: number }[]>`SELECT synced_to FROM indexer.feed_state`)[0]?.synced_to ?? 0));
  } finally {
    await sql.end();
  }
});

test("an entry appears only with everything numbered before it", { skip }, async () => {
  const { sql } = await indexed();
  try {
    const before = await feedTip(sql);
    const add = (n: number) => sql`INSERT INTO indexer.raw_event (height, tx_index, event_index, tx_hash, block_time, contract, name, attributes)
      VALUES (${10_000 + n}, 0, 0, ${String(n).padStart(64, "F")}, 1, ${CONTRACTS.book}, 'unfrozen', ${sql.json({ did: DID })})`;
    await add(1);
    let release = (): void => {};
    const held = new Promise<void>((done) => (release = done));
    let numbered = (): void => {};
    const first = new Promise<void>((done) => (numbered = done));
    const slow = sql.begin(async (tx) => {
      await syncFeed(tx, { from: 10_000, to: 10_001 });
      numbered();
      await held;
    });
    await first;
    // A second writer waits for the first; no reader sees either yet.
    await add(2);
    const fast = sql.begin((tx) => syncFeed(tx, { from: 10_000, to: 10_002 }));
    await new Promise((done) => setTimeout(done, 50));
    assert.equal((await feedTip(sql)).lastSeq, before.lastSeq);
    release();
    await slow;
    assert.equal(await fast, 1);
    const page = await readFeed(sql, ME_TESTNET, await feedTip(sql), before.lastSeq, ALL, 10);
    assert.deepEqual(page.events.map((item) => item.seq), [before.lastSeq + 1, before.lastSeq + 2]);
  } finally {
    await sql.end();
  }
});

test("filters compose, and a rare filter costs a bounded read", { skip }, async () => {
  const { sql } = await indexed();
  try {
    const by = async (filter: FeedFilter) => {
      const poller = new Poller(sql, filter);
      await poller.poll();
      return poller.seen;
    };
    const all = await by(ALL);
    const service = await by({ types: ["settlement.recorded"], service: A });
    assert.ok(service.length > 0 && service.every((event) => event.type === "settlement.recorded" && event.data["serviceId"] === A));
    const round = await by({ types: ["round.*"], round: MERKLE_ROUND });
    assert.ok(round.length > 0 && round.every((event) => event.data["roundId"] === MERKLE_ROUND));
    assert.equal((await by({ types: [], did: DID })).length, all.filter((event) => Object.values(event.data).includes(DID)).length);
    // A change to a service is found by the service, and one to the registry's own config by none.
    assert.ok((await by({ types: ["change.queued"], service: A })).length > 0);
    assert.equal((await by({ types: [], service: "config" })).length, 0);

    // Past the window: an empty page that says there is more, then the event.
    await sql`UPDATE indexer.feed_state SET last_seq = last_seq + ${FEED_WINDOW}`;
    const tip = await feedTip(sql);
    const real = tip.lastSeq - FEED_WINDOW;
    await sql`UPDATE indexer.feed SET seq = ${tip.lastSeq} WHERE seq = ${real}`;
    const empty = await readFeed(sql, ME_TESTNET, tip, real - 1, ALL, 10);
    assert.deepEqual([empty.events.length, empty.through, empty.hasMore], [0, real - 1 + FEED_WINDOW, true]);
    const rest = await readFeed(sql, ME_TESTNET, tip, empty.through, ALL, 10);
    assert.deepEqual([rest.events.length, rest.hasMore], [1, false]);
  } finally {
    await sql.end();
  }
});

test("a cursor is refused when it is malformed or from another numbering", { skip }, async () => {
  const sql = await freshDatabase();
  try {
    const tip = { ...(await feedTip(sql)), lastSeq: 10 };
    const read = (raw: string | undefined) => {
      const result = readFeedCursor(raw, tip);
      return result.ok ? result.value : result.error.code;
    };
    assert.equal(read(undefined), 0);
    assert.equal(read("latest"), 10);
    assert.equal(read(feedCursor(tip.generation, 4)), 4);
    assert.equal(read("nonsense"), "CURSOR_MALFORMED");
    assert.equal(read(Buffer.from(`f1|${tip.generation}|-4`).toString("base64url")), "CURSOR_MALFORMED");
    assert.equal(read(feedCursor("another", 4)), "FEED_RESET");
    // Restored from a backup older than the cursor.
    assert.equal(read(feedCursor(tip.generation, 11)), "FEED_RESET");
  } finally {
    await sql.end();
  }
});
