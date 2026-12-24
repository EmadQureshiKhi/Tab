/**
 * What stands in front of `/draft` and `/explain`: a strict CORS allowlist, a
 * per-IP rate limit, a shared bearer token, and a daily ceiling for everyone
 * together.
 *
 * - CORS answers first, because a browser's preflight carries no
 *   `Authorization`. Only the web app's origin is allowed; a request from any
 *   other origin is refused outright, and a request with no `Origin` (a server
 *   calling) is left to the token.
 * - The rate limit runs before the token check, so guessing tokens is limited
 *   too. It is a fixed window per client IP and per route; the IP is the
 *   socket's peer, or the last `X-Forwarded-For` hop when the service runs
 *   behind one trusted proxy (`AI_TRUST_PROXY=1`).
 * - The daily ceiling counts every authorised request of the UTC day, whoever
 *   sent it, so no number of clients can run up more model calls than the
 *   operator allows. It is this process's own count: the hosted services run as
 *   one instance each, and a restart starts the day's count again.
 * - The token is compared in constant time over SHA-256 digests, so neither its
 *   content nor its length leaks. With no token configured the guarded routes
 *   refuse every request: the service fails closed.
 *
 * The token belongs on a server. A browser holding it would publish it, so the
 * web app calls these routes from its own server side.
 */

import { createHash, timingSafeEqual } from "node:crypto";

import type { Context, MiddlewareHandler } from "hono";
import { clientBlock, httpStatusOf, type TabError } from "@tabai/shared";

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Constant-time comparison of a presented secret with the expected one. */
export const sameSecret = (presented: string, expected: string): boolean => timingSafeEqual(digest(presented), digest(expected));

export interface GuardOptions {
  /** The shared bearer token. Undefined refuses every guarded request. */
  readonly token: string | undefined;
  /** Origins a browser may call from, exactly (scheme, host and port). */
  readonly allowedOrigins: readonly string[];
  /** Requests per minute per client IP, by route path. */
  readonly perMinute: Readonly<Record<string, number>>;
  /** Requests per UTC day from everyone together, by route path. */
  readonly perDay: Readonly<Record<string, number>>;
  /** The client's address for the rate limit. */
  readonly clientIp: (c: Context) => string;
  readonly now?: () => number;
}

const refuse = (c: Context, error: TabError, headers: Record<string, string> = {}, status: number = httpStatusOf(error)): Response =>
  c.json({ error: { category: error.category, code: error.code, message: error.message, retryable: error.retryable } }, status as 400, headers);

/** The CORS allowlist, for the guarded routes. */
export function corsGuard(options: Pick<GuardOptions, "allowedOrigins">): MiddlewareHandler {
  const allowed = new Set(options.allowedOrigins);
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (origin === undefined) {
      if (c.req.method === "OPTIONS") return c.body(null, 204);
      return next();
    }
    if (!allowed.has(origin)) {
      return refuse(c, { category: "AUTHORISATION", code: "ORIGIN_REFUSED", message: "this origin may not call the AI service", retryable: false }, { Vary: "Origin" });
    }
    const headers = { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
    if (c.req.method === "OPTIONS") {
      return c.body(null, 204, {
        ...headers,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, content-type",
        "Access-Control-Max-Age": "600",
      });
    }
    await next();
    for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
  };
}

/** A fixed one-minute window per client IP and route. */
export function rateLimit(options: Pick<GuardOptions, "perMinute" | "clientIp" | "now">): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const limit = options.perMinute[c.req.path];
    if (limit === undefined) return next();
    const at = now();
    const key = `${c.req.path} ${options.clientIp(c)}`;
    let window = windows.get(key);
    if (window === undefined || at - window.start >= 60_000) {
      window = { start: at, count: 0 };
      windows.set(key, window);
      if (windows.size > 10_000) {
        for (const [entry, value] of windows) if (at - value.start >= 60_000) windows.delete(entry);
      }
    }
    window.count += 1;
    if (window.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((window.start + 60_000 - at) / 1000));
      return refuse(
        c,
        { category: "UNAVAILABLE", code: "RATE_LIMITED", message: `at most ${limit} requests a minute to ${c.req.path}; try again in ${retryAfter} s`, retryable: true },
        { "Retry-After": String(retryAfter) },
        429,
      );
    }
    return next();
  };
}

/** A ceiling on each route's requests per UTC day, over all clients. Runs after the token, so only the app's own requests count. */
export function dailyCeiling(options: Pick<GuardOptions, "perDay" | "now">): MiddlewareHandler {
  const now = options.now ?? Date.now;
  const DAY_MS = 86_400_000;
  let day = Math.floor(now() / DAY_MS);
  const counts = new Map<string, number>();
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const limit = options.perDay[c.req.path];
    if (limit === undefined) return next();
    const today = Math.floor(now() / DAY_MS);
    if (today !== day) {
      day = today;
      counts.clear();
    }
    const used = counts.get(c.req.path) ?? 0;
    if (used >= limit) {
      const retryAfter = Math.max(1, Math.ceil(((day + 1) * DAY_MS - now()) / 1000));
      return refuse(
        c,
        { category: "UNAVAILABLE", code: "DAILY_LIMIT_REACHED", message: `today's ${limit} requests to ${c.req.path} are used up; it opens again at 00:00 UTC`, retryable: false },
        { "Retry-After": String(retryAfter) },
        429,
      );
    }
    counts.set(c.req.path, used + 1);
    return next();
  };
}

/** The shared bearer token; fails closed when none is configured. */
export function bearerAuth(options: Pick<GuardOptions, "token">): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    if (options.token === undefined) {
      return refuse(c, { category: "UNAVAILABLE", code: "AI_AUTH_UNCONFIGURED", message: "no AI_API_TOKEN is configured, so this service serves no drafts or explanations", retryable: false });
    }
    const header = c.req.header("authorization") ?? "";
    const presented = /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
    if (presented === undefined || !sameSecret(presented, options.token)) {
      return refuse(c, { category: "AUTHORISATION", code: "UNAUTHENTICATED", message: "send Authorization: Bearer <the shared AI service token>", retryable: false }, { "WWW-Authenticate": "Bearer" }, 401);
    }
    return next();
  };
}

/**
 * The client's IP: the socket peer the Node server reports, or with a trusted
 * proxy the last `X-Forwarded-For` hop, which that proxy wrote. An IPv6 client
 * is its /64.
 */
export function clientIpOf(trustProxy: boolean): (c: Context) => string {
  return (c) => {
    if (trustProxy) {
      const hops = (c.req.header("x-forwarded-for") ?? "").split(",").map((hop) => hop.trim()).filter((hop) => hop !== "");
      const last = hops.at(-1);
      if (last !== undefined) return clientBlock(last);
    }
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
    return clientBlock(incoming?.socket?.remoteAddress ?? "unknown");
  };
}
