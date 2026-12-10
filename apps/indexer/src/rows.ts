/**
 * The raw log's row, the batch one tick writes, and the enrichment some
 * events carry.
 */

import type { TabBookContractTypes, TabRegistryContractTypes, TabRoundsContractTypes } from "@tabai/chain";

/** Where an event sits on the chain. */
export interface Position {
  readonly height: number;
  /** The transaction's index in its block. */
  readonly txIndex: number;
  /** The event's index in its transaction's full event list. */
  readonly eventIndex: number;
}

/** Contract state read at an event's height, stored with the event. */
export interface Enrichment {
  /** The height the state was read at, or `null` when the node held none and the head was read. */
  readonly readAt: number | null;
  readonly service?: TabRegistryContractTypes.ServiceInfo | null;
  readonly prices?: readonly TabRegistryContractTypes.Price[];
  readonly change?: TabRegistryContractTypes.PendingChange | null;
  readonly round?: TabRoundsContractTypes.RoundInfo | null;
  readonly lines?: TabRoundsContractTypes.LinesResponse | null;
}

/** Events whose projection needs contract state read at their height (`enrichment`). */
export const STATEFUL_EVENTS: ReadonlySet<string> = new Set(["service_registered", "change_queued", "round_created", "lines_appended"]);

/** One row of the raw log. */
export interface RawRow extends Position {
  /** Upper-case hex. */
  readonly txHash: string;
  /** Unix seconds. */
  readonly blockTime: number;
  readonly contract: string;
  /** Without the `tab_` prefix. */
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | null>>;
  readonly enrichment: Enrichment | null;
  /** Why the row is not applied, or `null`. */
  readonly problem: string | null;
}

/** Everything one tick writes: the rows of every height in `[fromHeight, toHeight]`. */
export interface Batch {
  readonly stream: string;
  readonly fromHeight: number;
  readonly toHeight: number;
  readonly rows: readonly RawRow[];
  /** Block times of the heights that hold rows. */
  readonly blocks: ReadonlyMap<number, number>;
}

export const comparePositions = (left: Position, right: Position): number =>
  left.height - right.height || left.txIndex - right.txIndex || left.eventIndex - right.eventIndex;

export const samePosition = (left: Position, right: Position): boolean => comparePositions(left, right) === 0;

/**
 * The keys a row is compared by when a range is read twice. The problem is
 * one of them: a row an earlier build could not decode and this build can
 * reads differently, so the range is replaced and the log folded again.
 */
export const rowFingerprint = (row: RawRow): string =>
  JSON.stringify([
    row.height,
    row.txIndex,
    row.eventIndex,
    row.txHash,
    row.contract,
    row.name,
    Object.entries(row.attributes).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    row.problem,
  ]);

/** Re-exported for the projections and the reads. */
export type CreditLimitResponse = TabBookContractTypes.CreditLimitResponse;
