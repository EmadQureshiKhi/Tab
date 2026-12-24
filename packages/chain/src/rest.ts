/**
 * Cosmos REST reads (GET only), with retries for transport failures.
 *
 * A REST answer with a 4xx or 5xx status is still an answer: the body is
 * returned with its status so the caller can tell "not found" from "failed".
 * Only a dropped connection, a timeout, a 429, 502, 503 or 504, or a 5xx whose
 * body is not JSON (a proxy or load balancer, not the node) is retried.
 */

import { HEIGHT_HEADER } from "@tabai/shared";

import { withReadRetry, isTransientError, isTransientStatus, type RetryOptions } from "./retry.js";
import type { FetchLike, MeChainConfig } from "./networks.js";

/** One REST answer: the HTTP status and the parsed JSON body (or the raw text). */
export interface RestAnswer {
  readonly status: number;
  readonly body: unknown;
}

/** A REST answer worth retrying: the transport failed or a proxy answered for the node. */
export class RestTransportError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "RestTransportError";
    this.status = status;
  }
}

export interface RestOptions {
  readonly timeoutMs?: number;
  readonly retry?: RetryOptions;
  /** The block at whose end to read the state. The latest when left out. */
  readonly height?: number | undefined;
}

function defaultFetch(): FetchLike {
  const global = (globalThis as { fetch?: FetchLike }).fetch;
  if (global === undefined) throw new RestTransportError("no fetch implementation is available in this runtime");
  return global;
}

/** GETs `path` (starting with `/`) from the config's REST base URL. Throws only after its retries. */
export async function restGet(config: MeChainConfig, path: string, options: RestOptions = {}): Promise<RestAnswer> {
  const fetchImpl = config.fetch ?? defaultFetch();
  const url = `${config.restUrl}${path}`;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const headers = { accept: "application/json", ...(options.height === undefined ? {} : { [HEIGHT_HEADER]: String(options.height) }) };
  return withReadRetry(
    async () => {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers });
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        if (isTransientStatus(response.status)) {
          throw new RestTransportError(`REST ${path} answered ${response.status} without a JSON body`, response.status);
        }
        body = text;
      }
      if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
        throw new RestTransportError(`REST ${path} answered ${response.status}`, response.status);
      }
      return { status: response.status, body };
    },
    { retryable: isTransientError, ...options.retry },
  );
}
