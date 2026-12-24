/**
 * `@trytabai/me/proxy`: ME Network mainnet for a page served over https.
 *
 * Mainnet's public RPC and REST answer on plain http at a bare IP address, and
 * a browser refuses to call those from an https page. This is the small piece
 * of server that stands between: one `Request -> Response` handler, so it fits
 * any framework that speaks the fetch types, and {@link nodeListener} for a
 * plain Node server.
 *
 * It is not an open relay. Only an allowlist passes:
 *
 * - REST: GET on the paths this package and a contract app read, each with only
 *   the query keys that path takes ({@link REST_RULES}, plus the caller's own).
 * - RPC: one JSON-RPC 2.0 call per POST (never a batch), and only the methods
 *   signing and reading need ({@link RPC_METHODS}); `abci_query` only for the
 *   paths in {@link ABCI_PATHS}, and never a proof. The node is sent the fields
 *   that were checked, written anew, never the bytes that came in.
 *
 * Bodies and answers are capped, and each client is rate-limited, broadcasts
 * more tightly than reads. The node's own status and body come back unchanged,
 * always as JSON: "no ME ID" is an HTTP 500 with a JSON body, so rewriting a
 * 5xx would turn an answer into an outage. A redirect is not followed, so a
 * node cannot make this server ask some other address.
 *
 * Nothing here imports a Node module, so it also runs where only the web's own
 * types exist (an edge function, a worker).
 */

import { HEIGHT_HEADER, ME_MAINNET } from "@tabai/shared";

/** The largest RPC request forwarded. */
export const MAX_RPC_BODY_BYTES = 256 * 1024;
/** The largest answer forwarded. */
export const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
/** How long the node may take. */
export const UPSTREAM_TIMEOUT_MS = 30_000;
/** Reads and broadcasts one client may make in a minute, unless told otherwise. */
export const READS_PER_MINUTE = 240;
export const BROADCASTS_PER_MINUTE = 12;

/* ------------------------------------------------------------------ what passes */

/** One REST path that passes. */
export interface RestRule {
  /** Matched against the whole path, as the node sees it (`/cosmos/...`). */
  readonly path: RegExp;
  /** The query keys it may carry; any other key refuses the request. */
  readonly query: readonly string[];
}

const ADDRESS = "me1[02-9ac-hj-np-z]{38,58}";

/** The REST reads that always pass: contract queries, ME IDs, transactions, balances, accounts and the node's state. */
export const REST_RULES: readonly RestRule[] = [
  { path: new RegExp(`^/cosmwasm/wasm/v1/contract/${ADDRESS}/smart/[A-Za-z0-9=_-]{1,16384}$`), query: [] },
  { path: /^\/metaearth\/did\/did$/, query: ["address"] },
  { path: /^\/cosmos\/tx\/v1beta1\/txs\/[0-9A-Fa-f]{64}$/, query: [] },
  { path: /^\/cosmos\/tx\/v1beta1\/txs$/, query: ["events", "order_by", "pagination.limit", "pagination.offset", "pagination.count_total", "page", "limit"] },
  { path: /^\/cosmos\/base\/tendermint\/v1beta1\/blocks\/latest$/, query: [] },
  { path: /^\/cosmos\/base\/node\/v1beta1\/config$/, query: [] },
  { path: new RegExp(`^/cosmos/bank/v1beta1/balances/${ADDRESS}(/by_denom)?$`), query: ["denom"] },
  { path: new RegExp(`^/cosmos/auth/v1beta1/accounts/${ADDRESS}$`), query: [] },
  { path: new RegExp(`^/cosmos/feegrant/v1beta1/allowance/${ADDRESS}/${ADDRESS}$`), query: [] },
];

/** The RPC methods that pass, each with the parameters it takes. */
const RPC_PARAMS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  abci_query: ["path", "data", "height", "prove"],
  broadcast_tx_sync: ["tx"],
  tx: ["hash", "prove"],
  tx_search: ["query", "prove", "page", "per_page", "order_by"],
};

/** The RPC methods that pass. */
export const RPC_METHODS: readonly string[] = Object.keys(RPC_PARAMS);

/** The fields of a JSON-RPC request, and all that is ever sent on. */
const RPC_FIELDS: readonly string[] = ["jsonrpc", "id", "method", "params"];

/** The ABCI query paths that always pass. */
export const ABCI_PATHS: readonly string[] = [
  "/cosmos.auth.v1beta1.Query/Account",
  "/cosmos.bank.v1beta1.Query/Balance",
  "/cosmos.tx.v1beta1.Service/Simulate",
  "/cosmwasm.wasm.v1.Query/SmartContractState",
  "/cosmos.feegrant.v1beta1.Query/Allowance",
];

/** Whether a REST GET may pass: a rule matches the whole path and takes every query key. */
export function restAllowed(path: string, search: URLSearchParams, extra: readonly RestRule[] = []): boolean {
  // The whole path has to match, so a rule written without `^` and `$` allows no more than it says.
  const rule = [...REST_RULES, ...extra].find((candidate) => path.match(candidate.path)?.[0] === path);
  if (rule === undefined) return false;
  for (const key of search.keys()) if (!rule.query.includes(key)) return false;
  return true;
}

/** What {@link rpcAllowed} decided. */
export type RpcCheck = { readonly ok: true; readonly method: string } | { readonly ok: false; readonly reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether one parsed JSON-RPC request body may pass.
 *
 * Every name is checked, not only the method: the node reads a field's name
 * without regard to case, so beside a harmless `method` a `Method` would be the
 * one it runs.
 */
export function rpcAllowed(body: unknown, extraAbci: readonly string[] = []): RpcCheck {
  const no = (reason: string): RpcCheck => ({ ok: false, reason });
  if (Array.isArray(body)) return no("batch requests are not forwarded");
  if (!isRecord(body)) return no("the body is not a JSON-RPC request");
  const { jsonrpc, id, method, params = {} } = body;
  if (jsonrpc !== "2.0" || typeof method !== "string" || (typeof id !== "string" && typeof id !== "number")) return no("the body is not a JSON-RPC 2.0 request with an id");
  if (!Object.keys(body).every((name) => RPC_FIELDS.includes(name))) return no("the request has a field JSON-RPC does not");
  if (!RPC_METHODS.includes(method)) return no(`method ${method} is not forwarded`);
  if (!isRecord(params)) return no("the parameters must be named");
  for (const [name, value] of Object.entries(params)) {
    if (!RPC_PARAMS[method]?.includes(name)) return no(`${method} takes no such parameter`);
    if (name === "prove") {
      if (value !== false) return no("proofs are not forwarded");
    } else if (typeof value !== "string" && typeof value !== "number") return no(`${name} must be text or a number`);
  }
  const path = params["path"];
  if (method === "abci_query" && !(typeof path === "string" && (ABCI_PATHS.includes(path) || extraAbci.includes(path)))) return no("that query path is not forwarded");
  return { ok: true, method };
}

/* ------------------------------------------------------------------ who is asking */

/**
 * Which header names the client, and which of its entries.
 *
 * `X-Forwarded-For` is a list, and a proxy that appends to it writes on the
 * right. Everything to the left of the entries your own proxies wrote came with
 * the request, so the client can put anything there. `hop` therefore counts
 * from the right: 1 (the default) is the entry written by the proxy that called
 * this server, 2 the one written by the proxy before it, and so on. Name only
 * hops your own infrastructure writes.
 *
 * What a host does with the header is the host's to say:
 *
 * - Vercel: "The public IP address of the client that made the request", and
 *   when another proxy stands in front "we currently overwrite the
 *   X-Forwarded-For header and do not forward external IPs", to prevent IP
 *   spoofing (vercel.com/docs/headers/request-headers, read 2026-12-24). It holds
 *   one address the client cannot write, so `{ header: "x-forwarded-for" }` is
 *   right there.
 * - A host or proxy that appends (nginx's `$proxy_add_x_forwarded_for`, most
 *   load balancers): one of them in front is `hop: 1`, two are `hop: 2`.
 * - Nothing in front: name no header. Whoever calls writes every header, so
 *   only the connection's own address says who they are.
 */
export interface ClientSource {
  /** The header that carries the client's address. */
  readonly header: string;
  /** Which entry, counted from the right. Default 1, the last. */
  readonly hop?: number;
}

/** The one key every request without a usable address is counted under. */
export const SHARED_CLIENT = "shared";

/**
 * The /64 network of an IPv6 address, or `undefined` when it is not one. One
 * customer holds at least that many addresses and can use a new one for every
 * request, so the network is the client. An IPv4 address written as IPv6 is
 * that IPv4 address.
 */
function networkOf(address: string): string | undefined {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address)?.[1];
  if (mapped !== undefined) return mapped;
  // An IPv4 address at the end stands for the last two groups, which are not part of the network.
  const halves = address.replace(/:\d{1,3}(?:\.\d{1,3}){3}$/, ":0:0").split("::");
  const groups = (half = ""): string[] => (half === "" ? [] : half.split(":"));
  const left = groups(halves[0]);
  const right = groups(halves[1]);
  const missing = 8 - left.length - right.length;
  if (halves.length > 2 || (halves.length === 2 ? missing < 1 : missing !== 0)) return undefined;
  const all = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return undefined;
  return `${all.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** The client behind an IP address as a proxy may write it: bare, or with a port, which is dropped because each new connection has another. */
function addressIn(text: string | null | undefined): string | undefined {
  const value = text?.trim().toLowerCase() ?? "";
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/.exec(value);
  if (v4 !== null) return v4[1];
  const v6 = /^\[([0-9a-f:.]{2,45})\](?::\d{1,5})?$/.exec(value)?.[1] ?? /^[0-9a-f:.]{2,45}$/.exec(value)?.[0];
  return v6?.includes(":") === true ? networkOf(v6) : undefined;
}

/**
 * The key a request is limited under: the address in the trusted header, or,
 * when no header is trusted, the address of the connection it came in on. An
 * IPv6 address counts as its /64 network.
 *
 * It never falls back from one to the other. A request whose trusted header is
 * missing, too short or not an address shares {@link SHARED_CLIENT} with every
 * other such request, so leaving the header out buys nothing.
 */
export function clientKey(request: Request, source?: ClientSource, connection?: string): string {
  if (source === undefined) return addressIn(connection) ?? SHARED_CLIENT;
  const hops = (request.headers.get(source.header) ?? "").split(",");
  return addressIn(hops[hops.length - (source.hop ?? 1)]) ?? SHARED_CLIENT;
}

/** Clients a limiter remembers at once; past it, the ones that came first are forgotten. */
const MAX_CLIENTS = 50_000;

type Windows = Map<string, { count: number; readonly resetAt: number }>;

/**
 * A fixed-window limiter per client key. In memory, so per server instance.
 *
 * Clients are kept in two halves, and the older half is dropped whole once
 * every window in it has ended, or the newer one is full. Nothing is deleted
 * one by one, so a new client costs the same however many there are.
 */
export class RateLimiter {
  readonly #limit: number;
  readonly #windowMs: number;
  #newer: Windows = new Map();
  #older: Windows = new Map();
  /** When the newer half was begun. */
  #begun = 0;

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** How many clients are remembered now. */
  get clients(): number {
    return this.#newer.size + this.#older.size;
  }

  /** `0` when the hit is allowed, else the milliseconds until the window resets. */
  take(key: string, now: number): number {
    const entry = this.#newer.get(key) ?? this.#older.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      if (now - this.#begun >= this.#windowMs || this.#newer.size >= MAX_CLIENTS / 2) {
        this.#older = this.#newer;
        this.#newer = new Map();
        this.#begun = now;
      }
      this.#newer.set(key, { count: 1, resetAt: now + this.#windowMs });
      return 0;
    }
    if (entry.count >= this.#limit) return entry.resetAt - now;
    entry.count += 1;
    return 0;
  }
}

/* ------------------------------------------------------------------ bodies */

/**
 * A body as UTF-8 text, or `undefined` when it is larger than `maxBytes`.
 *
 * A declared `content-length` above the cap is refused before anything is read;
 * a body without one is read until it passes the cap and then dropped, so one
 * request never makes the server hold more than the cap.
 */
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number, declared?: string | null): Promise<string | undefined> {
  if (declared !== undefined && declared !== null && declared !== "" && (!/^[0-9]{1,15}$/.test(declared) || Number(declared) > maxBytes)) return undefined;
  if (body === null) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/* ------------------------------------------------------------------ the handler */

/** The fetch the node is asked through; replaced in tests. */
export type UpstreamFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: "manual"; signal: AbortSignal }) => Promise<Response>;

/** How a proxy is set up. */
export interface ProxyOptions {
  /** The path it is mounted at, for example `/api/me-chain`. It answers `<basePath>/rest/...` and `<basePath>/rpc`. */
  readonly basePath: string;
  /** The node's REST base URL. Default: mainnet's published one. */
  readonly restUrl?: string;
  /** The node's RPC URL. Default: mainnet's published one. */
  readonly rpcUrl?: string;
  /** Where the client's address comes from. Default: no header is trusted (see {@link ClientSource}). */
  readonly client?: ClientSource;
  /** Reads per client per minute. Default {@link READS_PER_MINUTE}. */
  readonly readsPerMinute?: number;
  /** Broadcasts per client per minute. Default {@link BROADCASTS_PER_MINUTE}. */
  readonly broadcastsPerMinute?: number;
  /** REST paths of your own that may pass as well. */
  readonly allowRest?: readonly RestRule[];
  /** ABCI query paths of your own that may pass as well. */
  readonly allowAbci?: readonly string[];
  readonly fetch?: UpstreamFetch;
  readonly now?: () => number;
}

/** What a server knows about a request beyond the request itself. */
export interface ProxyContext {
  /** The address of the connection, used when no header is trusted. */
  readonly clientAddress?: string | undefined;
  /** Ignored: Next.js hands a route its parameters here, and the proxy reads the path itself. */
  readonly params?: unknown;
}

/** A proxy: give it the request, send back the response. It never throws. */
export type ProxyHandler = (request: Request, context?: ProxyContext) => Promise<Response>;

/** Every answer is JSON and is said to be: a node that sent a page of HTML must not have it run under this site's name. */
const JSON_HEADERS = { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-store" };

const json = (status: number, error: string, extra: Record<string, string> = {}): Response => new Response(JSON.stringify({ error }), { status, headers: { ...JSON_HEADERS, ...extra } });

const tooMany = (wait: number): Response => json(429, "too many requests; slow down", { "retry-after": String(Math.ceil(wait / 1000)) });

const trimmed = (url: string): string => url.replace(/\/+$/, "");

/** The segments after `/rest/`, decoded once and written back the way the node reads them, or `undefined` for a path that plays tricks. */
function nodePath(encoded: string): string | undefined {
  let segments: string[];
  try {
    segments = encoded.split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return `/${segments.map((segment) => encodeURIComponent(segment).replace(/%3D/g, "=")).join("/")}`;
}

/** Builds a proxy to ME Network's nodes (mainnet's, unless told otherwise). */
export function createChainProxy(options: ProxyOptions): ProxyHandler {
  const base = `/${options.basePath.replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "");
  const restUrl = trimmed(options.restUrl ?? ME_MAINNET.restUrl);
  const rpcUrl = trimmed(options.rpcUrl ?? ME_MAINNET.rpcUrl);
  const ask: UpstreamFetch = options.fetch ?? ((url, init) => fetch(url, { ...init, cache: "no-store" }));
  const now = options.now ?? Date.now;
  const reads = new RateLimiter(options.readsPerMinute ?? READS_PER_MINUTE, 60_000);
  const broadcasts = new RateLimiter(options.broadcastsPerMinute ?? BROADCASTS_PER_MINUTE, 60_000);

  async function forward(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
    try {
      // "manual", not "error": Cloudflare's workers know no "error".
      const upstream = await ask(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (upstream.type === "opaqueredirect" || (upstream.status >= 300 && upstream.status < 400)) return json(502, "ME Network's node sent the proxy to another address, which it does not follow");
      const text = await readCapped(upstream.body, MAX_UPSTREAM_BYTES);
      if (text === undefined) return json(502, "the node's answer was larger than the proxy forwards");
      // A status such as 204 takes no body at all, not even an empty one.
      return new Response(text === "" ? null : text, { status: upstream.status, headers: JSON_HEADERS });
    } catch {
      return json(502, "ME Network's node did not answer the proxy");
    }
  }

  async function rest(request: Request, encodedPath: string, search: URLSearchParams, client: string): Promise<Response> {
    if (request.method !== "GET") return json(405, "only GET is forwarded", { allow: "GET" });
    const wait = reads.take(client, now());
    if (wait > 0) return tooMany(wait);
    const path = nodePath(encodedPath);
    if (path === undefined || !restAllowed(path, search, options.allowRest)) return json(403, "that path is not forwarded");
    const query = search.toString();
    // A page may ask for the state at a past block; no other header of its own is passed on.
    const height = request.headers.get(HEIGHT_HEADER);
    if (height !== null && !/^[1-9][0-9]{0,14}$/.test(height)) return json(400, `${HEIGHT_HEADER} must be a block height`);
    return forward(`${restUrl}${path}${query === "" ? "" : `?${query}`}`, { method: "GET", headers: { accept: "application/json", ...(height === null ? {} : { [HEIGHT_HEADER]: height }) } });
  }

  /** A refused body cost this server its reading, so it counts as a read. */
  function refuseBody(client: string, status: number, reason: string): Response {
    const wait = reads.take(client, now());
    return wait > 0 ? tooMany(wait) : json(status, reason);
  }

  async function rpc(request: Request, client: string): Promise<Response> {
    if (request.method !== "POST") return json(405, "only POST is forwarded", { allow: "POST" });
    let text: string | undefined;
    try {
      text = await readCapped(request.body, MAX_RPC_BODY_BYTES, request.headers.get("content-length"));
    } catch {
      return refuseBody(client, 400, "the request ended before its body did");
    }
    if (text === undefined) return refuseBody(client, 413, "the request is larger than the proxy forwards");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return refuseBody(client, 400, "the body is not JSON");
    }
    const check = rpcAllowed(body, options.allowAbci);
    if (!check.ok) return refuseBody(client, 403, check.reason);
    const wait = (check.method === "broadcast_tx_sync" ? broadcasts : reads).take(client, now());
    if (wait > 0) return tooMany(wait);
    const { jsonrpc, id, method, params } = body as Record<string, unknown>;
    return forward(rpcUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc, id, method, params }) });
  }

  return async (request, context) => {
    const { pathname, searchParams } = new URL(request.url);
    const client = clientKey(request, options.client, context?.clientAddress);
    if (pathname === `${base}/rpc`) return rpc(request, client);
    if (pathname.startsWith(`${base}/rest/`)) return rest(request, pathname.slice(`${base}/rest/`.length), searchParams, client);
    return json(404, `this proxy answers ${base}/rest/ and ${base}/rpc`);
  };
}

/* ------------------------------------------------------------------ a plain Node server */

/** The part of Node's `IncomingMessage` the listener reads (Express's request too). */
export interface NodeRequest extends AsyncIterable<Uint8Array> {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  /** Express keeps the whole path here when the listener is mounted under a prefix. */
  readonly originalUrl?: string | undefined;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly socket: { readonly remoteAddress?: string | undefined };
  destroy(): unknown;
}

/** The part of Node's `ServerResponse` the listener writes. */
export interface NodeResponse {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(body: string): unknown;
  end(): unknown;
}

/** How long a caller may go on sending a body that was already refused. */
const LINGER_MS = 2_000;

/**
 * Reads and drops what is left of a body. Closing on a caller who is still
 * sending can lose the answer, and a connection nobody reads never closes, so
 * the rest is read for a moment and then the connection is closed.
 */
async function dropRest(request: NodeRequest, chunks: AsyncIterator<Uint8Array>): Promise<void> {
  const late = setTimeout(() => request.destroy(), LINGER_MS);
  try {
    while ((await chunks.next()).done !== true);
  } catch {
    // The connection is closed.
  } finally {
    clearTimeout(late);
  }
}

/** The request's body as a stream the fetch types take. */
function streamOf(chunks: AsyncIterator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done === true) controller.close();
      else controller.enqueue(value);
    },
    // Ending the iterator would close the socket the refusal still has to go out on; `dropRest` sees to what is left.
    cancel: () => undefined,
  });
}

/**
 * A request listener for `http.createServer` (or Express) over a proxy. The
 * client is the address of the connection, unless the proxy trusts a header.
 */
export function nodeListener(proxy: ProxyHandler): (request: NodeRequest, response: NodeResponse) => void {
  const answer = async (request: NodeRequest, chunks: AsyncIterator<Uint8Array>): Promise<Response> => {
    const method = request.method ?? "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const init: RequestInit & { duplex?: "half" } = method === "GET" || method === "HEAD" ? { method, headers } : { method, headers, body: streamOf(chunks), duplex: "half" };
    // Only the path and the query are read, so the host is a placeholder.
    return proxy(new Request(new URL(request.originalUrl ?? request.url ?? "/", "http://localhost"), init), { clientAddress: request.socket.remoteAddress });
  };
  return (request, response) => {
    const chunks = request[Symbol.asyncIterator]();
    void answer(request, chunks)
      .catch(() => json(400, "the request could not be read"))
      .then(async (made) => {
        const text = await made.text();
        response.writeHead(made.status, { ...Object.fromEntries(made.headers), "content-length": String(new TextEncoder().encode(text).length) });
        // The whole answer is out before the rest of the body is looked at, and `end` comes after it: it may close the connection.
        if (text !== "") response.write(text);
        await dropRest(request, chunks);
        response.end();
      });
  };
}
