/**
 * Retries with backoff, for reads only.
 *
 * A read can be repeated as often as needed. A broadcast cannot: it is sent
 * once and then found by hash (see `tx/signing-client.ts`), so nothing in this
 * module is ever wrapped around a write.
 */

/** How a read is retried. */
export interface RetryOptions {
  /** Total attempts, the first included. Default 4. */
  readonly attempts?: number;
  /** Delay before the second attempt; doubles each time. Default 400 ms. */
  readonly baseDelayMs?: number;
  /** Largest single delay. Default 4,000 ms. */
  readonly maxDelayMs?: number;
  /** Which failures are worth another attempt. Default {@link isTransientError}. */
  readonly retryable?: (error: unknown) => boolean;
  /** Injected for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** An HTTP status that means "try again later": 408, 425, 429 and every 5xx. */
export const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);

const TRANSIENT_TEXT = [
  /fetch failed/i,
  /network ?error/i,
  /socket hang up/i,
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE/,
  /timed? ?out|timeout/i,
  /aborted/i,
  /Bad status on response: (408|425|429|5\d\d)/,
];

/**
 * Whether a thrown value looks like a transport failure rather than an answer.
 *
 * A contract or node that answered with an error (a failed smart query, a
 * "not found") is an answer and is not retried; a dropped connection, a timeout
 * or a 5xx from a proxy is.
 */
export function isTransientError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return isTransientStatus(status);
  }
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return TRANSIENT_TEXT.some((pattern) => pattern.test(text));
}

/** Runs `read`, retrying transient failures with doubling delays. Rethrows the last failure. */
export async function withReadRetry<T>(read: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const base = options.baseDelayMs ?? 400;
  const cap = options.maxDelayMs ?? 4_000;
  const retryable = options.retryable ?? isTransientError;
  const wait = options.sleep ?? sleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !retryable(error)) throw error;
      await wait(Math.min(cap, base * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}
