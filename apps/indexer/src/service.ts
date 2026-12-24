/**
 * The long-running half: the tick loop, the websocket feed around it, and the
 * status the health endpoint reports.
 *
 * The websocket is a wake-up and a view of the tip, never the record. Each new
 * block or transaction of a trusted contract wakes the loop, and the tick then
 * reads exactly the new heights with bounded searches; transactions the feed
 * reported must be found by those searches before the cursor passes them. When
 * the feed drops, the loop falls back to polling and the feed is reopened with
 * backoff; because the cursor only moves past heights the searches covered,
 * nothing the feed carried while it was down is lost.
 */

import type { BlockStamp, LiveFeed, LiveHandlers } from "@tabai/chain";
import type { Result } from "@tabai/shared";

import { runTick, TickFailed, type IngestDeps, type IngestOptions, type TickReport } from "./ingest.js";

/** Opens the websocket feed; tests hand in a fake. */
export type OpenLive = (handlers: LiveHandlers) => Promise<Result<LiveFeed>>;

export interface ServiceOptions extends IngestOptions {
  readonly pollIntervalMs: number;
  /** Where a stored event that could not be applied is reported, once, when it is written. Default: one JSON line on stderr. */
  readonly reportProblem?: (row: TickReport["problems"][number]) => void;
  /** Called after a batch wrote events. */
  readonly onEvents?: () => void;
  /** Poll interval while the feed is open (a safety net). Default ten times `pollIntervalMs`. */
  readonly livePollIntervalMs?: number;
  /** First reconnect delay; doubles to `maxReconnectMs`. */
  readonly reconnectMs?: number;
  readonly maxReconnectMs?: number;
  /** Seconds without a new block before the chain is reported paused. Default 60. */
  readonly stallSeconds?: number;
  readonly now?: () => number;
}

export type LiveState = "off" | "connecting" | "open" | "down";

/** What a probe sees. */
export interface IndexerStatus {
  readonly running: boolean;
  readonly primed: boolean;
  readonly lastHeight: number | null;
  readonly head: number | null;
  readonly headTime: number | null;
  readonly lagBlocks: number | null;
  /** Seconds since the head's block time, by this machine's clock. */
  readonly headAgeSeconds: number | null;
  /** `ME Network paused` while no block has arrived for `stallSeconds`. */
  readonly chain: "ok" | "ME Network paused" | "unknown";
  readonly caughtUp: boolean;
  readonly ticks: number;
  readonly eventsInserted: number;
  readonly rebuilds: number;
  readonly consecutiveFailures: number;
  readonly lastError: { readonly code: string; readonly message: string } | null;
  readonly lastTickAt: string | null;
  readonly live: { readonly state: LiveState; readonly reconnects: number; readonly lastBlock: number | null; readonly lastTx: string | null };
}

const reportProblemLine = (row: TickReport["problems"][number]): void => {
  process.stderr.write(`${JSON.stringify({ level: "error", event: "event_not_applied", height: row.height, tx: row.txHash, event_index: row.eventIndex, contract: row.contract, name: `tab_${row.name}`, problem: row.problem })}\n`);
};

const sleep = (ms: number, wake: { promise: Promise<void> }): Promise<void> =>
  Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.()), wake.promise]);

export class IndexerService {
  readonly #deps: IngestDeps;
  readonly #options: ServiceOptions;
  readonly #openLive: OpenLive | undefined;
  readonly #expected = new Map<number, Set<string>>();
  readonly #now: () => number;

  #running = false;
  #stopping = false;
  #primed = false;
  #ticks = 0;
  #inserted = 0;
  #rebuilds = 0;
  #failures = 0;
  #lastError: { code: string; message: string } | null = null;
  #lastTickAt: string | null = null;
  #last: TickReport | null = null;
  #head: BlockStamp | null = null;
  #headSeenAt: number | null = null;
  #liveState: LiveState = "off";
  #reconnects = 0;
  #lastLiveBlock: number | null = null;
  #lastLiveTx: string | null = null;
  #feed: LiveFeed | null = null;
  #wake: { promise: Promise<void>; resolve: () => void } = IndexerService.#signal();
  #loop: Promise<void> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: Omit<IngestDeps, "expected">, options: ServiceOptions, openLive?: OpenLive) {
    this.#deps = { ...deps, expected: this.#expected };
    this.#options = options;
    this.#openLive = openLive;
    this.#now = options.now ?? (() => Date.now());
  }

  static #signal(): { promise: Promise<void>; resolve: () => void } {
    let resolve = (): void => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  #poke(): void {
    const current = this.#wake;
    this.#wake = IndexerService.#signal();
    current.resolve();
  }

  #seeHead(head: BlockStamp): void {
    if (this.#head === null || head.height > this.#head.height) {
      this.#head = head;
      this.#headSeenAt = this.#now();
    }
  }

  get status(): IndexerStatus {
    const nowSeconds = Math.floor(this.#now() / 1000);
    const lastHeight = this.#last?.toHeight ?? null;
    const stall = this.#options.stallSeconds ?? 60;
    const sinceNewBlock = this.#headSeenAt === null ? null : (this.#now() - this.#headSeenAt) / 1000;
    const headAge = this.#head === null ? null : Math.max(0, nowSeconds - this.#head.time);
    const paused = sinceNewBlock !== null && headAge !== null && sinceNewBlock > stall && headAge > stall;
    return {
      running: this.#running,
      primed: this.#primed,
      lastHeight,
      head: this.#head?.height ?? null,
      headTime: this.#head?.time ?? null,
      lagBlocks: this.#head === null || lastHeight === null ? null : Math.max(0, this.#head.height - lastHeight),
      headAgeSeconds: headAge,
      chain: this.#head === null ? "unknown" : paused ? "ME Network paused" : "ok",
      caughtUp: this.#last?.caughtUp ?? false,
      ticks: this.#ticks,
      eventsInserted: this.#inserted,
      rebuilds: this.#rebuilds,
      consecutiveFailures: this.#failures,
      lastError: this.#lastError,
      lastTickAt: this.#lastTickAt,
      live: { state: this.#liveState, reconnects: this.#reconnects, lastBlock: this.#lastLiveBlock, lastTx: this.#lastLiveTx },
    };
  }

  /** Runs one tick and folds the outcome into the status. Never throws. */
  async tickOnce(): Promise<TickReport | null> {
    try {
      const report = await runTick(this.#deps, this.#options);
      this.#ticks += 1;
      this.#failures = 0;
      this.#lastError = null;
      this.#lastTickAt = new Date(this.#now()).toISOString();
      this.#last = report;
      this.#primed = true;
      this.#seeHead({ height: report.head, time: report.headTime });
      if (report.outcome !== null) {
        this.#inserted += report.outcome.inserted;
        if (report.outcome.rebuilt) this.#rebuilds += 1;
        // Each row kept in the log but not applied is reported once, when its range is written.
        if (report.outcome.inserted > 0) {
          for (const row of report.problems) (this.#options.reportProblem ?? reportProblemLine)(row);
          this.#options.onEvents?.();
        }
      }
      for (const height of [...this.#expected.keys()]) if (height <= report.toHeight) this.#expected.delete(height);
      return report;
    } catch (error) {
      this.#failures += 1;
      if (error instanceof TickFailed) {
        this.#lastError = { code: error.error.code, message: error.error.message };
      } else {
        // The status is public (`/health`), so what the database said goes to the log alone.
        process.stderr.write(`${JSON.stringify({ level: "error", event: "tick_failed", message: error instanceof Error ? error.message.slice(0, 500) : String(error) })}\n`);
        this.#lastError = { code: "TICK_FAILED", message: "the tick failed; its cause is in the log" };
      }
      return null;
    }
  }

  async #openFeed(): Promise<void> {
    if (this.#openLive === undefined || this.#stopping) return;
    this.#liveState = "connecting";
    const opened = await this.#openLive({
      onBlock: (block) => {
        this.#lastLiveBlock = block.height;
        this.#seeHead(block);
        this.#poke();
      },
      onTx: (tx) => {
        this.#lastLiveTx = tx.hash;
        const set = this.#expected.get(tx.height) ?? new Set<string>();
        set.add(tx.hash);
        this.#expected.set(tx.height, set);
        this.#poke();
      },
      onError: () => {
        this.#feed?.close();
        this.#feed = null;
        this.#liveState = "down";
        this.#scheduleReconnect();
        this.#poke();
      },
    });
    if (this.#stopping) {
      if (opened.ok) opened.value.close();
      return;
    }
    if (!opened.ok) {
      this.#liveState = "down";
      this.#scheduleReconnect();
      return;
    }
    this.#feed = opened.value;
    this.#liveState = "open";
  }

  #scheduleReconnect(): void {
    if (this.#stopping || this.#reconnectTimer !== null) return;
    const base = this.#options.reconnectMs ?? 1_000;
    const delay = Math.min(this.#options.maxReconnectMs ?? 30_000, base * 2 ** Math.min(this.#reconnects, 10));
    this.#reconnects += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#openFeed();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#stopping = false;
    void this.#openFeed();
    this.#loop = (async () => {
      while (!this.#stopping) {
        const wake = this.#wake;
        const report = await this.tickOnce();
        if (this.#stopping) break;
        if (report !== null && !report.caughtUp) continue;
        const interval = this.#liveState === "open" ? (this.#options.livePollIntervalMs ?? this.#options.pollIntervalMs * 10) : this.#options.pollIntervalMs;
        await sleep(interval, wake);
      }
      this.#running = false;
    })();
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#feed?.close();
    this.#feed = null;
    this.#liveState = "off";
    this.#poke();
    await this.#loop;
    this.#running = false;
  }
}
