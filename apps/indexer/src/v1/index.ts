/**
 * `/v1`: the public face of the index, for projects that are not Tab.
 *
 * Mounted beside the unversioned routes, which belong to Tab's own app, keeper
 * and published SDK and keep their shapes. Browser access, the rate limit,
 * the caching rules and the one error shape live here and touch nothing
 * outside `/v1`.
 *
 * Reads run on the pool the caller gives; `main.ts` gives one of its own with
 * a statement timeout, so nothing asked here can hold the connections the
 * ingest needs or run for long. The unversioned routes have neither bound:
 * they read on the ingest's own pool, and no one counts their callers. The app
 * asks from its server, the keeper and the AI service from theirs, so a limit
 * by address would count all their users as one, and they read whole trees of
 * payouts, which take longer than a stranger's query may.
 */

import type { MeNetwork } from "@tabai/shared";
import { Hono, type Context } from "hono";

import type { ContractSet } from "../config.js";
import { createConnectApi, type CountRequest } from "../connect/api.js";
import { computeCredit } from "../credit.js";
import type { Sql } from "../db.js";
import type { IndexView } from "../reads.js";
import { createReads } from "../reads.js";
import type { IndexerStatus } from "../service.js";
import type { CreditChain } from "../source.js";
import type { WebhookApi } from "../webhooks/api.js";
import { CONNECT_ROUTES, type ConnectRoute } from "./connect-routes.js";
import { busy, check, failure, missing, readParameters, Refusal, Remembered } from "./http.js";
import { clientOf, DEFAULT_PER_MINUTE, RateLimiter } from "./limit.js";
import { openApiDocument } from "./openapi.js";
import { htmlPage, readSample } from "./page.js";
import { createRoutes, type Sample, type V1Context } from "./routes.js";
import { WEBHOOK_ROUTES } from "./webhook-routes.js";

export interface V1Deps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  readonly status: () => IndexerStatus;
  readonly credit?: CreditChain | undefined;
  readonly stream?: string | undefined;
  readonly contracts?: ContractSet | undefined;
  /** Points per client per minute. */
  readonly perMinute?: number | undefined;
  /** Behind a proxy that appends the caller to `X-Forwarded-For` (Cloud Run does). */
  readonly trustProxy?: boolean | undefined;
  /** Absent, the webhook routes answer 503 and the rest is unchanged. */
  readonly webhooks?: WebhookApi | undefined;
  /** The clock the limiter and the caches use, milliseconds. */
  readonly nowMs?: (() => number) | undefined;
  /** Where an unexpected failure is reported; the caller only learns that there was one. */
  readonly report?: (error: unknown, path: string) => void;
}

/** Each webhook request reads several tables, and two of them send a request of their own. */
export const WEBHOOK_COST = 10;
/** What a call to Connect that names no request, or is not signed or worded right, costs of its own allowance. */
export const MISS_COST = 6;
const MISSES: ReadonlySet<number> = new Set([400, 403, 404, 413]);
/** The largest body a request may have. */
const MAX_BODY_BYTES = 8 * 1024;

/** Writes a failure to the log as `event`: the caller is told only that there was one. */
export const reportAs = (event: string) => (error: unknown, path: string): void => {
  process.stderr.write(`${JSON.stringify({ level: "error", event, path, message: error instanceof Error ? error.message.slice(0, 500) : String(error) })}\n`);
};

/** Postgres stopped the statement at the pool's limit. */
const timedOut = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "57014";

async function readBody(c: Context): Promise<unknown> {
  const reader = c.req.raw.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (reader !== undefined) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Refusal({ category: "VALIDATION", code: "BODY_TOO_LARGE", message: `a request body is at most ${MAX_BODY_BYTES} bytes`, retryable: false, details: { field: "body" } }, { status: 413 });
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new Refusal({ category: "VALIDATION", code: "BODY_INVALID", message: "the body is not JSON", retryable: false, details: { field: "body" } });
  }
}

export function createV1(deps: V1Deps): Hono {
  const app = new Hono();
  const { sql, network } = deps;
  const reads = createReads({ sql, network, status: deps.status, ...(deps.stream === undefined ? {} : { stream: deps.stream }) });
  const limiter = new RateLimiter(deps.perMinute ?? DEFAULT_PER_MINUTE, deps.nowMs);
  const report = deps.report ?? reportAs("v1_failed");
  const routes = createRoutes();
  const samples = new Remembered<Sample>(60_000, deps.nowMs === undefined ? {} : { now: deps.nowMs });
  const context: V1Context = {
    reads,
    contracts: deps.contracts ?? {},
    credit: (did, denom) => computeCredit(sql, deps.credit, did, denom, reads.stream),
    webhooks: { enabled: deps.webhooks !== undefined, audience: deps.webhooks?.audience ?? null },
  };
  const document = JSON.stringify(openApiDocument({ routes, chainId: network.chainId, perMinute: limiter.perMinute, webhookCost: WEBHOOK_COST }));

  const isWebhook = (c: Context): boolean => /\/webhooks(\/|$)/.test(c.req.path);
  const connect = createConnectApi({ sql, network, book: deps.contracts?.book, ...(deps.nowMs === undefined ? {} : { now: () => Math.floor((deps.nowMs as () => number)() / 1000) }) });

  // Any page may read, and the page on which a person approves a request to connect may write to it; nothing here
  // depends on who is asking, and no cookie is ever read. Webhook requests are not for browsers.
  app.use("*", async (c, next) => {
    if (!isWebhook(c)) {
      c.header("Access-Control-Allow-Origin", "*");
      c.header("Access-Control-Expose-Headers", "RateLimit, RateLimit-Policy, Retry-After");
      if (c.req.method === "OPTIONS") {
        c.header("Access-Control-Allow-Methods", /\/connect\//.test(c.req.path) ? "GET, HEAD, POST, OPTIONS" : "GET, HEAD, OPTIONS");
        c.header("Access-Control-Allow-Headers", "*");
        c.header("Access-Control-Max-Age", "86400");
        return c.body(null, 204);
      }
    }
    await next();
  });

  /** Takes the request's points, or refuses it. */
  const spend = (c: Context, cost: number, client = clientOf(c, deps.trustProxy ?? false)): void => {
    const allowance = limiter.take(client, cost);
    for (const [name, value] of Object.entries(limiter.headers(allowance))) c.header(name, value);
    if (allowance.allowed) return;
    throw new Refusal(
      { category: "LIMIT", code: "RATE_LIMITED", message: `this client may use ${limiter.perMinute} points a minute, and this request costs ${cost}`, retryable: true },
      { status: 429, retryAfterSeconds: allowance.resetSeconds },
    );
  };
  const cacheFor = (c: Context, seconds: number): void => c.header("Cache-Control", seconds === 0 ? "no-store" : `public, max-age=${seconds}`);
  const envelope = ({ lastHeight, head, lagBlocks }: IndexView) => ({ chainId: network.chainId, height: lastHeight, head, lagBlocks });

  app.onError((error, c) => {
    if (error instanceof Refusal) return failure(c, error);
    report(error, c.req.path);
    if (timedOut(error)) return failure(c, busy("READ_TIMED_OUT", "the read took too long; ask for less at a time, or again later", 5));
    return failure(c, new Refusal({ category: "INTERNAL", code: "READ_FAILED", message: "this service failed to answer; try again", retryable: true }));
  });

  app.get("/", async (c) => {
    spend(c, 1);
    const sample = await samples.get("sample", () => readSample(sql));
    cacheFor(c, 60);
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    return c.html(htmlPage({ routes, sample, network: network.name, chainId: network.chainId, perMinute: limiter.perMinute, webhooks: deps.webhooks !== undefined }));
  });

  app.get("/openapi.json", (c) => {
    spend(c, 1);
    cacheFor(c, 300);
    return c.body(document, 200, { "content-type": "application/json; charset=utf-8" });
  });

  for (const route of routes) {
    app.get(route.path.replace(/\{(\w+)\}/g, ":$1"), async (c) => {
      spend(c, route.cost);
      const params = readParameters(route.params, c.req.param() as Record<string, string>);
      const query = readParameters(route.query, c.req.queries());
      // Read first: what the answer holds is then never older than the height it names.
      const index = envelope(await reads.index());
      const { data, nextCursor, hasMore } = await route.handle(params as never, query as never, context);
      cacheFor(c, route.maxAge);
      return c.json({ index, data, ...(nextCursor === undefined ? {} : { nextCursor }), ...(hasMore === undefined ? {} : { hasMore }) });
    });
  }

  for (const route of WEBHOOK_ROUTES) {
    app.post(route.path.replace(/\{(\w+)\}/g, ":$1"), async (c) => {
      spend(c, WEBHOOK_COST);
      c.header("Cache-Control", "no-store");
      if (deps.webhooks === undefined) {
        throw new Refusal({ category: "UNAVAILABLE", code: "WEBHOOKS_OFF", message: "this deployment does not send webhooks; poll /v1/events instead", retryable: false });
      }
      const params = readParameters(route.params, c.req.param() as Record<string, string>);
      const body = check(route.body, await readBody(c));
      const data = await deps.webhooks.handle(route.operation, (params as { id?: string }).id ?? null, body as never);
      return c.json({ data }, route.status);
    });
  }

  for (const route of CONNECT_ROUTES) {
    app.on(route.method, route.path.replace(/\{(\w+)\}/g, ":$1"), async (c) => {
      c.header("Cache-Control", "no-store");
      const client = clientOf(c, deps.trustProxy ?? false);
      // Wrong codes, keys and signatures have an allowance of their own, so guessing ends before anything is looked
      // up, and a server that polls for many customers from one address is held by none of theirs.
      // Leaving a request has one more of its own: a guess elsewhere on a website's address never keeps it from asking.
      const misses = `misses of ${client}${route.id === "createConnectRequest" ? " when leaving one" : ""}`;
      const spent = limiter.left(misses) < MISS_COST;
      try {
        const params = readParameters(route.params, c.req.param() as Record<string, string>) as { readonly code: string };
        const given = c.req.header("authorization");
        const readKey = given === undefined || route.readKey === "none" ? null : (/^Bearer ([!-~]{16,256})$/.exec(given)?.[1] ?? "");
        // The right read key is no guess, so it is heard whatever else came from its address; past the allowance a
        // wrong one, or a code that is none, learns nothing but that.
        const holds = async (): Promise<boolean> => readKey !== null && connect.holdsReadKey(params.code, readKey);
        const asker = spent ? await holds().catch(() => false) : await holds();
        if (spent && !asker) spend(c, MISS_COST, misses);
        if (!asker && (readKey !== null || route.readKey === "required")) {
          throw new Refusal({ category: "AUTHORISATION", code: "READ_KEY_INVALID", message: "this needs the request's own read key, as a bearer token", retryable: false });
        }
        if (asker) spend(c, 1, `request ${params.code}`);
        else if (route.id !== "createConnectRequest") spend(c, 1, client);
        const body = route.body === undefined ? undefined : check(route.body, await readBody(c));
        // An operator had to register a service to ask for it. An agent's key costs nothing to make, so its address counts.
        const count: CountRequest = (what, signer) => (what === "website" ? spend(c, 1, `signer ${signer}`) : spend(c, what === "agent" ? 10 : 1, client));
        return c.json({ data: await route.handle(connect, { params: params as never, body: body as never, asker, count }) }, route.status);
      } catch (error) {
        if (error instanceof Refusal && MISSES.has(error.status)) limiter.take(misses, MISS_COST);
        throw error;
      }
    });
  }

  app.all("*", (c) => {
    spend(c, 1);
    if (c.req.path === "/v1/") return c.redirect("/v1", 308);
    const known = [...routes.map((route) => ["GET", route.path] as const), ...WEBHOOK_ROUTES.map((route) => ["POST", route.path] as const), ...CONNECT_ROUTES.map((route) => [route.method, route.path] as const)].find(([method, path]) =>
      method !== c.req.method && new RegExp(`/v1${path.replace(/\{\w+\}/g, "[^/]+")}$`).test(c.req.path),
    );
    if (known !== undefined) {
      c.header("Allow", known[0]);
      throw new Refusal({ category: "VALIDATION", code: "METHOD_NOT_ALLOWED", message: `this route answers ${known[0]} only`, retryable: false }, { status: 405 });
    }
    throw missing("ROUTE_NOT_FOUND", "there is no such route; /v1 lists them");
  });
  return app;
}
