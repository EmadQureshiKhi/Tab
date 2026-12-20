/**
 * The delivery queue: every charge the gateway has served, or is serving, and
 * has not yet recorded on `tab-book`.
 *
 * ME blocks take about five seconds, so the gateway never sends one transaction
 * per call. It reserves a charge before it calls the service, turns the
 * reservation into a queued delivery once the service delivered (or drops it
 * when the service failed), and records the queue as one `record_deliveries`
 * every flush interval or as soon as it holds `maxItems`.
 *
 * Reservations and queued items both count as pending, so the gateway's own
 * view of a person's headroom, an agent's cap and an authorisation is always
 * "the chain's figure minus what I have promised and not yet recorded", and
 * concurrent calls cannot oversell any of them.
 *
 * ## What a flush does with each outcome
 *
 * - Landed: recorded items leave the queue; items the book rejected leave it
 *   too and are reported through `onUnrecorded` (the service carries them,
 *   bounded by one flush).
 * - Failed: the batch stays queued, and the next flush tries half as many items
 *   (down to one), so one bad item cannot hold the rest forever.
 * - Unknown (the broadcast was accepted or may have been, but the transaction
 *   was not seen in time): the batch stays queued with the hash, and the next
 *   flush looks that hash up before anything is sent again. A delivery is
 *   never sent twice blindly; and if it were, its nonce would make the book
 *   refuse the second copy.
 * - Restarted: what was queued is on disk (`journal.ts`), and the next gateway
 *   queues it again.
 * - Expired: an item whose claim the book would refuse as stale by the time it
 *   lands is dropped and reported (`CLAIM_EXPIRED_IN_QUEUE`).
 * - Refused for now: an item the book refused with a reason in
 *   {@link RETRY_REASONS} (it recorded nothing and the nonce stays unused)
 *   stays queued for up to {@link MAX_RETRIES} more flushes while it is fresh,
 *   then is reported like any rejection.
 */

import { causeOf, err, ok, type Result, type TabError } from "@tabai/shared";

import { CLAIM_MAX_AGE_SECS, RECORD_SLACK_SECS } from "./clock.js";

/** One charge, from reservation to record. */
export interface QueuedDelivery {
  readonly id: number;
  readonly agent: string;
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly tool: string;
  readonly units: number;
  readonly unitPrice: bigint;
  readonly amount: bigint;
  readonly issuedAt: bigint;
  readonly nonce: bigint;
  /** 64 bytes. */
  readonly signature: Uint8Array;
  /** 33 bytes, when a delegate signed. */
  readonly delegatePubkey?: Uint8Array;
  /** 32 bytes, when the claim is bound to its request (tab-book 0.6.0 on). */
  readonly requestHash?: Uint8Array;
  readonly reservedAt: number;
}

/** What the book did with one batch, by index into the batch. */
export interface RecordedBatch {
  readonly txHash: string;
  readonly recorded: readonly { readonly index: number; readonly seq: bigint }[];
  readonly rejected: readonly { readonly index: number; readonly code: number; readonly reason: string }[];
}

/** Sends one `record_deliveries`. A `TX_TIMEOUT` error must carry `details.txHash`. */
export type RecordDeliveries = (items: readonly QueuedDelivery[]) => Promise<Result<RecordedBatch>>;

/** Looks a sent batch up by hash: the outcome once it is in a block, `null` while it is not. */
export type LookupBatch = (txHash: string, items: readonly QueuedDelivery[]) => Promise<Result<RecordedBatch | null>>;

/** An item the book will not record, and why. */
export interface Unrecorded {
  readonly item: QueuedDelivery;
  /** The reject reason (`agent_revoked`, ...) or `CLAIM_EXPIRED_IN_QUEUE`. */
  readonly reason: string;
  readonly code: number | null;
  readonly txHash: string | null;
}

export interface DeliveryQueueOptions {
  readonly record: RecordDeliveries;
  readonly lookup?: LookupBatch;
  /** Flush once this many items are queued; never more per transaction. At most 50. */
  readonly maxItems: number;
  readonly flushIntervalMs: number;
  /**
   * How long the timer may hold a batch smaller than `maxItems` back, in
   * milliseconds, so more calls share its fee; asked at every tick. Zero (the
   * default) flushes whatever is queued.
   */
  readonly holdMs?: () => number;
  /** The chain's time in seconds, for dropping claims that would land stale. */
  readonly chainNowSeconds: () => number;
  readonly now?: () => number;
  readonly onUnrecorded?: (items: readonly Unrecorded[]) => void;
  readonly onRecorded?: (batch: RecordedBatch, items: readonly QueuedDelivery[]) => void;
  readonly onFlushFailed?: (error: TabError, items: number) => void;
  /** Every queued delivery, each time the queue gains or loses one: what the journal keeps on disk. */
  readonly onQueued?: (items: readonly QueuedDelivery[]) => void;
}

/** What a reservation is for; the queue assigns the id and the time. */
export type DeliveryTerms = Omit<QueuedDelivery, "id" | "reservedAt">;

export interface DeliveryQueue {
  /** Holds the charge as pending while the service works. */
  reserve(terms: DeliveryTerms): QueuedDelivery;
  /** The service delivered: queue the charge for the next flush. */
  commit(item: QueuedDelivery): void;
  /** The service failed: nothing is charged. */
  release(item: QueuedDelivery): void;
  /** Base units pending (reserved or queued) that match. */
  pending(match: (item: QueuedDelivery) => boolean): bigint;
  /**
   * Queued items in a `record_deliveries` that has been sent and is not yet
   * confirmed (or whose outcome is unknown). The chain may already count them,
   * so the server asks the book whether each one's nonce has landed.
   */
  inFlight(match: (item: QueuedDelivery) => boolean): readonly QueuedDelivery[];
  /** Queued items, waiting to be recorded. */
  size(): number;
  /**
   * Whether recording is failing right now: {@link FAILURES_TO_STOP} flushes in
   * a row failed, the last within {@link RETRY_AFTER_FAILURE_MS}. The gateway
   * takes no call on credit meanwhile, because it could not bill it. Once that
   * time passes with no success, calls are let in again to try.
   */
  failing(): boolean;
  /** Records up to one batch now. */
  flush(): Promise<Result<RecordedBatch | undefined>>;
  /** Records until nothing is queued or a flush fails. */
  drain(): Promise<Result<void>>;
  start(): void;
  stop(): void;
}

/**
 * Reject reasons after which an item is sent again: tab-book 0.6.0 refuses
 * only that person's items when it cannot read their ME ID (code 24), and
 * nothing of theirs was recorded.
 */
export const RETRY_REASONS: ReadonlySet<string> = new Set(["owner_me_id_unreadable"]);
/** How many more flushes such an item gets. */
export const MAX_RETRIES = 2;

/** Failed flushes in a row after which the gateway stops serving on credit. */
export const FAILURES_TO_STOP = 3;
/** How long after the last failed flush it stays stopped. */
export const RETRY_AFTER_FAILURE_MS = 60_000;

export function createDeliveryQueue(options: DeliveryQueueOptions): DeliveryQueue {
  const now = options.now ?? Date.now;
  const maxItems = Math.max(1, Math.min(50, options.maxItems));
  const reserved = new Map<number, QueuedDelivery>();
  let queued: QueuedDelivery[] = [];
  let nextId = 1;
  let batchSize = maxItems;
  let unknown: { readonly txHash: string; readonly items: readonly QueuedDelivery[] } | undefined;
  let sending: readonly QueuedDelivery[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let failures = 0;
  let lastFailureAt = 0;
  let flushing: Promise<unknown> = Promise.resolve();

  /** Whether the timer should flush now: something is queued, and its oldest call has waited as long as it may be held. */
  const due = (): boolean => queued.length > 0 && now() - Math.min(...queued.map((item) => item.reservedAt)) >= (options.holdMs?.() ?? 0);

  const report = (items: readonly Unrecorded[]): void => {
    if (items.length > 0) options.onUnrecorded?.(items);
  };

  /** Drops items the book would refuse as stale by the time a transaction lands. */
  const dropExpired = (): void => {
    const limit = options.chainNowSeconds() + RECORD_SLACK_SECS - CLAIM_MAX_AGE_SECS;
    const expired = queued.filter((item) => item.issuedAt < BigInt(limit));
    if (expired.length === 0) return;
    queued = queued.filter((item) => !expired.includes(item));
    options.onQueued?.(queued);
    report(expired.map((item) => ({ item, reason: "CLAIM_EXPIRED_IN_QUEUE", code: null, txHash: null })));
  };

  const retries = new Map<number, number>();
  /** Applies a landed batch: drops every item from the queue, reports rejections, keeps those to send again. */
  const landed = (batch: RecordedBatch, items: readonly QueuedDelivery[]): void => {
    const again = new Set<QueuedDelivery>();
    for (const entry of batch.rejected) {
      const item = items[entry.index];
      if (item === undefined || !RETRY_REASONS.has(entry.reason)) continue;
      const tries = retries.get(item.id) ?? 0;
      if (tries >= MAX_RETRIES) continue;
      retries.set(item.id, tries + 1);
      again.add(item);
    }
    queued = queued.filter((item) => !items.includes(item) || again.has(item));
    for (const item of items) if (!again.has(item)) retries.delete(item.id);
    options.onQueued?.(queued);
    report(
      batch.rejected
        .filter((entry) => items[entry.index] !== undefined && !again.has(items[entry.index] as QueuedDelivery))
        .map((entry) => ({ item: items[entry.index] as QueuedDelivery, reason: entry.reason, code: entry.code, txHash: batch.txHash })),
    );
    batchSize = maxItems;
    failures = 0;
    options.onRecorded?.(batch, items);
  };

  const failed = (error: TabError, items: number): Result<never> => {
    batchSize = Math.max(1, Math.floor(batchSize / 2));
    failures += 1;
    lastFailureAt = now();
    options.onFlushFailed?.(error, items);
    return err(error);
  };

  const flushOnce = async (): Promise<Result<RecordedBatch | undefined>> => {
    if (unknown !== undefined && options.lookup !== undefined) {
      const pendingTx = unknown;
      const found = await guard(() => options.lookup!(pendingTx.txHash, pendingTx.items));
      if (!found.ok) return failed(found.error, pendingTx.items.length);
      unknown = undefined;
      if (found.value !== null) {
        landed(found.value, pendingTx.items);
        return ok(found.value);
      }
      // Not in a block: it was dropped, so the items go out again. Their nonces
      // keep the book from recording any of them twice.
    }
    unknown = undefined;
    dropExpired();
    // The book wants each (agent, service)'s nonces rising within and across
    // batches. Reservation ids follow the order nonces were accepted in, so a
    // batch goes out in id order, and an item waits while an earlier
    // reservation of the same pair is still being served.
    const earliestReserved = new Map<string, number>();
    for (const item of reserved.values()) {
      const key = `${item.agent} ${item.serviceId}`;
      const known = earliestReserved.get(key);
      if (known === undefined || item.id < known) earliestReserved.set(key, item.id);
    }
    const eligible = [...queued]
      .sort((a, b) => a.id - b.id)
      .filter((item) => {
        const blocker = earliestReserved.get(`${item.agent} ${item.serviceId}`);
        return blocker === undefined || item.id < blocker;
      });
    const batch = eligible.slice(0, batchSize);
    if (batch.length === 0) return ok(undefined);
    sending = batch;
    const sent = await guard(() => options.record(batch));
    sending = [];
    if (!sent.ok) {
      const hash = sent.error.details?.["txHash"];
      if (sent.error.code === "TX_TIMEOUT" && typeof hash === "string") unknown = { txHash: hash, items: batch };
      return failed(sent.error, batch.length);
    }
    landed(sent.value, batch);
    return ok(sent.value);
  };

  const flush = (): Promise<Result<RecordedBatch | undefined>> => {
    const run = flushing.then(flushOnce, flushOnce);
    flushing = run.catch(() => undefined);
    return run;
  };

  return {
    reserve(terms) {
      const item: QueuedDelivery = { ...terms, id: nextId++, reservedAt: now() };
      reserved.set(item.id, item);
      return item;
    },
    commit(item) {
      if (!reserved.delete(item.id)) return;
      queued.push(item);
      options.onQueued?.(queued);
      if (queued.length >= maxItems) void flush();
    },
    release(item) {
      reserved.delete(item.id);
    },
    inFlight(match) {
      return [...sending, ...(unknown?.items ?? [])].filter((item) => queued.includes(item) && match(item));
    },
    pending(match) {
      let total = 0n;
      for (const item of reserved.values()) if (match(item)) total += item.amount;
      for (const item of queued) if (match(item)) total += item.amount;
      return total;
    },
    size: () => queued.length,
    failing: () => failures >= FAILURES_TO_STOP && now() - lastFailureAt < RETRY_AFTER_FAILURE_MS,
    flush,
    async drain() {
      for (let round = 0; round < 100 && queued.length > 0; round += 1) {
        const result = await flush();
        if (!result.ok) return result;
      }
      return ok(undefined);
    },
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        if (unknown !== undefined || due()) void flush();
      }, options.flushIntervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}

/** Runs a seam, turning a throw into a retryable `CHAIN` error. */
async function guard<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await fn();
  } catch (error) {
    return err({ category: "CHAIN", code: "RECORD_DELIVERIES_FAILED", message: causeOf(error).message, retryable: true });
  }
}
