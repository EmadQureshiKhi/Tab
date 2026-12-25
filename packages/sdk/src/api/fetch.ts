/**
 * How this package's client of the data API reaches it: where it is, one
 * request, and the service's own error read back as a `TabError`.
 *
 * `fetch` is described by the part used here, so a host's own, `undici`'s and
 * a test's all fit.
 */

import { HTTP_STATUS_BY_CATEGORY, ok, type ErrorCategory, type Result } from "@tabai/shared";

import { fail, upstreamError, validationError } from "../errors.js";

/** The part of a response the client reads. */
export interface ApiResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

/** A host's `fetch` satisfies this as it stands. */
export type ApiFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: "error" }) => Promise<ApiResponse>;

/** Tab's own data API on each network. */
export const TAB_API_URLS = {
  testnet: "https://tab-indexer-636748575515.asia-southeast1.run.app",
  mainnet: "https://tab-indexer-mainnet-636748575515.asia-southeast1.run.app",
} as const;

export interface TabApiTarget {
  /** Tab's own API on this network. */
  readonly network?: keyof typeof TAB_API_URLS;
  /** Another deployment's address instead, such as `http://127.0.0.1:44020`. */
  readonly baseUrl?: string;
  readonly fetchImpl?: ApiFetch;
  /** How long one request may take. Defaults to 15 seconds. */
  readonly timeoutMs?: number;
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;

/** The origin requests go to: https, or http on this machine. */
export function apiOrigin({ network, baseUrl }: TabApiTarget): Result<string> {
  if ((network === undefined) === (baseUrl === undefined)) return validationError("API_TARGET_INVALID", 'name one of `network` ("testnet" or "mainnet") and `baseUrl`');
  if (network !== undefined) {
    return Object.hasOwn(TAB_API_URLS, network) ? ok(TAB_API_URLS[network]) : validationError("API_TARGET_INVALID", `\`network\` is "testnet" or "mainnet", received ${JSON.stringify(network)}`);
  }
  let url: URL;
  try {
    url = new URL(baseUrl as string);
  } catch {
    return validationError("API_URL_INVALID", `\`baseUrl\` is not a URL: ${String(baseUrl)}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.test(url.hostname))) {
    return validationError("API_URL_INVALID", "`baseUrl` must be https, or http on this machine");
  }
  if (!/^\/(v1\/?)?$/.test(url.pathname) || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    return validationError("API_URL_INVALID", `\`baseUrl\` must be an origin alone, such as ${url.origin}`);
  }
  return ok(url.origin);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `Retry-After` in milliseconds; the service writes it in seconds. */
const retryAfter = (response: ApiResponse): number | undefined => {
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
};

/** What the service said went wrong, unchanged, or a plain account of an answer that is not its own. */
function refused(url: string, response: ApiResponse, body: unknown): Result<never> {
  const error = isRecord(body) ? body["error"] : undefined;
  const wait = retryAfter(response);
  const again = wait === undefined ? {} : { retryAfterMs: wait };
  if (isRecord(error) && typeof error["code"] === "string" && typeof error["message"] === "string" && Object.hasOwn(HTTP_STATUS_BY_CATEGORY, String(error["category"]))) {
    return fail(error["category"] as ErrorCategory, error["code"], error["message"], {
      retryable: error["retryable"] === true,
      details: { ...(isRecord(error["details"]) ? error["details"] : {}), url, status: response.status },
      ...again,
    });
  }
  return upstreamError("API_ANSWER_UNEXPECTED", `${url} answered ${response.status}, and not as Tab's data API does`, {
    retryable: response.status === 429 || response.status >= 500,
    details: { url, status: response.status },
    ...again,
  });
}

/** One request. Every way it can go wrong is an error result, `retryable` when asking again may help. */
export async function request(target: TabApiTarget, method: "GET" | "POST", path: string, body?: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Result<Record<string, unknown>>> {
  const origin = apiOrigin(target);
  if (!origin.ok) return origin;
  const send = target.fetchImpl ?? (globalThis as { fetch?: ApiFetch }).fetch;
  if (typeof send !== "function") return upstreamError("FETCH_UNAVAILABLE", "this host has no global fetch; pass fetchImpl");
  const url = `${origin.value}${path}`;
  const timeoutMs = target.timeoutMs ?? 15_000;
  let response: ApiResponse;
  let answer: unknown;
  try {
    response = await send(url, {
      method,
      headers: { accept: "application/json", ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return upstreamError(timedOut ? "API_TIMEOUT" : "API_UNREACHABLE", timedOut ? `${url} did not answer within ${timeoutMs} ms` : `${url} could not be reached: ${error instanceof Error ? error.message : String(error)}`, {
      retryable: true,
      details: { url },
    });
  }
  try {
    answer = await response.json();
  } catch {
    answer = undefined;
  }
  if (response.status < 200 || response.status >= 300 || !isRecord(answer) || !("data" in answer)) return refused(url, response, answer);
  return ok(answer);
}
