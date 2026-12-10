/**
 * What every projection module shares: the event as a handler sees it, the
 * handler type, and the helpers more than one contract's projections use.
 */

import { isMeAddress } from "@tabai/shared";

import type { EventName, Values } from "../decode.js";
import type { Tx } from "../db.js";
import type { Enrichment, Position } from "../rows.js";

/** An event ready to apply. */
export interface Applied extends Position {
  readonly name: EventName;
  readonly v: Values;
  readonly txHash: string;
  readonly time: number;
  readonly contract: string;
  readonly enrichment: Enrichment | null;
  /** Every applicable event of the same transaction, this one included, in order. */
  readonly txEvents: readonly Applied[];
}

/** Applies one event inside the batch's transaction. */
export type Handler = (tx: Tx, e: Applied) => Promise<void>;

/** Handlers for some of the events; each contract's module exports one, and `project.ts` requires all of them together. */
export type Handlers = Partial<Record<EventName, Handler>>;

/** Records who paid whom, for "has this payer paid this address before". */
export async function recordPayment(
  tx: Tx,
  e: Applied,
  kind: "settlement" | "prepayment" | "dispute_release" | "round_payout" | "financing",
  from: string | null,
  to: string | null,
  denom: string,
  amount: string,
  line = 0,
): Promise<void> {
  if (from === null || to === null || !isMeAddress(to) || amount === "0") return;
  await tx`
    INSERT INTO indexer.payment (height, tx_index, event_index, line, tx_hash, kind, from_address, to_address, denom, amount, at)
    VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${line}, ${e.txHash}, ${kind}, ${from}, ${to}, ${denom}, ${amount}, ${e.time})
    ON CONFLICT DO NOTHING`;
}
