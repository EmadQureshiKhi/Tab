/**
 * The chain's time, as the book will judge a claim.
 *
 * `record_deliveries` refuses a claim issued more than 300 s before the block
 * time, or more than 60 s after it. The gateway serves before it records, so it
 * judges freshness against the chain's clock, not its own: it samples the
 * latest block's time and keeps the offset to the local clock, so `nowSeconds`
 * is synchronous and needs no read per request.
 *
 * The book judges at record time, after the service has answered, the longest
 * wait for a flush and a block or two, so the gateway accepts a claim only
 * while it will still be fresh then: {@link claimWindow} narrows the 300 s by
 * that margin.
 */

import { causeOf, err, ok, type Result } from "@tabai/shared";

/** The block clock's source: CometBFT `status`. */
export interface BlockStatusSource {
  status(): Promise<{ readonly syncInfo: { readonly latestBlockTime: { getTime(): number } } }>;
}

export interface ChainClock {
  /** The chain's time now, in whole seconds, from the last sample. */
  nowSeconds(): number;
  /** Takes a fresh sample. */
  refresh(): Promise<Result<void>>;
  /** Seconds the chain's clock runs ahead of the local one (negative when behind). */
  offsetSeconds(): number;
  /** True when the last sample found no block for {@link CHAIN_PAUSED_AFTER_SECS}: the chain has halted. */
  paused(): boolean;
}

/** No block for this long means ME Network has paused (an upgrade halt, an outage). */
export const CHAIN_PAUSED_AFTER_SECS = 120;

export function createChainClock(source: BlockStatusSource, localNowMs: () => number = Date.now): ChainClock {
  let offsetMs = 0;
  return {
    nowSeconds: () => Math.floor((localNowMs() + offsetMs) / 1000),
    offsetSeconds: () => Math.round(offsetMs / 1000),
    // Block time trails the wall clock by a block or two; far more means no
    // block has arrived. A local clock far off true time reads the same way,
    // which is as unsafe to meter on.
    paused: () => -offsetMs > CHAIN_PAUSED_AFTER_SECS * 1000,
    async refresh() {
      try {
        const status = await source.status();
        const block = status.syncInfo.latestBlockTime.getTime();
        if (!Number.isFinite(block)) return err({ category: "UPSTREAM", code: "BLOCK_TIME_UNREADABLE", message: "the latest block has no time", retryable: true });
        offsetMs = block - localNowMs();
        return ok(undefined);
      } catch (error) {
        return err({ category: "UPSTREAM", code: "BLOCK_TIME_UNREADABLE", message: `the latest block time could not be read: ${causeOf(error).message}`, retryable: true });
      }
    },
  };
}

/** The contract's claim window. */
export const CLAIM_MAX_AGE_SECS = 300;
export const CLAIM_MAX_FUTURE_SECS = 60;
/** About three ME blocks (some 5 s each) of slack beyond the flush interval. */
export const RECORD_SLACK_SECS = 15;

/** How old and how far ahead a claim may be when the gateway serves it. */
export interface ClaimWindow {
  readonly maxAgeSecs: number;
  readonly maxFutureSecs: number;
}

/**
 * The serve-time window: the book's, narrowed by everything between the check
 * and the record. `serviceMs` is the longest a service may take to answer, and
 * `holdMs` the longest the queue may hold a small batch back: without them a
 * claim near the edge would be served and then be too old to bill.
 */
export function claimWindow(flushIntervalMs: number, serviceMs = 0, holdMs = 0): ClaimWindow {
  return { maxAgeSecs: CLAIM_MAX_AGE_SECS - Math.ceil((flushIntervalMs + serviceMs + holdMs) / 1000) - RECORD_SLACK_SECS, maxFutureSecs: CLAIM_MAX_FUTURE_SECS };
}
