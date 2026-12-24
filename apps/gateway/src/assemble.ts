/**
 * Puts the gateway together over a chain client and the operator's signing
 * client: the reads, the claim verifier, the chain clock, the nonce guard, the
 * serial operator sender, the delivery queue that records through it, the deny
 * list fed by the book's rejections, and the prepay verifier over the durable
 * ledger.
 *
 * `main.ts` calls it with a live `MeChainClient` and `MeSigningClient`; the
 * tests and the in-process demo call it with `@tabai/chain/testing`'s stand-in,
 * so both run exactly this wiring.
 */

import { eventsNamed, deliveryRecorded, deliveryRejected, readTabEvents, type FeeBudgetStatus, type MeChainClient, type MeSigningClient } from "@tabai/chain";
import { createMeClaimVerifier, createMePrepayVerifier } from "@trytabai/sdk";
import { ok, type MeNetwork, type Result } from "@tabai/shared";

import { createNonceGuard } from "./authorisation.js";
import { claimWindow, createChainClock, type BlockStatusSource, type ChainClock } from "./clock.js";
import type { ServiceConfig } from "./config.js";
import { createDenyList, type DenyList } from "./deny.js";
import type { DeliveryJournal } from "./journal.js";
import type { PrepayLedger } from "./ledger.js";
import type { MinuteLimiter } from "./limiter.js";
import type { Logger } from "./log.js";
import { createDeliveryQueue, type DeliveryQueue, type QueuedDelivery, type RecordedBatch, type Unrecorded } from "./queue.js";
import { createGatewayReads, type GatewayReads } from "./reads.js";
import { accountSequence, createOperatorSender, type OperatorSender } from "./sender.js";
import { createGatewayApp, SERVICE_TIMEOUT_MS, type Deliver, type GatewayFeeBudget } from "./server.js";

/** The chain reads the gateway needs: queries, transactions, accounts and block time. */
export type AssemblyChain = Pick<MeChainClient, "smartQuery" | "getTx" | "searchTxs" | "getAccount" | "config"> &
  Partial<Pick<MeChainClient, "rawQuery">> & { readonly comet: BlockStatusSource };

/** The operator's signing client: one execute at a time, through the pipeline. */
export type AssemblySigning = Pick<MeSigningClient, "executeContract" | "address">;

export interface AssembleOptions {
  readonly network: MeNetwork;
  readonly denom: string;
  readonly services: readonly ServiceConfig[];
  readonly publicUrl: string;
  readonly tabBook: string;
  readonly tabRegistry: string;
  readonly chain: AssemblyChain;
  readonly signing: AssemblySigning;
  /** The operator key's daily fee budget (mainnet); the signing client must carry its guard too. */
  readonly feeBudget?: GatewayFeeBudget & { status(): FeeBudgetStatus };
  readonly ledger?: PrepayLedger;
  /** Keeps served, unrecorded calls on disk; {@link Gateway.restore} queues what earlier processes left. */
  readonly journal?: DeliveryJournal;
  readonly flushIntervalMs: number;
  readonly flushMaxItems: number;
  readonly log: Logger;
  readonly deliver?: Deliver;
  readonly upstreamToken?: string;
  /** Calls a minute from one client address and from one agent; the server's defaults when absent. */
  readonly clientLimiter?: MinuteLimiter;
  readonly agentLimiter?: MinuteLimiter;
  /** Whether a proxy in front writes the last `X-Forwarded-For` hop. Default false. */
  readonly trustProxy?: boolean;
  /** The local clock in milliseconds; injected in tests. */
  readonly localNowMs?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface Gateway {
  readonly app: ReturnType<typeof createGatewayApp>;
  readonly queue: DeliveryQueue;
  readonly clock: ChainClock;
  readonly reads: GatewayReads;
  readonly deny: DenyList;
  readonly sender: OperatorSender;
  /** The most recent deliveries the book did not record, newest last. */
  readonly unrecorded: readonly Unrecorded[];
  /** Queues the calls an earlier process served and did not record; returns how many. Call it before serving. */
  restore(): Promise<number>;
}

/** Reads a landed `record_deliveries` transaction's events into a batch outcome. */
function batchOf(txHash: string, events: Parameters<typeof readTabEvents>[0], book: string): RecordedBatch {
  const tabEvents = readTabEvents(events, [book]).events;
  return {
    txHash,
    recorded: eventsNamed(tabEvents, "delivery_recorded").map(deliveryRecorded).map((event) => ({ index: event.index, seq: event.seq })),
    rejected: eventsNamed(tabEvents, "delivery_rejected").map(deliveryRejected).map((event) => ({ index: event.index, code: event.code, reason: event.reason })),
  };
}

/**
 * A claim figure as the book's JSON message carries it: a number, exact up to
 * 2^53 - 1. `readClaim` refuses anything larger before the work is served, so
 * reaching this with a larger value is a bug, and it throws rather than send
 * a rounded nonce the book would refuse as a bad signature.
 */
const exactNumber = (value: bigint, what: string): number => {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what} ${value.toString(10)} cannot be carried exactly as a JSON number`);
  return Number(value);
};

const wireItem = (item: QueuedDelivery) => ({
  agent: item.agent,
  service_id: item.serviceId,
  denom: item.denom,
  tool: item.tool,
  units: item.units,
  expected_unit_price: item.unitPrice.toString(10),
  issued_at: exactNumber(item.issuedAt, "issued_at"),
  nonce: exactNumber(item.nonce, "nonce"),
  delegate_pubkey: item.delegatePubkey === undefined ? null : Buffer.from(item.delegatePubkey).toString("base64"),
  signature: Buffer.from(item.signature).toString("base64"),
  // Only on a bound claim: a book before 0.6.0 refuses the field, and the server
  // takes bound claims only from a book that takes them.
  ...(item.requestHash === undefined ? {} : { request_hash: Buffer.from(item.requestHash).toString("hex") }),
});

/** The longest a small batch is held back to share its fee. */
export const MAX_HOLD_MS = 60_000;

/**
 * How long to hold a small batch, by how much of today's fee budget is gone:
 * not at all in the first quarter, then up to a minute. A trickle of single
 * calls then costs a fee a minute rather than one every flush, and what is
 * left of the budget lasts six times as long.
 */
export function holdFor(status: FeeBudgetStatus | undefined): number {
  if (status === undefined || status.spent === null) return 0;
  const used = Number((BigInt(status.spent) * 100n) / BigInt(status.limit));
  return used < 25 ? 0 : used < 50 ? MAX_HOLD_MS / 2 : MAX_HOLD_MS;
}

export function assembleGateway(options: AssembleOptions): Gateway {
  const { log, chain, signing } = options;
  const localNow = options.localNowMs ?? Date.now;
  const clock = createChainClock(chain.comet, localNow);
  const reads = createGatewayReads({ chain, book: options.tabBook, registry: options.tabRegistry, now: localNow });
  const verifier = createMeClaimVerifier({ book: reads.book, chainId: options.network.chainId, nowSeconds: clock.nowSeconds });
  const nonces = createNonceGuard((agent, serviceId) => reads.nonce(agent, serviceId));
  const deny = createDenyList(120_000, localNow);
  const sender = createOperatorSender({
    sequence: accountSequence(chain, signing.address),
    onSequenceJump: (expected, found) => log.warn("operator_sequence_jump", { expected, found, note: "the operator key signed elsewhere" }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
  const unrecorded: Unrecorded[] = [];

  const record = (items: readonly QueuedDelivery[]): Promise<Result<RecordedBatch>> =>
    sender.run(async () => {
      let hash: string | undefined;
      // Sent as the book's own JSON message so the batch is exactly what the
      // contract sees; the pipeline simulates it before signing.
      const tx = await signing.executeContract(options.tabBook, { record_deliveries: { items: items.map(wireItem) } }, [], {
        onHash: (h) => {
          hash = h;
        },
      });
      if (!tx.ok) {
        const details = tx.error.details ?? {};
        return { ok: false, error: { ...tx.error, details: { ...details, ...(hash === undefined || "txHash" in details ? {} : { txHash: hash }) } } };
      }
      return ok(batchOf(tx.value.hash, tx.value.events, options.tabBook));
    });

  const lookup = async (txHash: string): Promise<Result<RecordedBatch | null>> => {
    const found = await chain.getTx(txHash);
    if (!found.ok) return found;
    if (found.value === null || found.value.code !== 0) return ok(null);
    return ok(batchOf(found.value.hash, found.value.events, options.tabBook));
  };

  const queue = createDeliveryQueue({
    record,
    lookup,
    maxItems: options.flushMaxItems,
    flushIntervalMs: options.flushIntervalMs,
    ...(options.feeBudget === undefined ? {} : { holdMs: () => holdFor(options.feeBudget?.status()) }),
    chainNowSeconds: clock.nowSeconds,
    now: localNow,
    onRecorded: (batch, items) =>
      log.info("recorded", { tx: batch.txHash, items: items.length, recorded: batch.recorded.length, rejected: batch.rejected.length }),
    onAlreadyRecorded: (items, txHash) => log.info("already_recorded", { tx: txHash, items: items.length, note: "an earlier transaction had recorded them" }),
    ...(options.journal === undefined ? {} : { journal: options.journal }),
    onFlushFailed: (error, items) => log.warn("flush_failed", { code: error.code, items, retryable: error.retryable, message: error.message.slice(0, 200) }),
    onUnrecorded: (entries) => {
      for (const entry of entries) {
        unrecorded.push(entry);
        if (unrecorded.length > 200) unrecorded.shift();
        const denied = entry.code === null ? undefined : deny.noteRejection(entry.code, entry.reason, entry.item.agent, entry.item.did);
        if (entry.reason === "price_changed_mid_call" || entry.reason === "price_unknown" || entry.reason === "service_paused") reads.invalidatePrices(entry.item.serviceId);
        // The service delivered this and carries it: the book will not bill it.
        log.warn("delivery_unrecorded", {
          service: entry.item.serviceId,
          tool: entry.item.tool,
          agent: entry.item.agent,
          did: entry.item.did,
          amount: entry.item.amount.toString(10),
          nonce: entry.item.nonce.toString(10),
          reason: entry.reason,
          code: entry.code,
          tx: entry.txHash,
          denied: denied ?? null,
        });
      }
    },
  });

  const prepay =
    options.ledger === undefined
      ? undefined
      : {
          tabBook: options.tabBook,
          ledger: options.ledger,
          verifier: createMePrepayVerifier({ chain, book: options.tabBook, ledger: options.ledger }),
        };

  const app = createGatewayApp({
    network: options.network,
    denom: options.denom,
    services: options.services,
    publicUrl: options.publicUrl,
    reads,
    verifier,
    queue,
    clock,
    window: claimWindow(options.flushIntervalMs, SERVICE_TIMEOUT_MS, options.feeBudget === undefined ? 0 : MAX_HOLD_MS),
    nonces,
    deny,
    log,
    ...(prepay === undefined ? {} : { prepay }),
    ...(options.deliver === undefined ? {} : { deliver: options.deliver }),
    ...(options.upstreamToken === undefined ? {} : { upstreamToken: options.upstreamToken }),
    ...(options.feeBudget === undefined ? {} : { feeBudget: options.feeBudget }),
    ...(options.clientLimiter === undefined ? {} : { clientLimiter: options.clientLimiter }),
    ...(options.agentLimiter === undefined ? {} : { agentLimiter: options.agentLimiter }),
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
    operator: signing.address,
    status: () => ({
      operator: signing.address,
      nextSequence: sender.expected() ?? null,
      feeBudget: options.feeBudget?.status() ?? null,
      unrecorded: unrecorded.slice(-20).map((entry) => ({
        service: entry.item.serviceId,
        amount: entry.item.amount.toString(10),
        reason: entry.reason,
        tx: entry.txHash,
      })),
    }),
  });

  const restore = async (): Promise<number> => {
    const { journal } = options;
    if (journal === undefined || journal.found.length === 0) return 0;
    let queued = 0;
    for (const item of journal.found) {
      // Seeded from the book first: a nonce it already has was recorded before the restart, or by the
      // old process during it. Accepting the rest keeps a claim that was served from being served again.
      // A book that cannot be read just now is no reason to drop a call: it is queued, and the book decides.
      await nonces.seed(item.agent, item.serviceId);
      if (nonces.accept(item.agent, item.serviceId, item.nonce).ok) {
        queue.restore(item);
        queued += 1;
      } else {
        journal.forget([item]);
      }
    }
    log.info("restored", { found: journal.found.length, queued });
    return queued;
  };

  return { app, queue, clock, reads, deny, sender, unrecorded, restore };
}
