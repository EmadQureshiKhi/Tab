/**
 * The delivery queue: every charge the gateway has served, or is serving, and
 * has not yet recorded on `tab-book`.
 *
 * ME blocks take about five seconds, so the gateway never sends one transaction
 * per call. It reserves a charge before it calls the service, turns the
 * reservation into a queued delivery once the service delivered and the journal
 * holds the call on disk (or drops it when either failed), and records the
 * queue as one `record_deliveries` every flush interval or as soon as it holds
 * `maxItems`.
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
 * - Refused whole: the book fails the whole message for one item it cannot take
 *   (a service handed to another operator, for one) and records nothing. The
 *   flush halves the batch until it has found that item, so the others are
 *   recorded at once; the item is tried again a minute later, until its claim
 *   expires. Later calls of its agent do not wait for it: once one of them is
 *   recorded the book refuses it by its nonce, and it is reported. When the
 *   book takes no item at all, none of them is to blame: everything stays
 *   queued, as after any other failure.
 * - Failed for another reason (the node, the fee, the key): the batch stays
 *   queued, and the next flush tries half as many items (down to one).
 * - Unknown (the broadcast was accepted or may have been, but the transaction
 *   was not seen in time): the batch stays queued with the hash, and the next
 *   flush looks that hash up before anything is sent again. If the first copy
 *   lands after all, the book refuses the second one's nonces, and those items
 *   count as recorded, not as refused.
 * - Restarted: what was queued, a batch on its way included, is on disk
 *   (`journal.ts`), and the next gateway queues it again and treats every item
 *   as one that may have been sent.
 * - Expired: an item whose claim the book would refuse as stale by the time it
 *   lands is dropped and reported (`CLAIM_EXPIRED_IN_QUEUE`).
 * - Refused for now: an item the book refused with a reason in
 *   {@link RETRY_REASONS} (it recorded nothing and the nonce stays unused)
 *   stays queued for up to {@link MAX_RETRIES} more flushes while it is fresh,
 *   then is reported like any rejection.
 */

import { CHAIN_ERROR } from "@tabai/chain";
import { causeOf, err, ok, type Result, type TabError } from "@tabai/shared";

import { CLAIM_MAX_AGE_SECS, RECORD_SLACK_SECS } from "./clock.js";
import { JOURNAL_RETRY_MS, type DeliveryJournal } from "./journal.js";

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
  /** Items the book refused only because an earlier copy of them had landed; `txHash` is the later copy's. */
  readonly onAlreadyRecorded?: (items: readonly QueuedDelivery[], txHash: string) => void;
  /** Keeps every served call on disk until it is recorded. Without one, a restart loses what is queued. */
  readonly journal?: Pick<DeliveryJournal, "keep" | "forget" | "working">;
}

/** What a reservation is for; the queue assigns the id and the time. */
export type DeliveryTerms = Omit<QueuedDelivery, "id" | "reservedAt">;

export interface DeliveryQueue {
  /** Holds the charge as pending while the service works. */
  reserve(terms: DeliveryTerms): QueuedDelivery;
  /**
   * The service delivered: puts the call on disk, then in the queue for the
   * next flush. The caller must not see the result before this is done. When
   * the call cannot be kept the reservation is dropped, nothing is charged, and
   * the result must not be handed out.
   */
  commit(item: QueuedDelivery): Promise<Result<void>>;
  /** Queues a call an earlier process served and the journal still holds; it goes out with the next flush. */
  restore(terms: DeliveryTerms): void;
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
  /** Whether served calls can be put on disk right now; while they cannot, the gateway takes none on credit. */
  keeping(): boolean;
  /** Records up to one batch now; the value is its last transaction. Items the book fails a whole message for stay queued and fail the flush only when nothing else was recorded. */
  flush(): Promise<Result<RecordedBatch | undefined>>;
  /** Records until nothing is queued that may go now, or a flush fails. */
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

/** The book's reason for a nonce it has already passed (code 13): for an item that may have been sent before, the sign that it was recorded then. */
export const NONCE_USED_REASON = "nonce_not_increasing";

/** Failed flushes in a row after which the gateway stops serving on credit. */
export const FAILURES_TO_STOP = 3;
/** How long after the last failed flush it stays stopped, and how long an item the book fails a message for waits for its next try. */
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

  /** How often each item was sent again after a refusal in {@link RETRY_REASONS}. */
  const retries = new Map<number, number>();
  /** Items that may be in a transaction sent before: their batch's outcome was never seen, or another process queued them. */
  const maybeSent = new Set<number>();
  /** Items the book failed a message for when they were alone in it, and when each may go again. */
  const refusedAlone = new Map<number, number>();
  /** The queue is done with these items: nothing more is known or kept about them. */
  const finish = (items: readonly QueuedDelivery[]): void => {
    for (const item of items) {
      retries.delete(item.id);
      maybeSent.delete(item.id);
      refusedAlone.delete(item.id);
    }
    options.journal?.forget(items);
  };

  /** Drops items the book would refuse as stale by the time a transaction lands. */
  const dropExpired = (): void => {
    const limit = options.chainNowSeconds() + RECORD_SLACK_SECS - CLAIM_MAX_AGE_SECS;
    const expired = queued.filter((item) => item.issuedAt < BigInt(limit));
    if (expired.length === 0) return;
    queued = queued.filter((item) => !expired.includes(item));
    finish(expired);
    report(expired.map((item) => ({ item, reason: "CLAIM_EXPIRED_IN_QUEUE", code: null, txHash: null })));
  };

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
    const refused: Unrecorded[] = [];
    const before: QueuedDelivery[] = [];
    for (const entry of batch.rejected) {
      const item = items[entry.index];
      if (item === undefined || again.has(item)) continue;
      if (entry.reason === NONCE_USED_REASON && maybeSent.has(item.id)) before.push(item);
      else refused.push({ item, reason: entry.reason, code: entry.code, txHash: batch.txHash });
    }
    finish(items.filter((item) => !again.has(item)));
    if (before.length > 0) options.onAlreadyRecorded?.(before, batch.txHash);
    report(refused);
    batchSize = maxItems;
    failures = 0;
    options.onRecorded?.(batch, items);
  };

  const countFailure = (): void => {
    failures += 1;
    lastFailureAt = now();
  };

  const failed = (error: TabError, items: number): Result<never> => {
    batchSize = Math.max(1, Math.floor(batchSize / 2));
    countFailure();
    options.onFlushFailed?.(error, items);
    return err(error);
  };

  /** Records a batch, in as many messages as it takes to leave out the items the book fails a whole message for. */
  const send = async (batch: readonly QueuedDelivery[]): Promise<Result<RecordedBatch>> => {
    const parts: (readonly QueuedDelivery[])[] = [batch];
    const alone: QueuedDelivery[] = [];
    let last: Result<RecordedBatch> | undefined;
    let refusal: Result<never> | undefined;
    for (let part = parts.shift(); part !== undefined; part = parts.shift()) {
      const items = part;
      sending = items;
      const sent = await guard(() => options.record(items));
      sending = [];
      if (sent.ok) {
        landed(sent.value, items);
        last = sent;
      } else if (sent.error.code !== CHAIN_ERROR.contractError) {
        const hash = sent.error.details?.["txHash"];
        if (sent.error.code === "TX_TIMEOUT" && typeof hash === "string") {
          unknown = { txHash: hash, items };
          for (const item of items) maybeSent.add(item.id);
        }
        // Not about an item: what is left of the batch would fail the same way, or overtake this part.
        return failed(sent.error, items.length);
      } else if (items.length > 1) {
        const half = Math.ceil(items.length / 2);
        parts.unshift(items.slice(0, half), items.slice(half));
      } else {
        alone.push(...items);
        refusal = sent;
        options.onFlushFailed?.(sent.error, 1);
      }
    }
    // That others were taken is what shows the item is to blame and not the book.
    const news = alone.some((item) => !refusedAlone.has(item.id));
    for (const item of alone) refusedAlone.set(item.id, last === undefined ? now() : now() + RETRY_AFTER_FAILURE_MS);
    if (last !== undefined) return last;
    // An item that was refused before says nothing new about whether calls can be billed.
    if (news) countFailure();
    return refusal as Result<never>;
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
        return (blocker === undefined || item.id < blocker) && (refusedAlone.get(item.id) ?? 0) <= now();
      });
    const batch = eligible.slice(0, batchSize);
    return batch.length === 0 ? ok(undefined) : send(batch);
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
    async commit(item) {
      if (!reserved.has(item.id)) return ok(undefined);
      try {
        // Still reserved while it is written, so it counts as pending and holds back later calls of its pair.
        await options.journal?.keep(item);
      } catch (error) {
        reserved.delete(item.id);
        return err({
          category: "UNAVAILABLE",
          code: "CALL_NOT_KEPT",
          message: "this gateway could not write the call down, so it does not hand out the result; nothing was charged; sign the call again shortly",
          retryable: true,
          retryAfterMs: JOURNAL_RETRY_MS,
          cause: causeOf(error),
        });
      }
      reserved.delete(item.id);
      queued.push(item);
      if (queued.length >= maxItems) void flush();
      return ok(undefined);
    },
    restore(terms) {
      // Dated as the oldest there is, so holding back a small batch does not hold back this one.
      const item: QueuedDelivery = { ...terms, id: nextId++, reservedAt: 0 };
      maybeSent.add(item.id);
      queued.push(item);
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
    keeping: () => options.journal?.working() ?? true,
    flush,
    async drain() {
      for (let round = 0; round < 100 && queued.length > 0; round += 1) {
        const result = await flush();
        if (!result.ok) return result;
        // Nothing that is left may go now.
        if (result.value === undefined) break;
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
