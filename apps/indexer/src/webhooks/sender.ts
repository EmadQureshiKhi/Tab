/**
 * Sends the events feed to the endpoints that subscribed.
 *
 * A subscription is sent its events one at a time, in feed order: the next one
 * leaves when the last was taken. So an endpoint sees them in the order this
 * index learned of them, and one that is down holds back only itself. Each
 * success moves the subscription's position, so what was taken is not sent
 * again; a process that dies between the two sends that one event once more,
 * with the same `webhook-id`.
 *
 * A failed event is tried again with growing waits for a day, counted from the
 * first failure in a row; then the subscription is paused with the reason, and
 * keeps its place until its owner has fixed the endpoint (`test`). An endpoint
 * that answers 410 Gone is paused at once.
 *
 * Turns are short and go round by address, so a party with many endpoints, or
 * slow ones, takes no more than its share. Endpoints that were slow in their
 * last turn or are failing wait behind the ones that are neither.
 *
 * Several processes may run this at the same time: a subscription is leased to
 * one of them, and a lease nobody renews runs out. No transaction is open
 * while a request is on its way.
 *
 * `drain` works through what is due and returns; it is what a process that
 * ingests on request calls inside `POST /tick`, the only time it has the CPU.
 * It returns in its time even when a send does not, because the ingest waits
 * for it. `start` calls it on a timer, and whenever `poke` says something
 * changed.
 */

import { randomBytes } from "node:crypto";

import type { MeNetwork } from "@tabai/shared";

import type { Sql } from "../db.js";
import { feedTip, readFeed, type PublicEventView } from "../feed.js";
import { SEND_TIMEOUT_MS, type Outbound } from "./outbound.js";
import { deriveSecret, messageHeaders } from "./secret.js";
import { filterOf, versionsInForce, type Subscription } from "./store.js";

/** Waits after each failure in a row; the last one repeats. */
export const RETRY_WAITS_SECS: readonly number[] = [10, 30, 120, 600, 1_800, 3_600, 7_200, 14_400];
/** How long a run of failures may last before the subscription is paused. */
export const GIVE_UP_AFTER_SECS = 24 * 60 * 60;
const LEASE_SECS = 60;
const WORKERS = 4;
/** A turn ends after this many events or this long, whichever is first; the message under way still finishes. */
const TURN = 50;
const TURN_MS = 3_000;
/** What a drain may take past its budget: one message, and the time to write it down. */
const GRACE_MS = SEND_TIMEOUT_MS + 2_000;
/** One claim at a time, so each sees the turns given before it. */
const CLAIM_LOCK = 4_402_003;
const DEFAULT_IDLE_MS = 5_000;

export interface SenderDeps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  readonly masterKey: string;
  readonly outbound: Outbound;
  /** Unix seconds. */
  readonly now?: () => number;
  /** 0 to 1, for the waits' spread. */
  readonly random?: () => number;
  readonly report?: (event: string, detail: Record<string, unknown>) => void;
  /** For tests. */
  readonly turnMs?: number;
  readonly graceMs?: number;
}

/** Waits for `work`, but no longer than `ms`. True when the work ended. */
async function endsWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((done) => (timer = setTimeout(() => done(false), ms)));
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

const reportLine = (event: string, detail: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ level: "error", event, ...detail })}\n`);
};

export class WebhookSender {
  readonly #deps: SenderDeps;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #report: NonNullable<SenderDeps["report"]>;
  readonly #turnMs: number;
  readonly #graceMs: number;
  #running: Promise<void> | null = null;
  #stopping = false;
  #wake: (() => void) | null = null;
  #poked = false;

  constructor(deps: SenderDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.#random = deps.random ?? Math.random;
    this.#report = deps.report ?? reportLine;
    this.#turnMs = deps.turnMs ?? TURN_MS;
    this.#graceMs = deps.graceMs ?? GRACE_MS;
  }

  /** Sends what is due, for at most `budgetMs` and the message under way. Returns how many messages were taken. Never throws. */
  async drain(budgetMs = 20_000): Promise<number> {
    const until = Date.now() + budgetMs;
    let taken = 0;
    const worker = async (): Promise<void> => {
      try {
        while (Date.now() < until && !this.#stopping) {
          const lease = randomBytes(8).toString("hex");
          const row = await this.#claim(lease);
          if (row === undefined) return;
          taken += await this.#turn(row, lease, until);
        }
      } catch (error) {
        this.#report("webhook_drain_failed", { message: error instanceof Error ? error.message.slice(0, 300) : String(error) });
      }
    };
    // Whoever is still at it by then is left behind. Its lease runs out, and once another process has taken over nothing it writes counts.
    if (!(await endsWithin(Promise.all(Array.from({ length: WORKERS }, worker)), budgetMs + this.#graceMs))) {
      this.#report("webhook_drain_late", { message: `a send or a write took more than ${this.#graceMs} ms past the drain's ${budgetMs} ms` });
    }
    return taken;
  }

  start(idleMs = DEFAULT_IDLE_MS): void {
    if (this.#running !== null) return;
    this.#stopping = false;
    const loop = async (): Promise<void> => {
      while (!this.#stopping) {
        this.#poked = false;
        await this.drain();
        if (this.#stopping || this.#poked) continue;
        await new Promise<void>((done) => {
          const timer = setTimeout(done, idleMs);
          this.#wake = () => {
            clearTimeout(timer);
            done();
          };
        });
        this.#wake = null;
      }
    };
    this.#running = loop();
  }

  /** There may be something new to send. */
  poke(): void {
    this.#poked = true;
    this.#wake?.();
  }

  /** Lets the messages on their way finish, for as long as one may take, then stops. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    if (this.#running !== null) await endsWithin(this.#running, this.#graceMs);
    this.#running = null;
  }

  /** Leases the subscription whose turn it is, or none. */
  async #claim(lease: string): Promise<Subscription | undefined> {
    const at = this.#now();
    return this.#deps.sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`;
      return (
        await tx<Subscription[]>`UPDATE indexer.webhook SET lease = ${lease}, lease_until = ${at + LEASE_SECS}, last_turn = nextval('indexer.webhook_turn')
          WHERE id = (
            SELECT w.id FROM indexer.webhook w
            WHERE w.status = 'active' AND w.next_attempt_at <= ${at} AND w.lease_until <= ${at} AND w.position < (SELECT last_seq FROM indexer.feed_state)
            ORDER BY (w.slow OR w.failures > 0), (SELECT max(a.last_turn) FROM indexer.webhook a WHERE a.address = w.address), w.last_turn, w.id
            LIMIT 1 FOR UPDATE OF w SKIP LOCKED)
          RETURNING *`
      )[0];
    });
  }

  /** Sends one subscription its next events, then gives the lease back. */
  async #turn(row: Subscription, lease: string, drainEnds: number): Promise<number> {
    const { sql, network } = this.#deps;
    const until = Math.min(drainEnds, Date.now() + this.#turnMs);
    let taken = 0;
    let position = row.position;
    let looked = 0;
    // The longest a message took in this turn: more than a third of a turn is slow.
    let longest: number | null = null;
    try {
      while (looked < TURN && Date.now() < until && !this.#stopping) {
        const tip = await feedTip(sql);
        const page = await readFeed(sql, network, tip, position, filterOf(row), TURN);
        for (const { seq, event } of page.events) {
          if (Date.now() >= until || this.#stopping) return taken;
          looked += 1;
          if (await this.#worthSending(event, seq)) {
            const started = Date.now();
            const went = await this.#send(row, lease, seq, event);
            longest = Math.max(longest ?? 0, Date.now() - started);
            if (!went) return taken;
            taken += 1;
          } else if (!(await this.#moved(row.id, lease, seq))) return taken;
          position = seq;
        }
        if (page.through > position && !(await this.#moved(row.id, lease, page.through))) return taken;
        position = page.through;
        if (!page.hasMore) return taken;
      }
      return taken;
    } finally {
      await sql`UPDATE indexer.webhook SET lease = NULL, lease_until = 0 ${longest === null ? sql`` : sql`, slow = ${longest > this.#turnMs / 3}`}
        WHERE id = ${row.id} AND lease = ${lease}`;
    }
  }

  /** The book computes a limit again whenever it is asked; only one that differs from the person's last is news. */
  async #worthSending(event: PublicEventView, seq: number): Promise<boolean> {
    if (event.type !== "credit.limit_set") return true;
    const { did, denom, limit, tier } = event.data as { did: string; denom: string; limit: string; tier: string };
    const before = (
      await this.#deps.sql<{ limit: string; tier: string }[]>`SELECT r.attributes ->> 'limit' AS limit, r.attributes ->> 'tier' AS tier
        FROM indexer.feed f JOIN indexer.raw_event r ON r.height = f.height AND r.tx_index = f.tx_index AND r.event_index = f.event_index
        WHERE f.type = 'credit.limit_set' AND f.did = ${did} AND f.seq < ${seq} AND r.attributes ->> 'denom' = ${denom}
        ORDER BY f.seq DESC LIMIT 1`
    )[0];
    return before === undefined || before.limit !== limit || before.tier !== tier;
  }

  /** Moves the position past `seq` and renews the lease. False when the lease is no longer ours. */
  async #moved(id: string, lease: string, seq: number): Promise<boolean> {
    return (
      (await this.#deps.sql`UPDATE indexer.webhook SET position = ${seq}, lease_until = ${this.#now() + LEASE_SECS} WHERE id = ${id} AND lease = ${lease}`).count === 1
    );
  }

  /** Sends one event. False when it was not taken, or the lease is no longer ours. */
  async #send(row: Subscription, lease: string, seq: number, event: PublicEventView): Promise<boolean> {
    const { sql, network, masterKey, outbound } = this.#deps;
    // Read again before each message, so a subscription removed or paused, or a secret rotated, in mid-turn counts at once.
    const current = (await sql<Subscription[]>`SELECT * FROM indexer.webhook WHERE id = ${row.id} AND lease = ${lease} AND status = 'active'`)[0];
    if (current === undefined) return false;
    const at = this.#now();
    const body = JSON.stringify(event);
    const secrets = versionsInForce(current, at).map((version) => deriveSecret(masterKey, { chainId: network.chainId, id: row.id, version }));
    const sent = await outbound.post(current.url, body, messageHeaders(secrets, event.id, at, body));
    if (sent.ok) {
      const kept = await sql`UPDATE indexer.webhook SET position = ${seq}, delivered_at = ${this.#now()}, delivered_id = ${event.id}, failures = 0,
          failing_since = NULL, failure_reason = NULL, failure_event = NULL, lease_until = ${this.#now() + LEASE_SECS}
        WHERE id = ${row.id} AND lease = ${lease}`;
      return kept.count === 1;
    }
    await this.#failed(current, lease, event.id, sent.status, sent.reason);
    return false;
  }

  async #failed(row: Subscription, lease: string, eventId: string, status: number | null, reason: string): Promise<void> {
    const at = this.#now();
    const since = row.failing_since ?? at;
    const gone = status === 410;
    const paused = gone || at - since >= GIVE_UP_AFTER_SECS;
    const wait = RETRY_WAITS_SECS[Math.min(row.failures, RETRY_WAITS_SECS.length - 1)] as number;
    // A fifth either way, so endpoints that failed together do not all come back together. Never past the day.
    const next = Math.min(at + Math.max(1, Math.round(wait * (0.8 + 0.4 * this.#random()))), Math.max(at + 1, since + GIVE_UP_AFTER_SECS));
    const why = gone ? "the endpoint answered 410, which means it is gone" : `the endpoint took nothing for a day; the last time, ${reason}`;
    await this.#deps.sql`UPDATE indexer.webhook SET failures = failures + 1, failing_since = ${since}, failure_reason = ${reason}, failure_event = ${eventId},
        next_attempt_at = ${next}, status = ${paused ? "paused" : "active"}, paused_reason = ${paused ? why : null}
      WHERE id = ${row.id} AND lease = ${lease}`;
  }
}

/**
 * A tick that then sends what is due: how a process that has the CPU only
 * during `POST /tick` keeps its webhooks going. It sends after a failed tick
 * too, because a retry may be due, and the tick's own report is what it answers.
 */
export const tickThenSend =
  <T>(tick: () => Promise<T>, sender: Pick<WebhookSender, "drain"> | undefined, budgetMs?: number): (() => Promise<T>) =>
  async () => {
    const report = await tick();
    await sender?.drain(budgetMs);
    return report;
  };
