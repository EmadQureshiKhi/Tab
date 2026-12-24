/**
 * The events feed: every applied event once, oldest first, in an order that
 * only grows, so a project that polls with the last cursor it got never misses
 * an event and never sees one twice.
 *
 * {@link syncFeed} is the only writer. It runs inside every transaction that
 * changes the raw log, takes the one row of `feed_state` for the length of
 * that transaction, and gives each applied event without an entry the next
 * numbers in chain order. The lock makes numbers appear in commit order: a
 * reader that sees number N also sees every number below it, so it can take
 * the last number as its cursor.
 *
 * An entry holds only the order and the filter keys; the event's body is read
 * from the log when it is served. The same entries are the webhooks' queue
 * (`webhooks/sender.ts`): a subscription is a position in this feed.
 */

import { txLink } from "@tabai/chain";
import { err, ok, type MeNetwork, type Result } from "@tabai/shared";

import type { Db, Sql, Tx } from "./db.js";
import { decodeEvent, EVENT_NAMES } from "./decode.js";
import { eventKeys, expandTypes, PUBLIC_EVENTS, publicBody } from "./events.js";

/**
 * How far past its cursor one read looks. A filter that matches rarely then
 * costs the same as one that matches always: the read ends at this many
 * entries, says there is more, and the next one goes on from there.
 */
export const FEED_WINDOW = 20_000;

const TYPE_ROWS = EVENT_NAMES.map((name) => {
  const keys = eventKeys(name);
  return { name, type: PUBLIC_EVENTS[name].type, service_key: keys.service, did_key: keys.did, round_key: keys.round };
});

/**
 * Appends every applied event that has no entry yet, at heights from `from`
 * up, or from the last height synced when that is lower (a build that does not
 * know the feed may have written in between). Returns how many it appended.
 */
export async function syncFeed(tx: Tx, range: { readonly from: number; readonly to: number }): Promise<number> {
  const state = (await tx<{ last_seq: number; synced_to: number }[]>`SELECT last_seq, synced_to FROM indexer.feed_state FOR UPDATE`)[0];
  if (state === undefined) throw new Error("the feed has no state row");
  const from = Math.min(range.from, state.synced_to + 1);
  const appended = await tx`
    INSERT INTO indexer.feed (seq, event_id, height, tx_index, event_index, type, service_id, did, round_id)
    SELECT ${state.last_seq}::bigint + row_number() OVER (ORDER BY r.height, r.tx_index, r.event_index),
      r.tx_hash || '-' || r.event_index, r.height, r.tx_index, r.event_index, k.type,
      -- A queued change on the registry itself has the target 'config', which is no service.
      NULLIF(r.attributes ->> k.service_key, 'config'), r.attributes ->> k.did_key, (r.attributes ->> k.round_key)::bigint
    FROM indexer.raw_event r
    JOIN jsonb_to_recordset(${tx.json(TYPE_ROWS as never)}) AS k (name text, type text, service_key text, did_key text, round_key text) ON k.name = r.name
    WHERE r.height >= ${from} AND r.problem IS NULL
      AND NOT EXISTS (SELECT 1 FROM indexer.feed f WHERE f.event_id = r.tx_hash || '-' || r.event_index)`;
  await tx`UPDATE indexer.feed_state SET last_seq = last_seq + ${appended.count}, synced_to = GREATEST(synced_to, ${range.to})`;
  return appended.count;
}

/** Gives events stored before the feed existed their entries. Idempotent; run once at start, so the first tick does not carry it. */
export async function backfillFeed(sql: Sql): Promise<number> {
  return sql.begin(async (tx) => {
    const cursor = (await tx<{ last_height: number | null }[]>`SELECT max(last_height) AS last_height FROM indexer.cursor`)[0]?.last_height ?? 0;
    return syncFeed(tx, { from: cursor + 1, to: cursor });
  });
}

// ------------------------------------------------------------------- reading

export interface FeedTip {
  readonly generation: string;
  readonly lastSeq: number;
}

export async function feedTip(sql: Db): Promise<FeedTip> {
  const row = (await sql<{ generation: string; last_seq: number }[]>`SELECT generation, last_seq FROM indexer.feed_state`)[0];
  if (row === undefined) throw new Error("the feed has no state row");
  return { generation: row.generation, lastSeq: row.last_seq };
}

const CURSOR_VERSION = "f1";

/** The cursor after entry `seq`: opaque, and good for as long as this database lives. */
export const feedCursor = (generation: string, seq: number): string => Buffer.from(`${CURSOR_VERSION}|${generation}|${seq}`, "utf8").toString("base64url");

/** Reads a cursor against the feed as it is. `latest` is the feed's end now; absent is its start. */
export function readFeedCursor(raw: string | undefined, tip: FeedTip): Result<number> {
  if (raw === undefined || raw === "") return ok(0);
  if (raw === "latest") return ok(tip.lastSeq);
  const [version, generation, seq] = Buffer.from(raw, "base64url").toString("utf8").split("|");
  if (version !== CURSOR_VERSION || generation === undefined || seq === undefined || !/^\d{1,15}$/.test(seq)) {
    return err({ category: "VALIDATION", code: "CURSOR_MALFORMED", message: "after is not a cursor of the events feed", retryable: false, details: { field: "after" } });
  }
  // Another database numbered that cursor, or this one was restored from before it.
  if (generation !== tip.generation || Number(seq) > tip.lastSeq) {
    return err({
      category: "CONFLICT",
      code: "FEED_RESET",
      message: "the feed was built again since this cursor was given; read it again without after, and skip the event ids you already have (they do not change)",
      retryable: false,
      details: { field: "after" },
    });
  }
  return ok(Number(seq));
}

/** What a reader or a subscription asks for; every part that is set must match. */
export interface FeedFilter {
  /** Types, families (`round.*`) or `*`; empty is every type. */
  readonly types: readonly string[];
  readonly service?: string | null | undefined;
  readonly did?: string | null | undefined;
  readonly round?: number | null | undefined;
}

/** An event as the feed and a webhook show it. */
export interface PublicEventView {
  readonly id: string;
  readonly type: string;
  readonly timestamp: string;
  readonly cursor: string;
  readonly chainId: string;
  readonly height: number;
  readonly txHash: string;
  readonly eventIndex: number;
  readonly contract: string;
  readonly explorer: string;
  readonly data: Record<string, unknown>;
}

export interface FeedPage {
  readonly events: readonly { readonly seq: number; readonly event: PublicEventView }[];
  /** Everything up to here was looked at. */
  readonly through: number;
  readonly hasMore: boolean;
}

/** Reads up to `size` matching events after entry `after`, looking at most {@link FEED_WINDOW} entries ahead. */
export async function readFeed(sql: Db, network: MeNetwork, tip: FeedTip, after: number, filter: FeedFilter, size: number): Promise<FeedPage> {
  const end = Math.min(tip.lastSeq, after + FEED_WINDOW);
  if (after >= end) return { events: [], through: after, hasMore: false };
  const types = expandTypes(filter.types);
  const entries = await sql<{ seq: number; event_id: string; height: number; tx_index: number; event_index: number; round_id: number | null }[]>`
    SELECT seq, event_id, height, tx_index, event_index, round_id FROM indexer.feed
    WHERE seq > ${after} AND seq <= ${end}
      AND ${types === null ? sql`true` : sql`type = ANY(${[...types]})`}
      AND ${filter.service == null ? sql`true` : sql`service_id = ${filter.service}`}
      AND ${filter.did == null ? sql`true` : sql`did = ${filter.did}`}
      AND ${filter.round == null ? sql`true` : sql`round_id = ${filter.round}`}
    ORDER BY seq LIMIT ${size + 1}`;
  const page = entries.slice(0, size);
  const last = page.at(-1);
  // Cut by the page size, the next read starts after the last event given; otherwise after everything looked at.
  const through = entries.length > size && last !== undefined ? last.seq : end;
  return { events: await render(sql, network, tip.generation, page), through, hasMore: through < tip.lastSeq };
}

async function render(
  sql: Db,
  network: MeNetwork,
  generation: string,
  entries: readonly { seq: number; event_id: string; height: number; tx_index: number; event_index: number; round_id: number | null }[],
): Promise<FeedPage["events"]> {
  if (entries.length === 0) return [];
  const rows = await sql<
    { event_id: string; name: string; attributes: Record<string, string | null>; tx_hash: string; block_time: number; contract: string }[]
  >`SELECT f.event_id, r.name, r.attributes, r.tx_hash, r.block_time, r.contract FROM indexer.feed f
    JOIN indexer.raw_event r ON r.height = f.height AND r.tx_index = f.tx_index AND r.event_index = f.event_index
      AND r.tx_hash || '-' || r.event_index = f.event_id AND r.problem IS NULL
    WHERE f.seq IN ${sql(entries.map((entry) => entry.seq))}`;
  const rounds = [...new Set(entries.flatMap((entry) => (entry.round_id === null ? [] : [entry.round_id])))];
  const denoms = new Map(
    rounds.length === 0
      ? []
      : (await sql<{ round_id: number; denom: string }[]>`SELECT round_id, denom FROM indexer.round WHERE round_id IN ${sql(rounds)}`).map((row) => [row.round_id, row.denom]),
  );
  const byId = new Map(rows.map((row) => [row.event_id, row]));
  return entries.flatMap((entry) => {
    // An entry whose event a later read of the chain did not confirm is passed over.
    const row = byId.get(entry.event_id);
    if (row === undefined) return [];
    const decoded = decodeEvent(row.name, row.attributes);
    if ("problem" in decoded) return [];
    const { name, values } = decoded.event;
    return [
      {
        seq: entry.seq,
        event: {
          id: entry.event_id,
          type: PUBLIC_EVENTS[name].type,
          timestamp: new Date(row.block_time * 1000).toISOString(),
          cursor: feedCursor(generation, entry.seq),
          chainId: network.chainId,
          height: entry.height,
          txHash: row.tx_hash,
          eventIndex: entry.event_index,
          contract: row.contract,
          explorer: txLink(network, row.tx_hash),
          data: publicBody(name, values, entry.round_id === null ? null : (denoms.get(entry.round_id) ?? null)),
        },
      },
    ];
  });
}
