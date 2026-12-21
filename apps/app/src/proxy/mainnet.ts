/**
 * The mainnet proxy: what a browser on HTTPS may ask ME Network mainnet,
 * whose RPC and REST are plain HTTP on a bare IP.
 *
 * Only an allowlist passes, and nothing else:
 * - REST: GET on the paths the app reads, each with only the query keys that
 *   path takes. The one raw contract read is the cw2 key `contract_info`, by
 *   which the app tells a contract's version.
 * - RPC: one JSON-RPC 2.0 call per POST (never a batch) with method `status`,
 *   `abci_query`, `broadcast_tx_sync`, `tx` or `tx_search`; `abci_query` only
 *   for the query paths the chain layer runs, never with a proof.
 *
 * Bodies and answers are size-limited, and each client address is
 * rate-limited (broadcasts more tightly than reads). The upstream's own status
 * and body are passed through unchanged: "no ME ID" is an HTTP 500 with a JSON
 * body, so rewriting a 5xx would turn an answer into an outage.
 *
 * The handlers take the upstream fetch and the clock as arguments, so tests
 * call them directly and never reach the real mainnet.
 */

export const MAX_RPC_BODY_BYTES = 256 * 1024;
export const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
export const UPSTREAM_TIMEOUT_MS = 30_000;

const ADDR = "me1[02-9ac-hj-np-z]{38,58}";
const HASH = "[0-9A-Fa-f]{64}";

interface RestRule {
  readonly path: RegExp;
  readonly query: readonly string[];
}

/** The REST paths the app reads, and the query keys each may carry. */
export const REST_RULES: readonly RestRule[] = [
  { path: new RegExp(`^/cosmwasm/wasm/v1/contract/${ADDR}/smart/[A-Za-z0-9=_-]{1,16384}$`), query: [] },
  // Only the cw2 record (raw key `contract_info`, base64): the contract's name and version, nothing of its state.
  { path: new RegExp(`^/cosmwasm/wasm/v1/contract/${ADDR}/raw/Y29udHJhY3RfaW5mbw==$`), query: [] },
  { path: /^\/metaearth\/did\/did$/, query: ["address"] },
  { path: new RegExp(`^/cosmos/tx/v1beta1/txs/${HASH}$`), query: [] },
  { path: /^\/cosmos\/tx\/v1beta1\/txs$/, query: ["events", "order_by", "pagination.limit", "pagination.offset", "pagination.count_total", "page", "limit"] },
  { path: /^\/cosmos\/base\/tendermint\/v1beta1\/blocks\/latest$/, query: [] },
  { path: /^\/cosmos\/base\/node\/v1beta1\/config$/, query: [] },
  { path: new RegExp(`^/cosmos/bank/v1beta1/balances/${ADDR}(/by_denom)?$`), query: ["denom"] },
  { path: new RegExp(`^/cosmos/auth/v1beta1/accounts/${ADDR}$`), query: [] },
  { path: new RegExp(`^/cosmos/feegrant/v1beta1/allowance/${ADDR}/${ADDR}$`), query: [] },
  { path: new RegExp(`^/cosmos/feegrant/v1beta1/allowances/${ADDR}$`), query: [] },
  // Delegated settlement's grant list (read only): by granter and grantee, or by one of them.
  { path: /^\/cosmos\/authz\/v1beta1\/grants$/, query: ["granter", "grantee", "msg_type_url", "pagination.limit", "pagination.key"] },
  { path: new RegExp(`^/cosmos/authz/v1beta1/grants/(granter|grantee)/${ADDR}$`), query: ["pagination.limit", "pagination.key"] },
  { path: /^\/cosmos\/upgrade\/v1beta1\/current_plan$/, query: [] },
];

/** The RPC methods the chain layer calls. */
export const RPC_METHODS: readonly string[] = ["status", "abci_query", "broadcast_tx_sync", "tx", "tx_search"];

/** The ABCI query paths the chain layer runs. */
export const ABCI_PATHS: readonly string[] = [
  "/cosmos.auth.v1beta1.Query/Account",
  "/cosmos.bank.v1beta1.Query/Balance",
  "/cosmos.tx.v1beta1.Service/Simulate",
  "/cosmwasm.wasm.v1.Query/SmartContractState",
  "/cosmos.feegrant.v1beta1.Query/Allowance",
];

/** Whether a REST GET may pass: the path matches a rule and every query key is one it takes. */
export function restAllowed(path: string, search: URLSearchParams): boolean {
  const rule = REST_RULES.find((candidate) => candidate.path.test(path));
  if (rule === undefined) return false;
  for (const key of search.keys()) if (!rule.query.includes(key)) return false;
  return true;
}

export type RpcCheck = { readonly ok: true; readonly method: string } | { readonly ok: false; readonly reason: string };

/** Whether one JSON-RPC request body may pass. */
export function rpcAllowed(body: unknown): RpcCheck {
  if (Array.isArray(body)) return { ok: false, reason: "batch requests are not forwarded" };
  if (typeof body !== "object" || body === null) return { ok: false, reason: "the body is not a JSON-RPC request" };
  const request = body as { jsonrpc?: unknown; method?: unknown; params?: unknown };
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") return { ok: false, reason: "the body is not a JSON-RPC 2.0 request" };
  if (!RPC_METHODS.includes(request.method)) return { ok: false, reason: `method ${request.method} is not forwarded` };
  if (request.method === "abci_query") {
    const params = (request.params ?? {}) as { path?: unknown; prove?: unknown };
    if (typeof params.path !== "string" || !ABCI_PATHS.includes(params.path)) return { ok: false, reason: "that query path is not forwarded" };
    if (params.prove === true) return { ok: false, reason: "proofs are not forwarded" };
  }
  return { ok: true, method: request.method };
}

/** A fixed-window limiter per client key. In memory, so per server instance. */
export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  readonly #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** `0` when the hit is allowed, else the milliseconds until the window resets. */
  take(key: string, now: number): number {
    if (this.#hits.size > 10_000) {
      for (const [k, entry] of this.#hits) if (entry.resetAt <= now) this.#hits.delete(k);
    }
    const entry = this.#hits.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      this.#hits.set(key, { count: 1, resetAt: now + this.#windowMs });
      return 0;
    }
    if (entry.count >= this.#limit) return entry.resetAt - now;
    entry.count += 1;
    return 0;
  }
}

export type UpstreamFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<Response>;

export interface ProxyDeps {
  readonly restUpstream: string;
  readonly rpcUpstream: string;
  readonly fetch: UpstreamFetch;
  readonly now: () => number;
  readonly reads: RateLimiter;
  readonly broadcasts: RateLimiter;
}

const json = (status: number, error: string, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

/** The client key a request is limited under. */
export function clientKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}

async function readCapped(response: { readonly body: ReadableStream<Uint8Array> | null }, cap: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function forward(deps: ProxyDeps, url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    return json(502, "ME Network mainnet did not answer the proxy");
  }
  const text = await readCapped(upstream, MAX_UPSTREAM_BYTES);
  if (text === undefined) return json(502, "the mainnet answer was larger than the proxy forwards");
  return new Response(text, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
  });
}

/** `GET /api/chain/mainnet/rest/<path>`. */
export async function handleRest(request: Request, segments: readonly string[], deps: ProxyDeps): Promise<Response> {
  if (request.method !== "GET") return json(405, "only GET is forwarded", { allow: "GET" });
  const wait = deps.reads.take(clientKey(request), deps.now());
  if (wait > 0) return json(429, "too many requests; slow down", { "retry-after": String(Math.ceil(wait / 1000)) });
  const path = `/${segments.map((segment) => encodeURIComponent(segment).replace(/%3D/g, "=")).join("/")}`;
  const search = new URL(request.url).searchParams;
  if (segments.some((segment) => segment === ".." || segment === "." || segment === "") || !restAllowed(path, search)) {
    return json(403, "that path is not forwarded");
  }
  const query = search.toString();
  return forward(deps, `${deps.restUpstream}${path}${query === "" ? "" : `?${query}`}`, { method: "GET", headers: { accept: "application/json" } });
}

/** `POST /api/chain/mainnet/rpc`. */
export async function handleRpc(request: Request, deps: ProxyDeps): Promise<Response> {
  if (request.method !== "POST") return json(405, "only POST is forwarded", { allow: "POST" });
  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_RPC_BODY_BYTES) return json(413, "the request is larger than the proxy forwards");
  const text = await readCapped(request, MAX_RPC_BODY_BYTES);
  if (text === undefined) return json(413, "the request is larger than the proxy forwards");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, "the body is not JSON");
  }
  const check = rpcAllowed(body);
  if (!check.ok) return json(403, check.reason);
  const limiter = check.method === "broadcast_tx_sync" ? deps.broadcasts : deps.reads;
  const wait = limiter.take(clientKey(request), deps.now());
  if (wait > 0) return json(429, "too many requests; slow down", { "retry-after": String(Math.ceil(wait / 1000)) });
  return forward(deps, deps.rpcUpstream, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: text });
}
