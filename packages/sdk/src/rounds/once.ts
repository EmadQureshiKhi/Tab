/**
 * One transaction, sent at most once across any number of restarts.
 *
 * Every attempt's hash and account sequence are on disk before it is
 * broadcast. Whatever happens next, a later run settles what became of it
 * before sending anything:
 *
 * - found in a block: it landed (or failed there), and nothing is sent;
 * - recorded as landed, though this node cannot show it (it has dropped old
 *   transactions, or is behind): the contract's state says what it did, and
 *   where that is not to be seen either, the step stops. It is never sent again;
 * - its sequence is still free: it may yet land, so the transaction is sent
 *   again at that same sequence, where the chain takes one of the two;
 * - its sequence is taken: it landed (the contract is asked, since the node
 *   may not have indexed it yet), or another transaction took its place and it
 *   never can, and only then is a new sequence used.
 */

import { CHAIN_ERROR, failedTxError, type ChainTx, type MeSigningClient, type SendOptions } from "@tabai/chain";
import { err, ok, type Result, type TabError } from "@tabai/shared";

import { fail } from "../errors.js";
import type { RoundsContext } from "./reads.js";
import type { RoundAttempt } from "./record.js";

/** Signs and sends a creator's transactions: a `MeSigningClient`, or a stand-in. */
export type RoundsSigner = Pick<MeSigningClient, "address" | "send">;

/** About one ME block, with room. */
export const BLOCK_MS = 6_000;
/** Blocks to wait for a transaction whose sequence was taken before calling it replaced. */
const BLOCKS_TO_SETTLE = 3;
const ROUNDS_OF_TRIES = 10;

export interface OnceOptions<T> {
  readonly context: Pick<RoundsContext, "chain" | "wait">;
  readonly signer: RoundsSigner;
  /** Grown in place; `save` makes it durable. */
  readonly attempts: RoundAttempt[];
  readonly save: () => Promise<Result<void>>;
  readonly messages: Parameters<RoundsSigner["send"]>[0];
  /** Reads from a landed transaction what the step is for. */
  readonly fromTx: (tx: ChainTx) => Result<T> | Promise<Result<T>>;
  /** Puts what the step came to where `save` writes it, so that it reaches the disk in the same write as "landed". */
  readonly keep?: (value: T) => void;
  /** Whether the step's effect is on chain, by the contract's own state; `undefined` when it is not. */
  readonly fromState: () => Promise<Result<T | undefined>>;
  /** Asked before a transaction is sent for the first time, or again. A refusal stops the step. */
  readonly beforeSend?: (first: boolean) => Promise<Result<void>>;
  /** Told each hash once it is on disk and before it is broadcast. */
  readonly onHash?: (hash: string) => void;
  /** What a person calls this step. */
  readonly what: string;
}

export interface OnceOutcome<T> {
  readonly value: T;
  /** The transaction that did it; absent when only the contract's state showed it. */
  readonly hash?: string;
}

export async function sendOnce<T>(options: OnceOptions<T>): Promise<Result<OnceOutcome<T>>> {
  const { context, signer, attempts, save, what } = options;
  const waiting = (): RoundAttempt[] => attempts.filter((attempt) => attempt.outcome === undefined);
  const settle = async (some: readonly RoundAttempt[], outcome: "failed" | "replaced"): Promise<Result<void>> => {
    for (const attempt of some) attempt.outcome = outcome;
    return save();
  };
  /** The step is done. One write holds that the transaction landed and what it came to: a process that dies here loses both or neither. */
  const landed = async (tx: ChainTx): Promise<Result<OnceOutcome<T>>> => {
    for (const attempt of attempts) if (attempt.hash === tx.hash) attempt.outcome = "landed";
    const value = await options.fromTx(tx);
    if (value.ok) options.keep?.(value.value);
    const saved = await save();
    if (!saved.ok) return saved;
    return value.ok ? ok({ value: value.value, hash: tx.hash }) : value;
  };

  /** What the recorded transactions came to, as far as the chain says. */
  const lookUp = async (): Promise<Result<OnceOutcome<T> | undefined>> => {
    let failed: TabError | undefined;
    for (const attempt of attempts) {
      if (attempt.outcome === "failed" || attempt.outcome === "replaced") continue;
      const tx = await context.chain.getTx(attempt.hash);
      if (!tx.ok) return tx;
      if (tx.value === null) continue;
      if (tx.value.code === 0) return landed(tx.value);
      const error = failedTxError(tx.value);
      const saved = await settle([attempt], "failed");
      if (!saved.ok) return saved;
      // Refused for its sequence, it lost its place to another transaction, perhaps to its own second copy: not this step's failure.
      if (error.code !== CHAIN_ERROR.sequenceMismatch) failed = error;
    }
    return failed === undefined ? ok(undefined) : err(failed);
  };

  let taken = 0;
  let last: TabError | undefined;
  for (let turn = 0; turn < ROUNDS_OF_TRIES; turn += 1) {
    if (attempts.length > 0) {
      const found = await lookUp();
      if (!found.ok || found.value !== undefined) return found as Result<OnceOutcome<T>>;
    }
    const account = await context.chain.getAccount(signer.address);
    if (!account.ok) return account;
    const sequence = account.value?.sequence;
    if (sequence === undefined) return fail("NOT_FOUND", CHAIN_ERROR.accountNotFound, `${signer.address} has no account on this chain yet; send it some MEC first`);

    const done = attempts.find((attempt) => attempt.outcome === "landed");
    const open = waiting();
    const at = open[0]?.sequence ?? sequence;
    if (done === undefined && sequence < at) {
      // This node is behind the one that answered when the attempt was signed.
      await context.wait(BLOCK_MS);
      continue;
    }
    if (done !== undefined || sequence > at) {
      const state = await options.fromState();
      if (!state.ok) return state;
      if (state.value !== undefined) {
        options.keep?.(state.value);
        const saved = await save();
        return saved.ok ? ok({ value: state.value, ...(done === undefined ? {} : { hash: done.hash }) }) : saved;
      }
      taken += 1;
      if (taken <= BLOCKS_TO_SETTLE) {
        await context.wait(BLOCK_MS);
        continue;
      }
      if (done !== undefined) {
        return fail(
          "UPSTREAM",
          "STEP_LANDED_UNSEEN",
          `the transaction to ${what} landed (${done.hash}), but this node shows neither it nor what it did, so nothing was sent again. Look that transaction up in a block explorer. If it is there, this node is behind or has dropped it: run this again later, or with another node. If it is not, this record was changed or is of another chain: do not carry on with it`,
          { retryable: true, details: { txHash: done.hash } },
        );
      }
      const saved = await settle(open, "replaced");
      if (!saved.ok) return saved;
      taken = 0;
      continue;
    }

    const allowed = await options.beforeSend?.(attempts.length === 0);
    if (allowed !== undefined && !allowed.ok) return allowed;
    let copy = "";
    const sending: SendOptions = {
      atSequence: at,
      onHash: async (hash, signedAt) => {
        copy = hash;
        if (!attempts.some((attempt) => attempt.hash === hash)) attempts.push({ hash, sequence: signedAt, at: new Date().toISOString() });
        const saved = await save();
        if (!saved.ok) throw new Error(saved.error.message);
        options.onHash?.(hash);
      },
    };
    const sent = await signer.send(options.messages, sending);
    if (sent.ok) return landed(sent.value);
    last = sent.error;
    if (sent.error.code === CHAIN_ERROR.sequenceMismatch) {
      // Something of this key's is in the mempool or has just landed; the next turn finds out what.
      await context.wait(BLOCK_MS);
      continue;
    }
    if (sent.error.details?.["stage"] === "deliver") {
      // A block refused this copy. Nothing is known by that of an earlier one at the same sequence: it may be what left no money for this one's fee.
      const saved = await settle(attempts.filter((attempt) => attempt.hash === copy), "failed");
      if (!saved.ok) return saved;
    }
    return sent;
  }
  return fail("UPSTREAM", "STEP_UNSETTLED", `whether the transaction to ${what} has landed is not known yet${last === undefined ? "" : ` (${last.message})`}; run this again in a minute, and it will look before it sends`, { retryable: true });
}

/**
 * For a step the contract's state shows is done: finds which recorded
 * transaction did it, so a person can be shown it. Answers whether anything
 * was learnt. A node that does not know one yet changes nothing.
 */
export async function findLanded(context: Pick<RoundsContext, "chain">, attempts: RoundAttempt[]): Promise<boolean> {
  if (attempts.some((attempt) => attempt.outcome === "landed")) return false;
  for (const attempt of attempts.filter((candidate) => candidate.outcome === undefined)) {
    const tx = await context.chain.getTx(attempt.hash);
    if (!tx.ok || tx.value === null || tx.value.code !== 0) continue;
    attempt.outcome = "landed";
    return true;
  }
  return false;
}
