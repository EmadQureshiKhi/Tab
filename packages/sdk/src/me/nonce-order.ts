/**
 * The order one agent's calls to one service have to be recorded in.
 *
 * The book takes a claim only when its nonce is above the last one it recorded
 * for the same agent and service. Calls made at once arrive and finish in any
 * order, so this keeps, for each such pair, which nonces have a call, which of
 * those are still being served, and how far recording has come.
 *
 * A delivery waits for the calls signed before it, but only until its own claim
 * is about to run out; then it goes, and the book takes none of the earlier ones
 * any more. So a call gets a place only when no later one can go before it had its
 * time: otherwise an agent could date its claims so that the dear calls are passed
 * by a cheap one while they are being served.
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

/** When a call has to be done, in Unix seconds. */
export interface CallTimes {
  /** Its claim has to be on its way by now, or the book may not take it. */
  readonly recordBy: number;
  /** The call is promised to be recorded if it is over by now. */
  readonly finishBy: number;
}

/** A call that has its place in the order, and whose delivery is waited for. */
export interface ExpectedCall {
  /** The call is over; when nothing was handed over for it by now, nothing will be. */
  done(): void;
  /** Nobody waits for the call's answer any more, so no later call waits for it either. What it still hands over is recorded, unless a later one was by then. */
  left(): void;
  /** The call was not served after all: its nonce is as good as new. */
  withdraw(): void;
}

interface Call {
  readonly recordBy: number;
  state: "serving" | "left" | "in line" | "over";
}

interface Pair {
  /** Every nonce up to this one is on its way, recorded, or lost. */
  floor: bigint;
  /** The calls above the floor that have a place, by nonce. */
  readonly calls: Map<bigint, Call>;
}

export class NonceOrder {
  readonly #pairs = new Map<string, Pair>();
  readonly #onChange: () => void;

  /** `onChange` is called when a call is over, so something may have stopped waiting for it. */
  constructor(onChange: () => void) {
    this.#onChange = onChange;
  }

  /** Gives a call its place, once: refused when its nonce is used, or when a later one is, or soon will be, on its way. */
  expect(claim: ClaimRef, { recordBy, finishBy }: CallTimes): Result<ExpectedCall> {
    const key = `${claim.agent} ${claim.serviceId}`;
    const pair = this.#pairs.get(key) ?? { floor: 0n, calls: new Map<bigint, Call>() };
    this.#pairs.set(key, pair);
    if (claim.nonce <= pair.floor || pair.calls.has(claim.nonce)) {
      return fail("AUTHORISATION", "NONCE_NOT_INCREASING", `the claim's nonce ${claim.nonce} was used, or a later one was recorded: a claim pays for one call, so sign a new one`);
    }
    for (const [nonce, other] of pair.calls) {
      if (other.state !== "serving" && other.recordBy + KEEP_SECS < recordBy) pair.calls.delete(nonce);
      else if (other.state !== "over" && nonce > claim.nonce && other.recordBy < finishBy) {
        return fail("AUTHORISATION", "NONCE_NOT_INCREASING", `the claim's nonce ${claim.nonce} is below that of a call this agent signed a while ago, which is recorded before this one could be: sign a new claim, with a nonce above every one used`);
      }
    }
    const call: Call = { state: "serving", recordBy };
    pair.calls.set(claim.nonce, call);
    return ok({
      done: () => {
        call.state = "over";
        this.#onChange();
      },
      left: () => {
        if (call.state === "serving") call.state = "left";
        this.#onChange();
      },
      withdraw: () => {
        if (pair.calls.get(claim.nonce) === call) pair.calls.delete(claim.nonce);
        this.#onChange();
      },
    });
  }

  /** A delivery was handed over: nothing waits for its call any more. Returns by when it has to be on its way; `undefined` when it has no place. */
  handedOver(claim: ClaimRef): number | undefined {
    const call = this.#of(claim)?.calls.get(claim.nonce);
    if (call === undefined) return undefined;
    call.state = "in line";
    return call.recordBy;
  }

  /** Whether a call signed before this one is still being served. */
  waits(claim: ClaimRef): boolean {
    const pair = this.#of(claim);
    if (pair?.calls.has(claim.nonce) !== true) return false;
    for (const [nonce, call] of pair.calls) if (call.state === "serving" && nonce < claim.nonce) return true;
    return false;
  }

  /** Whether a later call of the same agent was recorded first, so the book will not take this one any more. */
  passed(claim: ClaimRef): boolean {
    return claim.nonce <= (this.#of(claim)?.floor ?? 0n);
  }

  /** A delivery is on its way to the book. */
  sent(claim: ClaimRef): void {
    const pair = this.#of(claim);
    if (pair === undefined || claim.nonce <= pair.floor) return;
    pair.floor = claim.nonce;
    // What is at or below the floor is refused by the floor alone.
    for (const nonce of pair.calls.keys()) if (nonce <= pair.floor) pair.calls.delete(nonce);
  }

  #of(claim: ClaimRef): Pair | undefined {
    return this.#pairs.get(`${claim.agent} ${claim.serviceId}`);
  }
}
