/**
 * The keyless health client for the Tab indexer read API (`apps/indexer`).
 *
 * `tab doctor` asks the indexer's `GET /health` before it trusts the URL an
 * installation names. Nothing here signs, authenticates or writes, and the
 * MCP tools themselves read the chain directly (see `toolset.ts`), so an
 * installation without an indexer keeps working; the check only says whether
 * the one it names is reachable.
 *
 * ## Structural web types
 *
 * This package compiles against ES2023 with no DOM types, so `fetch`, its
 * response, and the abort signal are described by the shapes this module
 * touches, exactly as `client-402.ts` does. A host `fetch`, `undici`, and a test
 * closure all satisfy {@link IndexerFetch} without any of them being named.
 */

import type { Result, TabError } from "@tabai/shared";
import { HTTP_STATUS_BY_CATEGORY, ok } from "@tabai/shared";

import { tabError, upstreamError, validationError } from "../errors.js";
import { defaultLogger, type Logger } from "../logger.js";
import { asString, isRecord } from "./json.js";

/** The two fields of a response this client reads. */
export interface IndexerResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

/** The `fetch` this client calls. A host `fetch` satisfies it as it stands. */
export type IndexerFetch = (url: string, init: Readonly<Record<string, unknown>>) => Promise<IndexerResponse>;

export interface IndexerReadClientOptions {
  /** Absolute base URL of the read API, with or without a trailing slash. */
  readonly baseUrl: string;
  readonly fetchImpl?: IndexerFetch;
  /** How long one read may take. Defaults to 10 seconds. */
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}

/** The one read `doctor` makes, and nothing else. */
export interface IndexerReadClient {
  /** The base URL reads go to, normalised, so an error message can name it. */
  readonly baseUrl: string;
  /** `GET /health` (Cloud Run intercepts `/healthz`), which is what `doctor` asks before it trusts anything else. */
  health(): Promise<Result<unknown>>;
}

/** Drops a trailing slash so path joining never produces a double one. */
export const normaliseBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/+$/, "");

/**
 * An abort signal that fires after `ms`, when the host has one.
 *
 * Described structurally rather than typed as `AbortSignal`, for the same reason
 * `fetch` is: no DOM types here. A host without `AbortSignal.timeout` gets no
 * signal and the read runs to whatever timeout its transport imposes, which is
 * worse than a bounded read but better than a failure to construct one.
 */
const timeoutSignal = (ms: number): unknown => {
  const ctor = (globalThis as { AbortSignal?: { timeout?: (ms: number) => unknown } }).AbortSignal;
  return typeof ctor?.timeout === "function" ? ctor.timeout(ms) : undefined;
};

const hostFetch = (): IndexerFetch | undefined => {
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  return typeof candidate === "function" ? (candidate as IndexerFetch) : undefined;
};

/** Every `ErrorCategory`, read off the shared status table so the two cannot disagree. */
const CATEGORIES: readonly string[] = Object.keys(HTTP_STATUS_BY_CATEGORY);

/**
 * Reads the read API's own error body back into a `TabError`.
 *
 * Every route there fails with `{ error: { category, code, message } }` in this
 * package's own vocabulary, so an error arrives here with the code the API
 * gave it and reaches the caller unchanged. Rewriting it as a generic upstream
 * failure would throw away the one part a caller can act on.
 */
function upstreamFailure(url: string, status: number, body: unknown): Result<never> {
  const error = isRecord(body) ? body["error"] : undefined;
  if (isRecord(error)) {
    const category = asString(error["category"], "");
    if (CATEGORIES.includes(category)) {
      return {
        ok: false,
        error: tabError(
          category as TabError["category"],
          asString(error["code"], "INDEXER_READ_FAILED"),
          asString(error["message"], `the indexer read API answered ${status} for ${url}`),
          { details: { url, status } },
        ),
      };
    }
  }
  return upstreamError(
    "INDEXER_READ_FAILED",
    `the indexer read API answered ${status} for ${url}`,
    { retryable: status >= 500, details: { url, status } },
  );
}

/**
 * Builds the client.
 *
 * Construction is total, like every other factory in this package: an unusable
 * base URL is reported by the first read, which is the only place a caller can
 * act on it.
 */
export function createIndexerReadClient(options: IndexerReadClientOptions): IndexerReadClient {
  const baseUrl = normaliseBaseUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const logger = options.logger ?? defaultLogger;

  const get = async (pathname: string): Promise<Result<unknown>> => {
    if (!/^https?:\/\/[^\s]+$/.test(baseUrl)) {
      return validationError(
        "INDEXER_URL_INVALID",
        `the indexer read API base URL must be an absolute http or https URL, received \`${options.baseUrl}\``,
        { details: { baseUrl: options.baseUrl } },
      );
    }
    const send = options.fetchImpl ?? hostFetch();
    if (send === undefined) {
      return upstreamError(
        "FETCH_UNAVAILABLE",
        "this host has no global fetch; supply fetchImpl, or run on Node 22.11 or later",
      );
    }

    const url = `${baseUrl}${pathname}`;
    const signal = timeoutSignal(timeoutMs);
    let response: IndexerResponse;
    try {
      response = await send(url, {
        method: "GET",
        headers: { accept: "application/json" },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // A transport failure and a timeout are the same shape here and different
      // things to a caller, so the category splits on the abort name.
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      logger.warn("indexer read failed", { url, reason });
      // Both are UPSTREAM: the category vocabulary has no timeout of its own, and a
      // read API that answered nothing in time is an upstream failure whichever way
      // it failed. The code is what tells the two apart, and both are retryable.
      return timedOut
        ? upstreamError(
            "INDEXER_READ_TIMEOUT",
            `the indexer read API at ${url} did not answer within ${timeoutMs}ms`,
            { retryable: true, details: { url, timeoutMs } },
          )
        : upstreamError("INDEXER_UNREACHABLE", `the indexer read API at ${url} could not be reached: ${reason}`, {
            retryable: true,
            details: { url },
          });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return upstreamError(
        "INDEXER_BODY_UNREADABLE",
        `the indexer read API at ${url} answered ${response.status} with a body that is not JSON: ${reason}`,
        { details: { url, status: response.status } },
      );
    }

    if (response.status < 200 || response.status >= 300) return upstreamFailure(url, response.status, body);
    return ok(body);
  };

  return {
    baseUrl,
    health: () => get("/health"),
  };
}
