/**
 * Forwarding a draft request to the AI service.
 *
 * The browser asks this app's own `/api/ai/draft`; the server forwards the
 * body unchanged to `<NEXT_PUBLIC_AI_URL_<NETWORK>>/draft` with the service's bearer
 * token (`AI_API_TOKEN`, held only on the server, never sent to a browser) and
 * the app's own origin. In front of that sits a per-client limit, so one
 * person cannot spend the shared allowance the service gives this app. The
 * service validates the body itself; this caps the size of the request and of
 * the answer (each path its own caps) and passes the answer (status and body)
 * straight back.
 */

import { type RateLimiter, readCapped } from "@trytabai/me/proxy";

import { clientOf } from "./client";

/** Drafts per client per ten minutes: a draft is one model call. */
export const DRAFTS_PER_WINDOW = 6;
export const DRAFT_WINDOW_MS = 10 * 60_000;

/**
 * A Merkle-mode draft of 5,000 records is about 0.45 MB in and 3.5 MB out
 * (every line with its ME ID, plus the tree document). The request cap is the
 * AI service's own `/draft` cap; the answer cap leaves room above that size.
 */
export const MAX_DRAFT_BODY_BYTES = 3 * 1024 * 1024;
export const MAX_DRAFT_ANSWER_BYTES = 8 * 1024 * 1024;
/** An explanation request is one message; its answer one explanation. */
export const MAX_EXPLAIN_BODY_BYTES = 512 * 1024;
export const MAX_EXPLAIN_ANSWER_BYTES = 1024 * 1024;
export const DRAFT_TIMEOUT_MS = 120_000;

export type DraftFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<Response>;

export const answer = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ error: { category: status === 503 ? "UNAVAILABLE" : "VALIDATION", code, message, retryable: status >= 500 } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export interface DraftForwarding {
  readonly aiUrl: string | undefined;
  /** The service's bearer token; server-side only. */
  readonly token: string | undefined;
  /** The app's own origin, which the service allows. */
  readonly origin: string | undefined;
  readonly limiter: RateLimiter;
  readonly now: () => number;
  readonly fetch: DraftFetch;
}

/** Summaries per client per ten minutes: each is one model call. */
export const SUMMARIES_PER_WINDOW = 30;

/** A byte cap in the words a person reads: 3 MB, 512 KB. */
export function sizeWords(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} bytes`;
}

/**
 * `POST /api/ai/explain`: the same forwarding for the AI service's `/explain`,
 * which returns the deterministic explanation and, when asked, a one-paragraph
 * summary the service has already checked against it. The app checks it again
 * before showing it.
 */
export async function forwardExplain(request: Request, deps: DraftForwarding): Promise<Response> {
  return forward(request, deps, "/explain", "TOO_MANY_SUMMARIES", `You asked for ${SUMMARIES_PER_WINDOW} summaries in ten minutes.`);
}

export async function forwardDraft(request: Request, deps: DraftForwarding): Promise<Response> {
  return forward(request, deps, "/draft", "TOO_MANY_DRAFTS", `You asked for ${DRAFTS_PER_WINDOW} drafts in ten minutes.`);
}

async function forward(request: Request, deps: DraftForwarding, path: "/draft" | "/explain", limitCode: string, limitWords: string): Promise<Response> {
  const { aiUrl, token } = deps;
  if (aiUrl === undefined || token === undefined || token === "") {
    return answer(503, "AI_NOT_CONFIGURED", "This deployment has no AI service.");
  }
  const wait = deps.limiter.take(clientOf(request), deps.now());
  if (wait > 0) {
    const minutes = Math.ceil(wait / 60_000);
    const response = answer(429, limitCode, `${limitWords} Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`);
    response.headers.set("retry-after", String(Math.ceil(wait / 1000)));
    return response;
  }
  const limits = path === "/draft" ? { body: MAX_DRAFT_BODY_BYTES, answer: MAX_DRAFT_ANSWER_BYTES } : { body: MAX_EXPLAIN_BODY_BYTES, answer: MAX_EXPLAIN_ANSWER_BYTES };
  const text = await readCapped(request.body, limits.body, request.headers.get("content-length"));
  if (text === undefined) {
    return answer(413, "BODY_TOO_LARGE", `The request is larger than ${sizeWords(limits.body)}.`);
  }
  let upstream: Response;
  try {
    upstream = await deps.fetch(`${aiUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(deps.origin === undefined ? {} : { origin: deps.origin }),
      },
      body: text,
      signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
    });
  } catch {
    return answer(503, "AI_UNREACHABLE", "The AI service did not answer. Try again in a moment.");
  }
  if (upstream.status === 401 || upstream.status === 403) {
    return answer(503, "AI_REFUSED_APP", "The AI service is unavailable on this deployment for now.");
  }
  let body: string | undefined;
  try {
    body = await readCapped(upstream.body, limits.answer, upstream.headers.get("content-length"));
  } catch {
    return answer(503, "AI_UNREACHABLE", "The AI service stopped answering part way. Try again in a moment.");
  }
  if (body === undefined) return answer(502, "ANSWER_TOO_LARGE", `The AI service's answer is larger than the ${sizeWords(limits.answer)} this app forwards.`);
  return new Response(body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
  });
}
