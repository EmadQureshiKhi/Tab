/**
 * One queue for every transaction the operator key sends.
 *
 * A Cosmos account signs each transaction with its account sequence, and a node
 * refuses a second transaction at a sequence it has already seen. The signing
 * pipeline (`MeSigningClient`) reads the sequence itself and waits for each
 * transaction to land, so sends that never overlap always sign at the right
 * sequence. This queue is what makes them never overlap: one send at a time,
 * in order, whoever asks.
 *
 * It also tracks the sequence it expects next. Before each send it reads the
 * account: a node that still reports the previous sequence (a lagging replica
 * behind a load balancer) is waited out for a few blocks rather than signed
 * against; a sequence above the expected one means the key was used from
 * somewhere else, which is reported and then adopted.
 */

import { causeOf, err, ok, type Result } from "@tabai/shared";

/** Where the operator account's sequence is read. */
export interface SequenceSource {
  sequence(): Promise<Result<number>>;
}

export interface OperatorSenderOptions {
  readonly sequence: SequenceSource;
  /** How long to wait for a lagging node, per attempt. Default 2.5 s. */
  readonly lagWaitMs?: number;
  /** Attempts while the node lags. Default 4. */
  readonly lagAttempts?: number;
  readonly onSequenceJump?: (expected: number, found: number) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface OperatorSender {
  /** Runs `send` alone, after every earlier send has finished. */
  run<T>(send: () => Promise<Result<T>>): Promise<Result<T>>;
  /** The sequence the next transaction should carry, once known. */
  expected(): number | undefined;
}

export function createOperatorSender(options: OperatorSenderOptions): OperatorSender {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let tail: Promise<unknown> = Promise.resolve();
  let expected: number | undefined;

  const readSequence = async (): Promise<Result<number>> => {
    try {
      return await options.sequence.sequence();
    } catch (error) {
      return err({ category: "CHAIN", code: "SEQUENCE_READ_FAILED", message: causeOf(error).message, retryable: true });
    }
  };

  const once = async <T>(send: () => Promise<Result<T>>): Promise<Result<T>> => {
    let found = await readSequence();
    for (let attempt = 0; found.ok && expected !== undefined && found.value < expected && attempt < (options.lagAttempts ?? 4); attempt += 1) {
      await sleep(options.lagWaitMs ?? 2_500);
      found = await readSequence();
    }
    if (!found.ok) return found;
    if (expected !== undefined && found.value < expected) {
      return err({
        category: "UPSTREAM",
        code: "SEQUENCE_LAGGING",
        message: `the node reports sequence ${found.value} for the operator account; ${expected} is next`,
        retryable: true,
      });
    }
    if (expected !== undefined && found.value > expected) options.onSequenceJump?.(expected, found.value);
    const sequence = found.value;
    let sent: Result<T>;
    try {
      sent = await send();
    } catch (error) {
      sent = err({ category: "CHAIN", code: "BROADCAST_FAILED", message: causeOf(error).message, retryable: true });
    }
    // On success the account moved on by one. On a failure the sequence may or
    // may not have moved (a deliver-time failure still consumes it), so it is
    // read again next time.
    expected = sent.ok ? sequence + 1 : undefined;
    return sent;
  };

  return {
    run(send) {
      const result = tail.then(
        () => once(send),
        () => once(send),
      );
      tail = result.catch(() => undefined);
      return result;
    },
    expected: () => expected,
  };
}

/** The sequence of `address`, read through a chain client's account query. */
export function accountSequence(
  chain: { getAccount(address: string): Promise<Result<{ readonly sequence: number } | null>> },
  address: string,
): SequenceSource {
  return {
    async sequence() {
      const account = await chain.getAccount(address);
      if (!account.ok) return account;
      if (account.value === null) {
        return err({ category: "NOT_FOUND", code: "OPERATOR_ACCOUNT_MISSING", message: `the operator ${address} has no account yet; fund it`, retryable: false });
      }
      return ok(account.value.sequence);
    },
  };
}
