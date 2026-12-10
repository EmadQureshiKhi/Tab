/**
 * One tick: read the next height range from the chain and write it.
 *
 * 1. The range is `cursor + 1 ..= min(head - confirmations, cursor + chunk)`.
 *    Staying a block behind the head gives the node's transaction index time
 *    to catch up with the block, because `tx_search` can trail a fresh block.
 * 2. Each trusted contract is searched over the range on its own (bounded by
 *    height, paged to the node's total), the answers are merged by hash, and
 *    failed transactions are dropped.
 * 3. Transactions the websocket reported in the range must all be found; if
 *    one is missing the node's index is behind, and the tick writes nothing.
 * 4. Each transaction's Tab events are read from trusted emitters only, with
 *    their index in the transaction's full event list, and checked attribute by
 *    attribute; an event that fails is kept with its reason and not applied.
 * 5. The few events that need contract state get it read at their own height
 *    (the head when the node no longer holds that height, recorded as such).
 * 6. The batch is written in one transaction (see `store.ts`).
 */

import { positionedTabEvents, type PositionedTx } from "@tabai/chain";
import type { Result, TabError } from "@tabai/shared";

import { contractAddresses, type ContractSet } from "./config.js";
import type { Sql } from "./db.js";
import { decodeEvent } from "./decode.js";
import { STATEFUL_EVENTS, type Batch, type Enrichment, type RawRow } from "./rows.js";
import type { ChainSource, StateReader } from "./source.js";
import { applyBatch, DEFAULT_STREAM, readCursor, type BatchOutcome } from "./store.js";

export interface IngestOptions {
  readonly stream?: string;
  readonly startHeight: number;
  readonly chunkHeights: number;
  readonly confirmations: number;
}

export interface IngestDeps {
  readonly sql: Sql;
  readonly source: ChainSource;
  readonly state: StateReader;
  readonly contracts: ContractSet;
  /** Transactions the live feed saw, by height, that a search covering the height must find. */
  readonly expected?: ReadonlyMap<number, ReadonlySet<string>>;
}

export interface TickReport {
  readonly head: number;
  readonly headTime: number;
  readonly fromHeight: number;
  readonly toHeight: number;
  /** True when the tick reached the safe head. */
  readonly caughtUp: boolean;
  /** True when there was nothing to read. */
  readonly idle: boolean;
  readonly transactions: number;
  readonly outcome: BatchOutcome | null;
  /** The rows of this tick's range that are kept in the log but not applied, with the reason. */
  readonly problems: readonly ProblemRow[];
}

/** One event the indexer stored and could not apply. */
export interface ProblemRow {
  readonly height: number;
  readonly txIndex: number;
  readonly eventIndex: number;
  readonly txHash: string;
  readonly contract: string;
  readonly name: string;
  readonly problem: string;
}

/** A failed tick, with the reason. Nothing was written. */
export class TickFailed extends Error {
  readonly error: TabError;

  constructor(error: TabError) {
    super(error.message);
    this.name = "TickFailed";
    this.error = error;
  }
}

const must = <T>(result: Result<T>): T => {
  if (!result.ok) throw new TickFailed(result.error);
  return result.value;
};

const NEEDS_STATE = STATEFUL_EVENTS;

async function enrich(state: StateReader, name: string, attributes: Readonly<Record<string, string | null>>, height: number): Promise<Enrichment> {
  const attempt = async (at: number | undefined): Promise<Result<Enrichment>> => {
    const readAt = at ?? null;
    switch (name) {
      case "service_registered": {
        const id = attributes["service_id"] ?? "";
        const service = await state.service(id, at);
        if (!service.ok) return service;
        const prices = await state.prices(id, at);
        if (!prices.ok) return prices;
        return { ok: true, value: { readAt, service: service.value, prices: prices.value } };
      }
      case "change_queued": {
        const change = await state.pendingChange(Number(attributes["change_id"]), at);
        return change.ok ? { ok: true, value: { readAt, change: change.value } } : change;
      }
      case "round_created": {
        const round = await state.round(Number(attributes["round_id"]), at);
        return round.ok ? { ok: true, value: { readAt, round: round.value } } : round;
      }
      default: {
        const lines = await state.lines(Number(attributes["round_id"]), at);
        return lines.ok ? { ok: true, value: { readAt, lines: lines.value } } : lines;
      }
    }
  };
  const first = await attempt(height);
  if (first.ok) return first.value;
  if (first.error.code !== "HEIGHT_UNAVAILABLE") throw new TickFailed(first.error);
  return must(await attempt(undefined));
}

/** Reads the range and builds its batch. Writes nothing. */
export async function readBatch(
  deps: Omit<IngestDeps, "sql">,
  stream: string,
  fromHeight: number,
  toHeight: number,
): Promise<{ batch: Batch; transactions: number }> {
  const trusted = contractAddresses(deps.contracts);
  const byHash = new Map<string, PositionedTx>();
  for (const contract of trusted) {
    for (const tx of must(await deps.source.contractTxs(contract, fromHeight, toHeight))) byHash.set(tx.hash, tx);
  }
  for (const [height, hashes] of deps.expected ?? []) {
    if (height < fromHeight || height > toHeight) continue;
    for (const hash of hashes) {
      if (!byHash.has(hash)) {
        throw new TickFailed({
          category: "UPSTREAM",
          code: "INDEX_TRAILING",
          message: `the node's search does not yet return ${hash} at height ${height}, which the websocket reported; reading again next tick`,
          retryable: true,
        });
      }
    }
  }
  const txs = [...byHash.values()].filter((tx) => tx.code === 0).sort((a, b) => a.height - b.height || a.index - b.index);

  const located: { tx: PositionedTx; eventIndex: number; contract: string; name: string; attributes: Record<string, string | null>; problem: string | null }[] = [];
  for (const tx of txs) {
    const read = positionedTabEvents(tx.events, trusted);
    for (const { eventIndex, event } of read.events) {
      const attributes = { ...event.attributes } as Record<string, string | null>;
      const decoded = decodeEvent(event.name, attributes);
      located.push({ tx, eventIndex, contract: event.contract, name: event.name, attributes, problem: "problem" in decoded ? decoded.problem : null });
    }
    for (const problem of read.problems) {
      const raw = tx.events[problem.eventIndex];
      const attributes: Record<string, string | null> = {};
      for (const attribute of raw?.attributes ?? []) if (attribute.key !== "_contract_address") attributes[attribute.key] = attribute.value === "none" ? null : attribute.value;
      located.push({
        tx,
        eventIndex: problem.eventIndex,
        contract: problem.contract ?? "",
        name: problem.type.replace(/^wasm-tab_/, ""),
        attributes,
        problem: problem.problem,
      });
    }
  }

  const heights = [...new Set(located.map((item) => item.tx.height))].sort((a, b) => a - b);
  const blocks = new Map<number, number>();
  for (const height of heights) {
    if (blocks.has(height)) continue;
    // Contiguous heights in one read; scattered heights one at a time.
    let top = height;
    while (heights.includes(top + 1) && top + 1 - height < 20) top += 1;
    for (const [h, time] of must(await deps.source.blockTimes(height, top))) blocks.set(h, time);
  }

  const rows: RawRow[] = [];
  for (const item of located) {
    const enrichment = item.problem === null && NEEDS_STATE.has(item.name) ? await enrich(deps.state, item.name, item.attributes, item.tx.height) : null;
    const blockTime = blocks.get(item.tx.height);
    if (blockTime === undefined) throw new Error(`no block time read for height ${item.tx.height}`);
    rows.push({
      height: item.tx.height,
      txIndex: item.tx.index,
      eventIndex: item.eventIndex,
      txHash: item.tx.hash,
      blockTime,
      contract: item.contract,
      name: item.name,
      attributes: item.attributes,
      enrichment,
      problem: item.problem,
    });
  }
  rows.sort((a, b) => a.height - b.height || a.txIndex - b.txIndex || a.eventIndex - b.eventIndex);
  return { batch: { stream, fromHeight, toHeight, rows, blocks }, transactions: txs.length };
}

/** Runs one tick. Throws {@link TickFailed} (nothing written) or a store error. */
export async function runTick(deps: IngestDeps, options: IngestOptions): Promise<TickReport> {
  if (!Number.isSafeInteger(options.chunkHeights) || options.chunkHeights < 1) throw new Error(`chunkHeights must be a positive integer`);
  const stream = options.stream ?? DEFAULT_STREAM;
  const stored = await readCursor(deps.sql, stream);
  const cursor = stored ?? options.startHeight - 1;
  const head = must(await deps.source.head());
  const safeHead = head.height - options.confirmations;
  const fromHeight = cursor + 1;
  if (fromHeight > safeHead) {
    return { head: head.height, headTime: head.time, fromHeight, toHeight: cursor, caughtUp: true, idle: true, transactions: 0, outcome: null, problems: [] };
  }
  const toHeight = Math.min(safeHead, cursor + options.chunkHeights);
  const { batch, transactions } = await readBatch(deps, stream, fromHeight, toHeight);
  const outcome = await applyBatch(deps.sql, batch, stored);
  const problems = batch.rows.flatMap((row): ProblemRow[] =>
    row.problem === null ? [] : [{ height: row.height, txIndex: row.txIndex, eventIndex: row.eventIndex, txHash: row.txHash, contract: row.contract, name: row.name, problem: row.problem }],
  );
  return { head: head.height, headTime: head.time, fromHeight, toHeight, caughtUp: toHeight >= safeHead, idle: false, transactions, outcome, problems };
}
