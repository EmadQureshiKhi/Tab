/**
 * The order one agent's calls to one service have to be recorded in.
 *
 * The book takes a claim only when its nonce is above the last one it recorded
 * for the same agent and service. Calls made at once arrive and finish in any
 * order, so this keeps, for each such pair, which nonces have a call, which of
 * those are still being served, and how far recording has come.
 */

import { ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";

/** How long a used nonce is kept: past the longest claim window a book can have (an hour), its claim is refused for its age. */
const KEEP_SECS = 7_200;

/** What identifies a claim for the book: it takes each once. */
export interface ClaimRef {
  readonly agent: string;
  readonly serviceId: string;
  readonly nonce: bigint;
}

/** A call that has its place in the order, and whose delivery is waited for. */
export interface ExpectedCall {
  /** The call is over; when nothing was handed over for it by now, nothing will be. */
  done(): void;
  /** The call was not served after all: its nonce is as good as new. */
  withdraw(): void;
}

interface Pair {
  /** Every nonce up to this one is on its way, recorded, or lost. */
  floor: bigint;
  /** Nonces above the floor that have a place, by whether their calls are still being served. */
  readonly calls: Map<bigint, { serving: boolean; readonly recordBy: number }>;
}

export class NonceOrder {
  readonly #pairs = new Map<string, Pair>();
  readonly #onChange: () => void;

  /** `onChange` is called when a call is over, so something may have stopped waiting for it. */
  constructor(onChange: () => void) {
    this.#onChange = onChange;
  }

  /** Gives a call its place, once: refused when its nonce is used, or below one already on its way. */
  expect(claim: ClaimRef, recordBy: number): Result<ExpectedCall> {
    const key = `${claim.agent} ${claim.serviceId}`;
    const pair = this.#pairs.get(key) ?? { floor: 0n, calls: new Map() };
    this.#pairs.set(key, pair);
    if (claim.nonce <= pair.floor || pair.calls.has(claim.nonce)) {
      return fail("AUTHORISATION", "NONCE_NOT_INCREASING", `the claim's nonce ${claim.nonce} was used, or a later one was recorded: a claim pays for one call, so sign a new one`);
    }
    for (const [nonce, old] of pair.calls) if (!old.serving && old.recordBy + KEEP_SECS < recordBy) pair.calls.delete(nonce);
    const call = { serving: true, recordBy };
    pair.calls.set(claim.nonce, call);
    return ok({
      done: () => {
        call.serving = false;
        this.#onChange();
      },
      withdraw: () => {
        if (pair.calls.get(claim.nonce) === call) pair.calls.delete(claim.nonce);
        this.#onChange();
      },
    });
  }

  /** A delivery was handed over: nothing waits for its call any more. */
  handedOver(claim: ClaimRef): void {
    const call = this.#of(claim)?.calls.get(claim.nonce);
    if (call !== undefined) call.serving = false;
  }

  /** Until when this delivery should wait for calls signed before it that are still being served, in Unix seconds; `undefined` when there are none. */
  waitsUntil(claim: ClaimRef): number | undefined {
    const pair = this.#of(claim);
    const own = pair?.calls.get(claim.nonce);
    if (pair === undefined || own === undefined) return undefined;
    for (const [nonce, call] of pair.calls) if (call.serving && nonce < claim.nonce) return own.recordBy;
    return undefined;
  }

  /** Whether a later call of the same agent was recorded first, so the book will not take this one any more. */
  passed(claim: ClaimRef): boolean {
    return claim.nonce <= (this.#of(claim)?.floor ?? 0n);
  }

  /** A delivery is on its way to the book. */
  sent(claim: ClaimRef): void {
    const pair = this.#of(claim);
    if (pair !== undefined) this.#raise(pair, claim.nonce);
  }

  #of(claim: ClaimRef): Pair | undefined {
    return this.#pairs.get(`${claim.agent} ${claim.serviceId}`);
  }

  #raise(pair: Pair, floor: bigint): void {
    if (floor <= pair.floor) return;
    pair.floor = floor;
    // What is at or below the floor is refused by the floor alone.
    for (const nonce of pair.calls.keys()) if (nonce <= floor) pair.calls.delete(nonce);
  }
}
