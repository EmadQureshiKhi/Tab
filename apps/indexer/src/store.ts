/**
 * Writing the raw log and folding it into the projections.
 *
 * {@link applyBatch} is one transaction: the cursor row is locked and checked,
 * the rows of the batch's height range are written, every new row is folded
 * into the projections in position order, and the cursor moves to the end of
 * the range. A crash leaves either all of it or none of it, so a restart
 * resumes from the cursor and writes nothing twice.
 *
 * The cursor only moves forward, so a batch normally finds its range empty.
 * When a range is read again (an operator rescans from a height) and the chain
 * reports a different set of events at any position, the range's rows are
 * replaced and every projection is folded again from the whole log: the
 * projections are reorganisation-safe at the event-position level.
 *
 * Every transaction here also brings the events feed up to date (`feed.ts`):
 * an event gets its place in the feed in the transaction that stores it, once,
 * however often its range is read or the log is folded again.
 */

import { decodeEvent, Values } from "./decode.js";
import type { Db, Sql, Tx } from "./db.js";
import { syncFeed } from "./feed.js";
import { applyEvent, PROJECTION_TABLES, type Applied } from "./project.js";
import { rowFingerprint, STATEFUL_EVENTS, type Batch, type Enrichment, type RawRow } from "./rows.js";

/** The default stream. */
export const DEFAULT_STREAM = "tab";

export interface BatchOutcome {
  /** Rows the batch added to the log. */
  readonly inserted: number;
  /** Rows applied to the projections. */
  readonly applied: number;
  /** Rows kept in the log but not applied, with a stated problem. */
  readonly problems: number;
  /** True when a changed range made the store fold the whole log again. */
  readonly rebuilt: boolean;
}

/** Thrown when the cursor moved under a batch: another writer, or a stale tick. */
export class CursorMoved extends Error {
  constructor(expected: number, found: number) {
    super(`the cursor is at ${found}, not ${expected}; another writer is indexing this stream`);
    this.name = "CursorMoved";
  }
}

interface StoredRow {
  height: number;
  tx_index: number;
  event_index: number;
  tx_hash: string;
  block_time: number;
  contract: string;
  name: string;
  attributes: Record<string, string | null>;
  enrichment: Enrichment | null;
  problem: string | null;
}

const fromStored = (row: StoredRow): RawRow => ({
  height: row.height,
  txIndex: row.tx_index,
  eventIndex: row.event_index,
  txHash: row.tx_hash,
  blockTime: row.block_time,
  contract: row.contract,
  name: row.name,
  attributes: row.attributes,
  enrichment: row.enrichment,
  problem: row.problem,
});

/** The rows of one transaction as events the projections apply; rows with a problem are left out. */
export function appliedOf(rows: readonly RawRow[]): Applied[] {
  const out: Applied[] = [];
  let group: Applied[] = [];
  let groupKey = "";
  for (const row of rows) {
    if (row.problem !== null) continue;
    const decoded = decodeEvent(row.name, row.attributes);
    if ("problem" in decoded) continue;
    const key = `${row.height}:${row.txIndex}`;
    if (key !== groupKey) {
      group = [];
      groupKey = key;
    }
    const applied: Applied = {
      height: row.height,
      txIndex: row.txIndex,
      eventIndex: row.eventIndex,
      name: decoded.event.name,
      v: new Values(decoded.event.values),
      txHash: row.txHash,
      time: row.blockTime,
      contract: row.contract,
      enrichment: row.enrichment,
      txEvents: group,
    };
    group.push(applied);
    out.push(applied);
  }
  return out;
}

async function insertRows(tx: Tx, rows: readonly RawRow[]): Promise<void> {
  for (const row of rows) {
    await tx`
      INSERT INTO indexer.raw_event (height, tx_index, event_index, tx_hash, block_time, contract, name, attributes, enrichment, problem)
      VALUES (${row.height}, ${row.txIndex}, ${row.eventIndex}, ${row.txHash}, ${row.blockTime}, ${row.contract}, ${row.name},
        ${tx.json(row.attributes as never)}, ${row.enrichment === null ? null : tx.json(row.enrichment as never)}, ${row.problem})`;
  }
}

async function applyRows(tx: Tx, rows: readonly RawRow[]): Promise<number> {
  const events = appliedOf(rows);
  for (const event of events) {
    try {
      await applyEvent(tx, event);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`applying tab_${event.name} at ${event.height}/${event.txIndex}/${event.eventIndex} failed: ${reason}`);
    }
  }
  return events.length;
}

/** Reads the stream's cursor, or `null` before the first batch. */
export async function readCursor(sql: Db, stream: string = DEFAULT_STREAM): Promise<number | null> {
  const rows = await sql<{ last_height: number }[]>`SELECT last_height FROM indexer.cursor WHERE stream = ${stream}`;
  return rows[0]?.last_height ?? null;
}

/** Moves the cursor back so the next batch reads again from `height`. Projections are untouched until then. */
export async function rewindCursor(sql: Sql, height: number, stream: string = DEFAULT_STREAM): Promise<void> {
  await sql`UPDATE indexer.cursor SET last_height = LEAST(last_height, ${Math.max(0, height - 1)}), updated_at = now() WHERE stream = ${stream}`;
}

/**
 * Writes one batch. `expectedCursor` is the cursor the batch was read against
 * (`fromHeight - 1`); `null` means the stream has never run.
 */
export async function applyBatch(sql: Sql, batch: Batch, expectedCursor: number | null): Promise<BatchOutcome> {
  if (batch.toHeight < batch.fromHeight) throw new Error(`batch range ${batch.fromHeight}..${batch.toHeight} is empty`);
  for (const row of batch.rows) {
    if (row.height < batch.fromHeight || row.height > batch.toHeight) {
      throw new Error(`a row at height ${row.height} lies outside the batch range ${batch.fromHeight}..${batch.toHeight}`);
    }
  }
  const sorted = [...batch.rows].sort((a, b) => a.height - b.height || a.txIndex - b.txIndex || a.eventIndex - b.eventIndex);
  return sql.begin(async (tx) => {
    await tx`INSERT INTO indexer.cursor (stream, last_height) VALUES (${batch.stream}, ${Math.max(0, batch.fromHeight - 1)})
      ON CONFLICT (stream) DO NOTHING`;
    const locked = await tx<{ last_height: number }[]>`SELECT last_height FROM indexer.cursor WHERE stream = ${batch.stream} FOR UPDATE`;
    const current = locked[0]?.last_height ?? 0;
    const expected = expectedCursor ?? Math.max(0, batch.fromHeight - 1);
    if (current !== expected) throw new CursorMoved(expected, current);

    for (const [height, time] of batch.blocks) {
      await tx`INSERT INTO indexer.block (height, time) VALUES (${height}, ${time}) ON CONFLICT (height) DO UPDATE SET time = EXCLUDED.time`;
    }

    const existing = (
      await tx<StoredRow[]>`SELECT * FROM indexer.raw_event WHERE height BETWEEN ${batch.fromHeight} AND ${batch.toHeight}
        ORDER BY height, tx_index, event_index`
    ).map(fromStored);
    const problems = sorted.filter((row) => row.problem !== null).length;

    if (existing.length === 0) {
      await insertRows(tx, sorted);
      // Rows landing below rows already folded (a rescan that finds what an
      // earlier read missed) must be folded in order, so the log is refolded.
      const later = sorted.length === 0 ? [] : await tx`SELECT 1 FROM indexer.raw_event WHERE height > ${batch.toHeight} LIMIT 1`;
      if (later.length > 0) {
        const applied = await foldAll(tx);
        await advance(tx, batch);
        return { inserted: sorted.length, applied, problems, rebuilt: true };
      }
      const applied = await applyRows(tx, sorted);
      await advance(tx, batch);
      return { inserted: sorted.length, applied, problems, rebuilt: false };
    }

    const before = existing.map(rowFingerprint).join("\n");
    const after = sorted.map(rowFingerprint).join("\n");
    if (before === after) {
      // The same events again: nothing to write.
      await advance(tx, batch);
      return { inserted: 0, applied: 0, problems, rebuilt: false };
    }
    await tx`DELETE FROM indexer.raw_event WHERE height BETWEEN ${batch.fromHeight} AND ${batch.toHeight}`;
    await insertRows(tx, sorted);
    const applied = await foldAll(tx);
    await advance(tx, batch);
    return { inserted: sorted.length, applied, problems, rebuilt: true };
  });
}

/** Gives the batch's new events their place in the feed and moves the cursor. */
async function advance(tx: Tx, batch: Batch): Promise<void> {
  await syncFeed(tx, { from: batch.fromHeight, to: batch.toHeight });
  await tx`UPDATE indexer.cursor SET last_height = ${batch.toHeight}, updated_at = now() WHERE stream = ${batch.stream}`;
}

/** Truncates every projection and folds the whole log again, in pages. Returns the events applied. */
async function foldAll(tx: Tx): Promise<number> {
  await tx.unsafe(`TRUNCATE ${PROJECTION_TABLES.map((table) => `indexer.${table}`).join(", ")}`);
  let applied = 0;
  let after: [number, number] = [0, -1];
  const page = 2_000;
  for (;;) {
    // Whole transactions per page, so a transaction's events see each other.
    const rows = (
      await tx<StoredRow[]>`SELECT * FROM indexer.raw_event
        WHERE (height, tx_index) > (${after[0]}, ${after[1]})
          AND (height, tx_index) IN (
            SELECT DISTINCT height, tx_index FROM indexer.raw_event WHERE (height, tx_index) > (${after[0]}, ${after[1]})
            ORDER BY height, tx_index LIMIT ${page})
        ORDER BY height, tx_index, event_index`
    ).map(fromStored);
    if (rows.length === 0) break;
    applied += await applyRows(tx, rows);
    const last = rows[rows.length - 1] as RawRow;
    after = [last.height, last.txIndex];
  }
  return applied;
}

/**
 * Folds the whole log again in one transaction. The feed is not folded: its
 * entries keep their numbers, and an event applied for the first time (a row
 * {@link redecodeProblems} cleared) is appended to it.
 */
export async function rebuild(sql: Sql): Promise<number> {
  return sql.begin(async (tx) => {
    const applied = await foldAll(tx);
    await syncFeed(tx, { from: 0, to: 0 });
    return applied;
  });
}

/**
 * Decodes again every stored row that carries a problem and was emitted by a
 * trusted contract, with this build's decoder: a row an earlier build did not
 * know is cleared (so the next fold applies it), one that still fails keeps
 * this build's reason. Rows from other emitters keep their problem whatever
 * they decode to, and so does a row whose projection needs contract state
 * read at its height that was never read (a rescan of its range reads it).
 * Returns how many rows were cleared.
 */
export async function redecodeProblems(sql: Sql, trusted: readonly string[]): Promise<number> {
  if (trusted.length === 0) return 0;
  const rows = (
    await sql<StoredRow[]>`SELECT * FROM indexer.raw_event WHERE problem IS NOT NULL AND contract = ANY(${[...trusted]})
      ORDER BY height, tx_index, event_index`
  ).map(fromStored);
  let cleared = 0;
  for (const row of rows) {
    if (STATEFUL_EVENTS.has(row.name) && row.enrichment === null) continue;
    const decoded = decodeEvent(row.name, row.attributes);
    const problem = "problem" in decoded ? decoded.problem : null;
    if (problem === row.problem) continue;
    await sql`UPDATE indexer.raw_event SET problem = ${problem}
      WHERE height = ${row.height} AND tx_index = ${row.txIndex} AND event_index = ${row.eventIndex}`;
    if (problem === null) cleared += 1;
  }
  return cleared;
}

/** Rows in the log that are not applied, newest first. */
export async function problemRows(sql: Db, limit = 20): Promise<{ count: number; latest: readonly RawRow[] }> {
  const count = await sql<{ n: number }[]>`SELECT count(*)::bigint AS n FROM indexer.raw_event WHERE problem IS NOT NULL`;
  const latest = (
    await sql<StoredRow[]>`SELECT * FROM indexer.raw_event WHERE problem IS NOT NULL ORDER BY height DESC, tx_index DESC, event_index DESC
      LIMIT ${limit}`
  ).map(fromStored);
  return { count: count[0]?.n ?? 0, latest };
}
