import assert from "node:assert/strict";
import test from "node:test";

import type { LiveFeed, LiveHandlers } from "@tabai/chain";
import { ok } from "@tabai/shared";

import { IndexerService } from "../src/service.js";
import { readCursor } from "../src/store.js";
import { CONTRACTS, FakeChain } from "./fake-chain.js";
import { freshDatabase, postgresSkip } from "./pg.js";
import { ACTORS, call, DID } from "./story.js";

const skip = await postgresSkip();
if (skip !== false) console.log(`# indexer database tests skipped: ${skip}`);

const until = async (condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** A websocket feed the test drives: it can push blocks and transactions, and drop. */
class FakeSocket {
  handlers: LiveHandlers | null = null;
  opens = 0;
  refuseNext = false;
  closed = 0;

  open = async (handlers: LiveHandlers) => {
    this.opens += 1;
    if (this.refuseNext) {
      this.refuseNext = false;
      return { ok: false as const, error: { category: "UPSTREAM" as const, code: "READ_FAILED", message: "refused", retryable: true } };
    }
    this.handlers = handlers;
    const feed: LiveFeed = { contracts: [], close: () => (this.closed += 1) };
    return ok(feed);
  };

  drop(): void {
    const handlers = this.handlers;
    this.handlers = null;
    handlers?.onError(new Error("socket hang up"));
  }
}

test("the websocket wakes the loop, a drop falls back to polling and reconnects, and nothing is lost or written twice", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const socket = new FakeSocket();
  const service = new IndexerService(
    { sql, source: chain, state: chain, contracts: CONTRACTS },
    { startHeight: 101, chunkHeights: 50, confirmations: 1, pollIntervalMs: 250, livePollIntervalMs: 60_000, reconnectMs: 20, maxReconnectMs: 40 },
    socket.open,
  );
  try {
    service.start();
    await until(() => service.status.live.state === "open", "the feed to open");
    await until(() => service.status.primed, "the first tick");

    // Live: a transaction and the next block arrive over the socket; the loop wakes long before its poll.
    const [hash] = chain.block([[call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])]]);
    socket.handlers?.onTx({ contract: CONTRACTS.book, height: chain.height, hash: hash as string });
    chain.idle(1);
    socket.handlers?.onBlock({ height: chain.height, time: chain.timeAt(chain.height) });
    await until(async () => (await sql`SELECT * FROM indexer.owner`).length === 1, "the owner to be indexed");
    assert.equal(service.status.live.lastTx, hash);

    // The socket drops; blocks keep coming and are indexed by polling; the feed comes back.
    socket.refuseNext = true;
    socket.drop();
    assert.equal(service.status.live.state, "down");
    chain.block([[call(CONTRACTS.book, ["guardian_set", { did: DID, guardian: ACTORS.guardian }])]]);
    chain.idle(1);
    await until(async () => (await sql`SELECT guardian FROM indexer.owner`)[0]?.["guardian"] === ACTORS.guardian, "polling to index the missed block");
    await until(() => service.status.live.state === "open", "the feed to reopen");
    assert.ok(socket.opens >= 3);
    assert.ok(service.status.live.reconnects >= 2);

    // A transaction the socket reported but the node's search does not return yet holds the cursor.
    const [late] = chain.block([[call(CONTRACTS.book, ["frozen", { did: DID, by: ACTORS.guardian }])]]);
    const lateHeight = chain.height;
    chain.searchLagsAt.add(lateHeight);
    socket.handlers?.onTx({ contract: CONTRACTS.book, height: lateHeight, hash: late as string });
    chain.idle(1);
    socket.handlers?.onBlock({ height: chain.height, time: chain.timeAt(chain.height) });
    await until(() => service.status.lastError?.code === "INDEX_TRAILING", "the trailing index to be noticed");
    assert.ok(((await readCursor(sql)) ?? 0) < lateHeight);
    chain.searchLagsAt.clear();
    socket.handlers?.onBlock({ height: chain.height, time: chain.timeAt(chain.height) });
    await until(async () => (await sql`SELECT frozen FROM indexer.owner`)[0]?.["frozen"] === true, "the late transaction");
    assert.equal(service.status.lastError, null);

    const duplicates = await sql`SELECT height, tx_index, event_index FROM indexer.raw_event GROUP BY 1, 2, 3 HAVING count(*) > 1`;
    assert.equal(duplicates.length, 0);
    assert.equal((await sql`SELECT * FROM indexer.raw_event`).length, 3);
  } finally {
    await service.stop();
    assert.equal(service.status.live.state, "off");
    await sql.end();
  }
});

test("a tick the database fails is told apart in the status, without what the database said", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const service = new IndexerService({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 50, confirmations: 1, pollIntervalMs: 250 });
  try {
    await sql`DROP TABLE indexer.cursor`;
    assert.equal(await service.tickOnce(), null);
    assert.deepEqual(service.status.lastError, { code: "TICK_FAILED", message: "the tick failed; its cause is in the log" });
  } finally {
    await sql.end();
  }
});

test("the status reports ME Network paused while no new block arrives", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  let now = chain.timeAt(chain.height) * 1000;
  const service = new IndexerService(
    { sql, source: chain, state: chain, contracts: CONTRACTS },
    { startHeight: 101, chunkHeights: 50, confirmations: 1, pollIntervalMs: 250, stallSeconds: 60, now: () => now },
  );
  try {
    await service.tickOnce();
    assert.equal(service.status.chain, "ok");
    now += 61_000;
    await service.tickOnce();
    assert.equal(service.status.chain, "ME Network paused");
    chain.idle(1);
    await service.tickOnce();
    assert.equal(service.status.chain, "ok");
  } finally {
    await sql.end();
  }
});
