/**
 * `GET /api/indexer/<network>/<path>`: the indexer read routes the app uses,
 * forwarded to that network's indexer.
 *
 * Only these pass, each with only its own query keys: `health` (not
 * `healthz`, which Cloud Run's front end answers itself), `disputes`,
 * `rounds/<id>/payouts`, `rounds/<id>/tree`, `rounds/<id>/claims/<address>`,
 * `payees/<address>/receipts`, `payments`, `run-records` and `tabs` (by
 * service, the overdue ones a service may claim cover for). The answer's status and body pass through
 * unchanged; a deployment with no indexer answers 503
 * `INDEXER_NOT_CONFIGURED`, which the app reads as "use the node".
 *
 * `POST /api/indexer/<network>/rounds/<id>/tree` publishes a Merkle round's
 * tree document: the indexer's one write route, which stores only a tree that
 * rebuilds to the round's sealed root, so it carries no credential. The
 * indexer takes no cross-origin calls, so the browser publishes through here.
 * The body is capped at {@link MAX_TREE_BYTES} before it is forwarded, and the
 * route has its own, tighter per-client limit.
 */

import { type RateLimiter, readCapped, type UpstreamFetch } from "@trytabai/me/proxy";

import { MAX_TREE_BYTES } from "../rounds/tree";
import { clientOf } from "./client";

interface Rule {
  readonly path: RegExp;
  readonly query: readonly string[];
  /** The largest answer forwarded; the default suits every list. */
  readonly maxBytes?: number;
}

export { MAX_TREE_BYTES };

const ROUND = "[0-9]{1,15}";
const ADDRESS = "me1[02-9ac-hj-np-z]{38,90}";

export const INDEXER_RULES: readonly Rule[] = [
  { path: /^\/health$/, query: [] },
  { path: /^\/disputes$/, query: ["serviceId", "did", "status", "limit"] },
  { path: new RegExp(`^/rounds/${ROUND}/payouts$`), query: [] },
  { path: new RegExp(`^/rounds/${ROUND}/tree$`), query: [], maxBytes: MAX_TREE_BYTES },
  { path: new RegExp(`^/rounds/${ROUND}/claims/${ADDRESS}$`), query: [] },
  { path: new RegExp(`^/payees/${ADDRESS}/receipts$`), query: ["limit", "cursor"] },
  { path: /^\/payments$/, query: ["from", "to", "limit"] },
  { path: /^\/run-records$/, query: ["limit", "cursor", "kind", "contract"] },
  { path: /^\/tabs$/, query: ["serviceId", "delinquent", "limit"] },
];

const TREE_PATH = new RegExp(`^/rounds/(${ROUND})/tree$`);

function ruleFor(path: string, search: URLSearchParams): Rule | undefined {
  const rule = INDEXER_RULES.find((candidate) => candidate.path.test(path));
  if (rule === undefined) return undefined;
  for (const key of search.keys()) if (!rule.query.includes(key)) return undefined;
  return rule;
}

export function indexerAllowed(path: string, search: URLSearchParams): boolean {
  return ruleFor(path, search) !== undefined;
}

export interface IndexerProxyDeps {
  /** The indexer base URL for the network asked for, or `undefined`. */
  readonly upstream: string | undefined;
  readonly fetch: UpstreamFetch;
  readonly limiter: RateLimiter;
  readonly now: () => number;
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });

const MAX_BYTES = 2 * 1024 * 1024;

const notConfigured = (): Response => json(503, { error: { category: "UNAVAILABLE", code: "INDEXER_NOT_CONFIGURED", message: "this deployment has no indexer for this network" } });
const tooMany = (wait: number): Response => json(429, { error: { code: "TOO_MANY_REQUESTS", message: "too many requests; slow down" } }, { "retry-after": String(Math.ceil(wait / 1000)) });

function pathOf(segments: readonly string[]): string | undefined {
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
}

async function passBack(upstream: Response, maxBytes: number): Promise<Response> {
  const text = await readCapped(upstream.body, maxBytes, upstream.headers.get("content-length"));
  if (text === undefined) return json(502, { error: { code: "TOO_LARGE", message: "the indexer's answer was larger than the app forwards" } });
  return new Response(text, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" } });
}

export async function handleIndexer(request: Request, segments: readonly string[], deps: IndexerProxyDeps): Promise<Response> {
  if (request.method !== "GET") return json(405, { error: { code: "METHOD", message: "only GET is forwarded" } }, { allow: "GET" });
  if (deps.upstream === undefined) return notConfigured();
  const wait = deps.limiter.take(clientOf(request), deps.now());
  if (wait > 0) return tooMany(wait);
  const path = pathOf(segments);
  const search = new URL(request.url).searchParams;
  const rule = path === undefined ? undefined : ruleFor(path, search);
  if (path === undefined || rule === undefined) return json(403, { error: { code: "NOT_FORWARDED", message: "that path is not forwarded" } });
  const maxBytes = rule.maxBytes ?? MAX_BYTES;
  let upstream: Response;
  try {
    const query = search.toString();
    upstream = await deps.fetch(`${deps.upstream}${path}${query === "" ? "" : `?${query}`}`, {
      method: "GET",
      headers: { accept: "application/json" },
      // A whole tree takes longer than a list.
      signal: AbortSignal.timeout(maxBytes > MAX_BYTES ? 60_000 : 10_000),
    });
  } catch {
    return json(502, { error: { category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: "the indexer did not answer" } });
  }
  try {
    return await passBack(upstream, maxBytes);
  } catch {
    return json(502, { error: { category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: "the indexer stopped answering part way" } });
  }
}

/** Tree publications per client per minute: each is a whole tree for the indexer to rebuild. */
export const TREE_POSTS_PER_MINUTE = 10;

/** `POST .../rounds/<id>/tree`: the one write forwarded. Anything else is refused. */
export async function handleIndexerPost(request: Request, segments: readonly string[], deps: IndexerProxyDeps): Promise<Response> {
  const path = pathOf(segments);
  if (path === undefined || !TREE_PATH.test(path) || new URL(request.url).search !== "") {
    return json(405, { error: { code: "METHOD", message: "only a round's tree is published here" } }, { allow: "GET" });
  }
  if (deps.upstream === undefined) return notConfigured();
  const wait = deps.limiter.take(clientOf(request), deps.now());
  if (wait > 0) return tooMany(wait);
  const text = await readCapped(request.body, MAX_TREE_BYTES, request.headers.get("content-length"));
  if (text === undefined) return json(413, { error: { category: "VALIDATION", code: "TREE_TOO_LARGE", message: `a tree document is at most ${MAX_TREE_BYTES} bytes` } });
  try {
    JSON.parse(text);
  } catch {
    return json(400, { error: { category: "VALIDATION", code: "BODY_INVALID", message: "the body is not JSON" } });
  }
  let upstream: Response;
  try {
    upstream = await deps.fetch(`${deps.upstream}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: text,
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    return json(502, { error: { category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: "the indexer did not answer" } });
  }
  try {
    return await passBack(upstream, 64 * 1024);
  } catch {
    return json(502, { error: { category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: "the indexer stopped answering part way" } });
  }
}
