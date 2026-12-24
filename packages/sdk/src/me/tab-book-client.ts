/**
 * The `TabBookClient` seam over ME Network, for a Service that records each
 * delivery itself (the gateway batches instead, through its own queue).
 *
 * A key can have only one transaction on its way at a time: the chain takes one
 * per account sequence. So `recordDelivery` calls wait in line, and whatever
 * arrives while one transaction is on its way goes together in the next, up to
 * 50 deliveries at once. A call on its own is sent at once.
 *
 * The book refuses a nonce below one it has seen from the same agent for the same
 * service, so an agent that makes several calls at once needs them recorded in
 * the order it signed them, whichever finishes first. An admission announces each
 * call it lets through with `expect`, and a delivery then waits for the ones
 * signed before it that are still being served, until its own claim is about to
 * run out. A shorter wait would let an agent sign a slow call first and a quick
 * one second, and have the slow one for nothing. A call still being served then
 * has had all the time it was promised, and is refused as the book would refuse it.
 *
 * Each answer is read from the book's events: a `tab_delivery_recorded` becomes the
 * receipt; a `tab_delivery_rejected` becomes the `TabError` the rejection table
 * maps its `reason` to, with `requested` and `headroom` read for
 * `limit_exceeded`. A transaction that fails outright (a wrong operator key,
 * an ME ID outage that aborts the batch) is the Service's problem, never the
 * Agent's, so it is reported `deliver-anyway`.
 *
 * A claim bound to its request (tab-book 0.6.0 on) is recorded with its hash,
 * so the book verifies the signature the agent made. Only a book whose cw2
 * version takes bound claims is sent one (read through `capabilities`, cached
 * by `createBookVersionReader`): an older book refuses the whole message for
 * the unknown field, so a bound claim there is refused to the Agent
 * (`REQUEST_HASH_UNSUPPORTED`, sign a plain claim), never recorded and never
 * delivered free. While the version cannot be read a bound claim is refused
 * the same way, retryably (`BOOK_VERSION_UNREADABLE`), rather than sent on a
 * guess. This seam does not see the request, so it cannot check that
 * the hash is this request's: a Service that wants that check compares
 * `requestHashOf(method, url, body)` with the claim's hash before serving
 * (Tab's gateway does).
 */

import { bookCapabilities, CHAIN_ERROR, type DeliveryInput, type DeliveryRecorded, type DeliveryRejected, type MeSigningClient, type RecordOutcome, type TabBook } from "@tabai/chain";
import { causeOf, ok, type Result } from "@tabai/shared";

import { tabError } from "../errors.js";
import {
  classifyDeliveryRejection,
  type DeliveryReceipt,
  type MeteredDelivery,
  type TabBookClient,
} from "../server/metering.js";
import { createBookVersionReader, type BookVersionReader } from "./book-version.js";
import { claimWireBytes } from "./claims.js";
import { NonceOrder, type CallTimes, type ClaimRef, type ExpectedCall } from "./nonce-order.js";

export interface MeTabBookClientOptions {
  /** Signs as the service's operator. */
  readonly signing: MeSigningClient;
  readonly book: Pick<TabBook, "recordDeliveries" | "agent" | "tab" | "headroom"> & Partial<Pick<TabBook, "capabilities">>;
  /**
   * What the book takes at its version. Defaults to one over `book.capabilities`
   * (a book without it, a stand-in, is taken to take no bound claims).
   */
  readonly versions?: Pick<BookVersionReader, "capabilities">;
  /**
   * How long to hold a transaction for more deliveries to join it. Default 0.
   * Every transaction costs at least the chain's minimum fee, whatever it
   * carries, so under `before-metering`, where nobody waits for it, a hold of
   * some seconds makes many small calls cheaper to record. Keep it well inside
   * the book's claim window (300 seconds today).
   */
  readonly gatherMs?: number;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

/** {@link TabBookClient} for ME, with what a server needs to stop cleanly and to stop serving on credit when it cannot record. */
export interface MeTabBookClient extends TabBookClient {
  /** Resolves once everything handed over so far is recorded or refused. Await it before the process exits. */
  drained(): Promise<void>;
  /**
   * Announces a call that may be served. Refuses a nonce this process has used,
   * and one below a call that will be recorded before this one is promised to be
   * over. Announce only a claim whose signature was checked: whatever is
   * announced holds up the agent's later calls.
   */
  expect(claim: ClaimRef, times: CallTimes): Result<ExpectedCall>;
  /** Whether a transaction could not be sent or never landed in the last minute (no money for fees, a paused chain, an unreachable node): what is served now would likely go unbilled. */
  failing(): boolean;
}

/** The most deliveries the book takes in one message. */
const MAX_BATCH = 50;
const FAILING_FOR_MS = 60_000;

/** One delivery waiting its turn. */
interface Waiting {
  readonly item: DeliveryInput & ClaimRef;
  readonly answer: (outcome: Result<ItemOutcome>) => void;
  /** Set once it must go, whatever was signed before it. */
  due: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

type ItemOutcome = { readonly txHash: string; readonly recorded?: DeliveryRecorded; readonly rejected?: DeliveryRejected };

/** The line belongs to the key on its chain: every client in this process that signs with it takes turns, whichever object it signs through. */
const lanes = new Map<string, Promise<unknown>>();
function inTurn<T>(signing: MeSigningClient, work: () => Promise<T>): Promise<T> {
  const lane = `${signing.chain?.config?.network?.chainId} ${signing.address}`;
  const mine = (lanes.get(lane) ?? Promise.resolve()).then(work, work);
  lanes.set(lane, mine.catch(() => undefined));
  return mine;
}

/** The refusal for a bound claim on a book before 0.6.0: the Agent signs a plain claim instead. */
export const requestHashUnsupported = (version: string) =>
  tabError(
    "VALIDATION",
    "REQUEST_HASH_UNSUPPORTED",
    `this service records on tab-book ${version}, which takes no claims bound to a request: sign the claim without Tab-Claim-Request-Hash`,
    { details: { disposition: "refuse-request", bookVersion: version } },
  );

/**
 * The refusal for a bound claim while the book's version cannot be read: a
 * book before 0.6.0 would fail the whole message on it, so it is not sent on
 * a guess. Retryable, and a plain claim goes through meanwhile.
 */
export const bookVersionUnreadable = (why: string) =>
  tabError(
    "UNAVAILABLE",
    "BOOK_VERSION_UNREADABLE",
    `this service could not read its tab-book's version just now, so it cannot record a claim bound to a request: call again, or sign the claim without Tab-Claim-Request-Hash (${why})`,
    { retryable: true, details: { disposition: "refuse-request" } },
  );

/** The person (DID) behind an agent, or a typed refusal. */
async function didOf(book: MeTabBookClientOptions["book"], agent: string): Promise<Result<string>> {
  const found = await book.agent(agent);
  if (!found.ok) return found;
  if (found.value === null) return { ok: false, error: classifyDeliveryRejection({ rejection: { name: "agent_unknown" } }) };
  return ok(found.value.did);
}

export function createMeTabBookClient(options: MeTabBookClientOptions): MeTabBookClient {
  const { book, signing } = options;
  const now = options.now ?? Date.now;
  const versions =
    options.versions ??
    (typeof book.capabilities === "function"
      ? createBookVersionReader({ read: () => (book.capabilities as () => ReturnType<TabBook["capabilities"]>).call(book), now })
      : { capabilities: async () => ok(bookCapabilities("0.0.0")) });

  const openAmountOf = async (delivery: MeteredDelivery): Promise<Result<bigint>> => {
    const did = await didOf(book, delivery.agent);
    if (!did.ok) return did;
    const tab = await book.tab(did.value, delivery.serviceId, delivery.asset.denom);
    if (!tab.ok) return tab;
    return ok(tab.value === null ? 0n : BigInt(tab.value.open));
  };

  // ---- the line
  const line: Waiting[] = [];
  let failedAt: number | undefined;
  let working: Promise<void> | undefined;

  /** Wakes the line when everything in it was waiting. */
  let wake: () => void = () => undefined;
  const order = new NonceOrder(() => wake());

  const mayGo = (waiting: Waiting): boolean => waiting.due || !order.waits(waiting.item);

  /** Takes the next batch: first come first served, but an agent's lowest nonce always before its higher ones. */
  const takeBatch = (): Waiting[] => {
    const batch: Waiting[] = [];
    while (batch.length < MAX_BATCH) {
      let next = line.find(mayGo);
      if (next === undefined) break;
      const { agent, serviceId } = next.item;
      for (const waiting of line) if (waiting.item.agent === agent && waiting.item.serviceId === serviceId && waiting.item.nonce < next.item.nonce) next = waiting;
      line.splice(line.indexOf(next), 1);
      clearTimeout(next.timer);
      order.sent(next.item);
      batch.push(next);
    }
    return batch;
  };

  const sendBatch = async (batch: readonly Waiting[]): Promise<void> => {
    let sent: Result<RecordOutcome>;
    try {
      sent = await book.recordDeliveries(signing, batch.map(({ item }) => item));
    } catch (error) {
      sent = { ok: false, error: tabError("CHAIN", "RECORDING_THREW", causeOf(error).message) };
    }
    if (!sent.ok) {
      // The contract refuses a whole message for one item it cannot take, a service under another
      // operator for one. Halving finds that item, so it does not cost the others their billing.
      if (sent.error.code === CHAIN_ERROR.contractError && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        await sendBatch(batch.slice(0, half));
        await sendBatch(batch.slice(half));
        return;
      }
      if (sent.error.code !== CHAIN_ERROR.contractError) failedAt = now();
      for (const { answer } of batch) answer(sent);
      return;
    }
    failedAt = undefined;
    const { recorded, rejected, tx } = sent.value;
    batch.forEach(({ answer }, index) => {
      const mine = (event: { readonly index: number }): boolean => batch.length === 1 || event.index === index;
      const done = recorded.find(mine);
      const refused = rejected.find(mine);
      answer(ok({ txHash: tx.hash, ...(done === undefined ? {} : { recorded: done }), ...(refused === undefined ? {} : { rejected: refused }) }));
    });
  };

  const work = async (): Promise<void> => {
    while (line.length > 0) {
      if (!line.some(mayGo)) {
        await new Promise<void>((resolve) => (wake = resolve));
        continue;
      }
      if (options.gatherMs !== undefined && options.gatherMs > 0) await new Promise((resolve) => setTimeout(resolve, options.gatherMs));
      // Taken when the key is free, not before: what arrives during the wait goes along.
      await inTurn(signing, async () => {
        const batch = takeBatch();
        if (batch.length > 0) await sendBatch(batch);
      });
    }
    // In the same step as the last look at the line, so nothing can join it unseen in between.
    working = undefined;
  };

  const enqueue = (item: Waiting["item"]): Promise<Result<ItemOutcome>> =>
    new Promise((answer) => {
      const waiting: Waiting = { item, answer, due: false };
      const recordBy = order.handedOver(item);
      // Set even when nothing is in its way now: a call signed before it can still arrive while it is in line.
      if (recordBy !== undefined) {
        waiting.timer = setTimeout(() => {
          waiting.due = true;
          wake();
        }, Math.max(0, recordBy * 1000 - now()));
      }
      line.push(waiting);
      wake();
      working ??= work();
    });

  const record = async (delivery: MeteredDelivery): Promise<Result<DeliveryReceipt>> => {
    const wire = claimWireBytes(delivery.claim);
    if (!wire.ok) return { ok: false, error: classifyDeliveryRejection({ rejection: { name: "signature_invalid" } }) };
    if (wire.value.requestHash !== undefined) {
      const caps = await versions.capabilities();
      if (!caps.ok) return { ok: false, error: bookVersionUnreadable(caps.error.message) };
      if (!caps.value.requestHashes) return { ok: false, error: requestHashUnsupported(caps.value.version) };
    }
    const claim: ClaimRef = { agent: delivery.agent, serviceId: delivery.serviceId, nonce: delivery.claim.nonce };
    if (order.passed(claim)) {
      return {
        ok: false,
        // Refused as the book would refuse it for its nonce: given away, a slow answer would be free to whoever signs a quick call after it.
        error: tabError("CONFLICT", "DELIVERY_OUT_OF_ORDER", "this call took longer than its claim lasts and one signed later was recorded first, so it can no longer be billed: sign a new claim, and call again", {
          details: { disposition: "refuse-request" },
        }),
      };
    }
    const outcome = await enqueue({
      agent: delivery.agent,
      serviceId: delivery.serviceId,
      denom: delivery.asset.denom,
      tool: delivery.tool,
      units: delivery.units,
      expectedUnitPrice: delivery.expectedUnitPrice,
      issuedAt: delivery.claim.issuedAt,
      nonce: delivery.claim.nonce,
      signature: wire.value.signature,
      ...(wire.value.delegatePubkey === undefined ? {} : { delegatePubkey: wire.value.delegatePubkey }),
      ...(wire.value.requestHash === undefined ? {} : { requestHash: wire.value.requestHash }),
    });
    if (!outcome.ok) {
      return {
        ok: false,
        error: tabError(outcome.error.category, outcome.error.code, `recording the delivery failed: ${outcome.error.message}`, {
          retryable: outcome.error.retryable,
          details: { ...outcome.error.details, disposition: "deliver-anyway" },
          cause: { code: outcome.error.code, message: outcome.error.message },
        }),
      };
    }

    const { txHash, recorded, rejected } = outcome.value;
    if (rejected !== undefined) {
      const values: Record<string, unknown> = { code: rejected.code };
      if (rejected.reason === "limit_exceeded") {
        values["requested"] = BigInt(delivery.units) * delivery.expectedUnitPrice;
        const did = await didOf(book, delivery.agent);
        const headroom = did.ok ? await book.headroom(did.value, delivery.asset.denom) : did;
        if (headroom.ok) values["headroom"] = BigInt(headroom.value.headroom);
      }
      return { ok: false, error: classifyDeliveryRejection({ rejection: { name: rejected.reason, values } }) };
    }

    if (recorded === undefined) {
      return {
        ok: false,
        error: tabError("CHAIN", "DELIVERY_OUTCOME_MISSING", "the transaction landed but the book reported neither a recorded nor a rejected delivery", {
          details: { disposition: "deliver-anyway", txHash },
        }),
      };
    }
    // The receipt's figures are read back from the book; none is invented. If the
    // reads fail, the delivery is still recorded, and the Service is told so with
    // the transaction hash, without a charge block.
    const tab = await book.tab(recorded.did, recorded.serviceId, recorded.denom);
    const headroom = await book.headroom(recorded.did, recorded.denom);
    if (!tab.ok || tab.value === null || !headroom.ok) {
      return {
        ok: false,
        error: tabError("UPSTREAM", "DELIVERY_RECORDED_FIGURES_UNREAD", "the delivery was recorded, but the tab and headroom after it could not be read back", {
          retryable: false,
          details: { disposition: "deliver-anyway", txHash, charged: recorded.amount.toString(10), seq: recorded.seq.toString(10) },
        }),
      };
    }
    return ok({
      charged: recorded.amount,
      openAfter: BigInt(tab.value.open),
      headroomAfter: BigInt(headroom.value.headroom),
      txHash,
      recordedAt: now(),
    });
  };

  // Kept from the moment a delivery is handed over, which is before it joins the line.
  const unfinished = new Set<Promise<unknown>>();
  return {
    recordDelivery(delivery) {
      const recording = record(delivery);
      unfinished.add(recording);
      const forget = (): void => void unfinished.delete(recording);
      recording.then(forget, forget);
      return recording;
    },
    openAmountOf,
    expect: (claim, times) => order.expect(claim, times),
    async drained() {
      while (unfinished.size > 0) await Promise.allSettled(unfinished);
    },
    failing: () => failedAt !== undefined && now() - failedAt < FAILING_FOR_MS,
  };
}
