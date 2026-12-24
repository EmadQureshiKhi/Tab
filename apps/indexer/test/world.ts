/**
 * The world most API tests start from: the whole story (`story.ts`) played on
 * a fake chain and read into an empty database by the real ingest.
 */

import type { Sql } from "../src/db.js";
import { runTick } from "../src/ingest.js";
import type { IndexerStatus } from "../src/service.js";
import { CONTRACTS, FakeChain } from "./fake-chain.js";
import { freshDatabase } from "./pg.js";
import { playStory } from "./story.js";

/** What the service reports with the chain's head at `head`. */
export const status = (head: number): IndexerStatus => ({
  running: true,
  primed: true,
  lastHeight: null,
  head,
  headTime: null,
  lagBlocks: null,
  headAgeSeconds: 0,
  chain: "ok",
  caughtUp: true,
  ticks: 1,
  eventsInserted: 0,
  rebuilds: 0,
  consecutiveFailures: 0,
  lastError: null,
  lastTickAt: null,
  live: { state: "off", reconnects: 0, lastBlock: null, lastTx: null },
});

/** Reads every block the chain has into the database. */
export async function catchUp(sql: Sql, chain: FakeChain): Promise<void> {
  for (;;) {
    const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
    if (report.caughtUp) return;
  }
}

export async function indexed(): Promise<{ sql: Sql; chain: FakeChain; at: Record<string, number> }> {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const at = playStory(chain);
  chain.idle(2);
  await catchUp(sql, chain);
  return { sql, chain, at };
}
