/**
 * Sending from one key: one transaction at a time, simulated first, broadcast
 * once, and never sent again blindly.
 *
 * - Every send is queued behind the previous one, so the account sequence is
 *   read fresh for each and two sends never race for one sequence number. The
 *   sequence before and after each landed send is recorded.
 * - A broadcast whose outcome is unknown (`TX_TIMEOUT`: sent, not seen in a
 *   block in time) is held as pending, and every other send waits while it is.
 *   The next {@link Sender.resolvePending} looks it up by hash (when the
 *   failure carried one); it is cleared when it is found, when the account's
 *   sequence has moved past it (another transaction took its slot, so it can
 *   never land), or when it has been missing for the hold time with the
 *   sequence unchanged (the mempool dropped it). The action it carried is then
 *   judged again from chain state, never re-sent as it was.
 */

import type { Result, TabError } from "@tabai/shared";

import type { OnBehalf, Sent, TxPort } from "./chain.js";

export interface PendingTx {
  /** The broadcast's hash, or `null` when the timeout reported none: then only the sequence and the hold time can clear it. */
  readonly hash: string | null;
  readonly what: string;
  /** The account sequence it was signed with. */
  readonly sequence: number;
  /** Unix milliseconds when it was broadcast. */
  readonly since: number;
}

export type SendOutcome =
  | { readonly kind: "sent"; readonly tx: Sent; readonly sequence: number }
  | { readonly kind: "refused"; readonly error: TabError }
  | { readonly kind: "pending"; readonly pending: PendingTx }
  | { readonly kind: "held"; readonly pending: PendingTx };

export interface Resolution {
  readonly pending: PendingTx;
  readonly outcome: "landed" | "failed" | "superseded" | "dropped" | "waiting";
  readonly height?: number;
}

export class Sender {
  readonly #port: TxPort;
  readonly #holdMs: number;
  readonly #now: () => number;
  #pending: PendingTx | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  sends = 0;
  lastSequence: number | null = null;

  constructor(port: TxPort, options: { readonly holdSeconds: number; readonly now?: () => number }) {
    this.#port = port;
    this.#holdMs = options.holdSeconds * 1000;
    this.#now = options.now ?? (() => Date.now());
  }

  get pending(): PendingTx | null {
    return this.#pending;
  }

  get address(): string | null {
    return this.#port.address;
  }

  simulate(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<bigint>> {
    return this.#port.simulate(contract, msg, on);
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** Looks up a pending broadcast and clears it when its fate is known. */
  resolvePending(): Promise<Resolution | null> {
    return this.#serial(async () => {
      const pending = this.#pending;
      if (pending === null) return null;
      const found = pending.hash === null ? null : await this.#port.lookup(pending.hash);
      if (found !== null && found.ok && found.value !== null) {
        this.#pending = null;
        return { pending, outcome: found.value.code === 0 ? "landed" : "failed", height: found.value.height };
      }
      const sequence = await this.#port.sequence();
      if (sequence.ok && sequence.value > pending.sequence) {
        // The slot was used; look once more in case it was this transaction.
        const again = pending.hash === null ? null : await this.#port.lookup(pending.hash);
        this.#pending = null;
        if (again !== null && again.ok && again.value !== null) return { pending, outcome: again.value.code === 0 ? "landed" : "failed", height: again.value.height };
        return { pending, outcome: "superseded" };
      }
      if (this.#now() - pending.since > this.#holdMs) {
        this.#pending = null;
        return { pending, outcome: "dropped" };
      }
      return { pending, outcome: "waiting" };
    });
  }

  /** Sends one message. Held while an earlier broadcast's outcome is unknown. */
  send(contract: string, msg: unknown, what: string, on?: OnBehalf): Promise<SendOutcome> {
    return this.#serial(async (): Promise<SendOutcome> => {
      if (this.#pending !== null) return { kind: "held", pending: this.#pending };
      const before = await this.#port.sequence();
      if (!before.ok) return { kind: "refused", error: before.error };
      const sent = await this.#port.send(contract, msg, on);
      this.sends += 1;
      if (sent.ok) {
        this.lastSequence = before.value + 1;
        return { kind: "sent", tx: sent.value, sequence: before.value };
      }
      if (sent.error.code === "TX_TIMEOUT") {
        // The broadcast may have gone out whether or not a hash came back: hold every
        // send until the sequence or the hold time says what became of it.
        const hash = sent.error.details?.["txHash"];
        this.#pending = { hash: typeof hash === "string" ? hash : null, what, sequence: before.value, since: this.#now() };
        return { kind: "pending", pending: this.#pending };
      }
      return { kind: "refused", error: sent.error };
    });
  }
}
