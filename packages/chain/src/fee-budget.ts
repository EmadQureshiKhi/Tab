/**
 * A hard daily fee budget for one signing key, read back from the chain.
 *
 * A hosted service that signs on mainnet (the gateway's operator key, the
 * keeper's key) must never spend more than a fixed amount on fees per UTC day,
 * even across restarts, scale-to-zero and other tools using the same key.
 * Nothing local can promise that, so the spend is read from the chain itself:
 * every transaction an account signs carries its `acc_seq` (`<address>/<n>`)
 * and its `fee` in the ante handler's `tx` events, which the node indexes for
 * failed transactions too (a failed transaction still pays its fee).
 *
 * Before each transaction is signed at sequence `s`, {@link DailyFeeBudget}
 * walks back from `s - 1` through the account's earlier sequences, adds the
 * fees of those whose block time falls in the current UTC day and stops at
 * the first one from an earlier day. The sum plus the new fee must stay within
 * the limit, or the transaction is refused before it is signed. Every answer
 * is cached (a landed transaction's fee never changes), so each check reads
 * only the sequences it has not seen.
 *
 * It fails closed: a sequence the node cannot find, a fee in another denom,
 * or a read error refuses the send, with the reason.
 *
 * Wire it into `MeSigningClient` with `feeGuard: budget.guard`.
 */

import type { CometClient } from "@cosmjs/tendermint-rpc";
import { err, ok, type Result, type TabError } from "@tabai/shared";

import { chainTabError, readFailed } from "./errors.js";
import { blockTimes } from "./indexing.js";
import { withReadRetry, type RetryOptions } from "./retry.js";
import type { MeFee } from "./tx/fee.js";

/** The stable codes the budget refuses with. */
export const FEE_BUDGET_ERROR = {
  /** Today's fees plus this one would pass the limit. */
  exhausted: "FEE_BUDGET_EXHAUSTED",
  /** Today's spend could not be read, so nothing is signed. */
  unreadable: "FEE_BUDGET_UNREADABLE",
} as const;

/** One transaction the account signed, as the chain records it. */
export interface PaidFee {
  readonly sequence: number;
  readonly height: number;
  /** Block time, unix seconds. */
  readonly time: number;
  /** The fee in the budget's denom, base units. */
  readonly amount: bigint;
}

/** Where the account's past transactions are read. */
export interface FeeHistorySource {
  /** The transaction `address` signed at `sequence`, or `null` when the node has none. */
  feeAt(address: string, sequence: number): Promise<Result<PaidFee | null>>;
}

export interface DailyFeeBudgetOptions {
  readonly address: string;
  /** The most this key may pay in fees per UTC day, in base units of `denom`. */
  readonly limit: bigint;
  /** The fee denom (`umec` on ME Network). */
  readonly denom: string;
  readonly source: FeeHistorySource;
  /** Wall clock, unix milliseconds. */
  readonly now?: () => number;
  /** The most sequences one check reads back before it refuses. Default 500 (the 10,000 umec floor allows 200 a day under 0.02 MEC). */
  readonly maxLookback?: number;
  /** Called with every refusal, for the service's log. Never given a key. */
  readonly onRefuse?: (error: TabError) => void;
}

/** What the budget last knew, for a health route. */
export interface FeeBudgetStatus {
  readonly address: string;
  readonly denom: string;
  /** The UTC day, `YYYY-MM-DD`. */
  readonly day: string;
  readonly limit: string;
  /** Paid today as of the last check; `null` before the first check of the day. */
  readonly spent: string | null;
  readonly remaining: string | null;
  /** The largest fee seen today, a guide to what one more transaction costs. */
  readonly largestFee: string | null;
  /** Set when the last check refused. */
  readonly refused: { readonly code: string; readonly message: string } | null;
}

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayStartSeconds = (ms: number): number => Math.floor(ms / DAY_MS) * 86_400;

/** The budget of one key. */
export class DailyFeeBudget {
  readonly #options: DailyFeeBudgetOptions;
  readonly #now: () => number;
  readonly #paid = new Map<number, PaidFee>();
  /** The highest sequence known to lie before the start of `#floorDay`. */
  #floor: { day: string; sequence: number } | null = null;
  #status: { day: string; spent: bigint; largest: bigint; refused: TabError | null } | null = null;

  /** @throws Error when `limit` is not positive: a budget of nothing is a configuration mistake, caught where the budget is built. */
  constructor(options: DailyFeeBudgetOptions) {
    if (options.limit <= 0n) throw new Error("a fee budget needs a positive limit");
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  /** The fees paid today by the transactions signed before `sequence`. */
  async spentBefore(sequence: number): Promise<Result<{ readonly spent: bigint; readonly largest: bigint; readonly day: string }>> {
    const now = this.#now();
    const day = utcDay(now);
    const start = dayStartSeconds(now);
    const lowest = this.#floor !== null && this.#floor.day === day ? this.#floor.sequence : -1;
    const lookback = this.#options.maxLookback ?? 500;
    let spent = 0n;
    let largest = 0n;
    let read = 0;
    for (let n = sequence - 1; n > lowest; n -= 1) {
      let paid = this.#paid.get(n);
      if (paid === undefined) {
        if (read >= lookback) {
          return err(
            chainTabError("UPSTREAM", FEE_BUDGET_ERROR.unreadable, `more than ${lookback} transactions of ${this.#options.address} would need reading to know today's fees; refusing to sign`, {
              retryable: false,
            }),
          );
        }
        read += 1;
        const found = await this.#options.source.feeAt(this.#options.address, n);
        if (!found.ok) {
          return err(chainTabError("UPSTREAM", FEE_BUDGET_ERROR.unreadable, `today's fees of ${this.#options.address} could not be read: ${found.error.message}`, { retryable: true }));
        }
        if (found.value === null) {
          return err(
            chainTabError("UPSTREAM", FEE_BUDGET_ERROR.unreadable, `the node has no transaction of ${this.#options.address} at sequence ${n}, so today's fees are unknown; refusing to sign`, {
              retryable: true,
              details: { sequence: n },
            }),
          );
        }
        paid = found.value;
        this.#paid.set(n, paid);
      }
      if (paid.time < start) {
        this.#floor = { day, sequence: n };
        break;
      }
      spent += paid.amount;
      if (paid.amount > largest) largest = paid.amount;
    }
    // Sequences before the floor never count again; forget them.
    for (const key of this.#paid.keys()) if (this.#floor !== null && key < this.#floor.sequence) this.#paid.delete(key);
    return ok({ spent, largest, day });
  }

  /** Allows `fee` at `sequence` only when today's fees plus it stay within the limit. */
  async check(fee: Pick<MeFee, "amount" | "denom">, sequence: number): Promise<Result<void>> {
    const refuse = (error: TabError, day: string, spent: bigint, largest: bigint): Result<void> => {
      this.#status = { day, spent, largest, refused: error };
      this.#options.onRefuse?.(error);
      return err(error);
    };
    const day = utcDay(this.#now());
    if (fee.denom !== this.#options.denom) {
      return refuse(
        chainTabError("VALIDATION", FEE_BUDGET_ERROR.exhausted, `the fee is in ${fee.denom}; this key's budget counts ${this.#options.denom} only`, { retryable: false }),
        day,
        this.#status?.day === day ? this.#status.spent : 0n,
        this.#status?.day === day ? this.#status.largest : 0n,
      );
    }
    const today = await this.spentBefore(sequence);
    if (!today.ok) return refuse(today.error, day, this.#status?.day === day ? this.#status.spent : 0n, this.#status?.day === day ? this.#status.largest : 0n);
    const { spent, largest } = today.value;
    const after = spent + fee.amount;
    if (after > this.#options.limit) {
      return refuse(
        chainTabError(
          "UNAVAILABLE",
          FEE_BUDGET_ERROR.exhausted,
          `${this.#options.address} has paid ${spent} ${fee.denom} in fees today (UTC ${today.value.day}); this one (${fee.amount}) would pass the daily budget of ${this.#options.limit}. Nothing was signed; sending resumes after 00:00 UTC.`,
          { retryable: true, details: { spent: spent.toString(10), fee: fee.amount.toString(10), limit: this.#options.limit.toString(10), day: today.value.day } },
        ),
        today.value.day,
        spent,
        largest,
      );
    }
    // Counted as spent from here: it is about to be signed and broadcast.
    this.#status = { day: today.value.day, spent: after, largest: fee.amount > largest ? fee.amount : largest, refused: null };
    return ok(undefined);
  }

  /** For `MeSigningClient`'s `feeGuard`. */
  readonly guard = (fee: MeFee, sequence: number): Promise<Result<void>> => this.check(fee, sequence);

  /**
   * Reads today's fees again from the chain, with the account's current
   * sequence (the next one it will sign at), without allowing anything. A
   * service that refuses work while the budget is spent calls this at start
   * and then every minute or so, so a restart or a new UTC day is known.
   */
  async refresh(sequence: number): Promise<Result<void>> {
    const day = utcDay(this.#now());
    const today = await this.spentBefore(sequence);
    const known = this.#status?.day === day ? this.#status : null;
    if (!today.ok) {
      this.#status = { day, spent: known?.spent ?? 0n, largest: known?.largest ?? 0n, refused: today.error };
      return err(today.error);
    }
    this.#status = { day: today.value.day, spent: today.value.spent, largest: today.value.largest, refused: null };
    return ok(undefined);
  }

  /**
   * Whether one more transaction of about the largest fee seen today (or
   * `reserve`, when larger) would still fit, from what the last read knew.
   * It fails closed: false before today's fees have been read (a fresh start,
   * a new UTC day before the next read) and while the last read failed.
   */
  hasRoomFor(reserve: bigint): boolean {
    const status = this.#status;
    if (status === null || status.day !== utcDay(this.#now())) return false;
    if (status.refused?.code === FEE_BUDGET_ERROR.unreadable) return false;
    const next = status.largest > reserve ? status.largest : reserve;
    return status.spent + next <= this.#options.limit;
  }

  status(): FeeBudgetStatus {
    const day = utcDay(this.#now());
    const known = this.#status !== null && this.#status.day === day ? this.#status : null;
    return {
      address: this.#options.address,
      denom: this.#options.denom,
      day,
      limit: this.#options.limit.toString(10),
      spent: known === null ? null : known.spent.toString(10),
      remaining: known === null ? null : (this.#options.limit > known.spent ? this.#options.limit - known.spent : 0n).toString(10),
      largestFee: known === null ? null : known.largest.toString(10),
      refused: known?.refused === null || known?.refused === undefined ? null : { code: known.refused.code, message: known.refused.message },
    };
  }
}

/** The amount of `denom` in a coin list such as `10000umec` or `5uusdt,10000umec`. */
export function coinAmount(text: string, denom: string): bigint | null {
  let total = 0n;
  let seen = false;
  for (const part of text.split(",").map((piece) => piece.trim()).filter((piece) => piece !== "")) {
    const match = /^([0-9]+)([a-zA-Z][a-zA-Z0-9/:._-]*)$/.exec(part);
    if (match === null) return null;
    if (match[2] !== denom) return null;
    total += BigInt(match[1] as string);
    seen = true;
  }
  return seen ? total : 0n;
}

interface SearchedTx {
  readonly height: number;
  readonly result: { readonly events: readonly { readonly type: string; readonly attributes: readonly { readonly key: string; readonly value: string }[] }[] };
}

/**
 * The account's past transactions over CometBFT RPC: `tx_search` on the
 * exact `tx.acc_seq` (fast on the node, unlike a substring match), the fee
 * from the ante handler's `tx` event, and the block time.
 */
export function cometFeeHistory(comet: CometClient, denom: string, retry: RetryOptions = {}): FeeHistorySource {
  return {
    async feeAt(address, sequence) {
      if (!/^me1[02-9ac-hj-np-z]{38,58}$/.test(address) || !Number.isSafeInteger(sequence) || sequence < 0) {
        return err(chainTabError("VALIDATION", "INVALID_INPUT", `cannot look up ${address} at sequence ${sequence}`));
      }
      let found: SearchedTx | undefined;
      try {
        const answer = await withReadRetry(() => comet.txSearch({ query: `tx.acc_seq='${address}/${sequence}'`, per_page: 1, page: 1 }), retry);
        found = answer.txs[0] as SearchedTx | undefined;
      } catch (error) {
        return readFailed(`the transaction of ${address} at sequence ${sequence}`, error);
      }
      if (found === undefined) return ok(null);
      const fees = found.result.events
        .filter((event) => event.type === "tx")
        .flatMap((event) => event.attributes.filter((attribute) => attribute.key === "fee").map((attribute) => attribute.value));
      let amount = 0n;
      for (const fee of fees) {
        const parsed = coinAmount(fee, denom);
        if (parsed === null) {
          return err(chainTabError("UPSTREAM", FEE_BUDGET_ERROR.unreadable, `the fee ${fee} of ${address} at sequence ${sequence} is not in ${denom} alone`, { retryable: false }));
        }
        amount += parsed;
      }
      const times = await blockTimes(comet, found.height, found.height, retry);
      if (!times.ok) return times;
      const time = times.value.get(found.height);
      if (time === undefined) return err(chainTabError("UPSTREAM", FEE_BUDGET_ERROR.unreadable, `no block time for height ${found.height}`, { retryable: true }));
      return ok({ sequence, height: found.height, time, amount });
    },
  };
}

/** A budget over the chain client's own CometBFT connection. */
export function chainFeeBudget(
  chain: { readonly comet: CometClient },
  options: Omit<DailyFeeBudgetOptions, "source"> & { readonly retry?: RetryOptions },
): DailyFeeBudget {
  return new DailyFeeBudget({ ...options, source: cometFeeHistory(chain.comet, options.denom, options.retry) });
}
