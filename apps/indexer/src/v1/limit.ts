/**
 * How much of the public API one client may use, counted in this process's
 * memory: a fixed one-minute window of points per client. Most requests cost
 * one point; the few that read the chain or send a request of their own cost
 * more (`cost` in `routes.ts`).
 *
 * The client is the socket's peer, or, with `INDEXER_TRUST_PROXY=1`, the last
 * hop of `X-Forwarded-For`: the one the proxy in front wrote. The hops before
 * it are whatever the caller sent and are never read. An IPv6 client is its
 * /64, because one customer holds at least that many addresses.
 *
 * Every answer states the policy and what is left in the `RateLimit-Policy`
 * and `RateLimit` headers (draft-ietf-httpapi-ratelimit-headers), and a refusal
 * says when to come back in `Retry-After`.
 */

import { isIP } from "node:net";

import type { Context } from "hono";

export const DEFAULT_PER_MINUTE = 120;
const WINDOW_MS = 60_000;
/** Clients remembered at once; past it the ones that came first are forgotten. */
const MAX_CLIENTS = 50_000;

export interface Allowance {
  readonly allowed: boolean;
  readonly remaining: number;
  /** Seconds until the window ends. */
  readonly resetSeconds: number;
}

type Windows = Map<string, { readonly start: number; used: number }>;

export class RateLimiter {
  readonly perMinute: number;
  readonly #now: () => number;
  // In two halves, the older dropped whole once every window in it has ended or the newer is full:
  // clients forgotten one by one would leave the map stepping over them on every new client.
  #newer: Windows = new Map();
  #older: Windows = new Map();
  /** When the newer half was begun. */
  #begun = 0;

  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.#now = now;
  }

  take(client: string, cost: number): Allowance {
    const at = this.#now();
    let window = this.#newer.get(client) ?? this.#older.get(client);
    if (window === undefined || at - window.start >= WINDOW_MS || at < window.start) {
      window = { start: at, used: 0 };
      if (at - this.#begun >= WINDOW_MS || at < this.#begun || this.#newer.size >= MAX_CLIENTS / 2) {
        this.#older = this.#newer;
        this.#newer = new Map();
        this.#begun = at;
      }
      this.#newer.set(client, window);
    }
    const resetSeconds = Math.max(1, Math.ceil((window.start + WINDOW_MS - at) / 1000));
    if (window.used + cost > this.perMinute) return { allowed: false, remaining: Math.max(0, this.perMinute - window.used), resetSeconds };
    window.used += cost;
    return { allowed: true, remaining: this.perMinute - window.used, resetSeconds };
  }

  get clients(): number {
    return this.#newer.size + this.#older.size;
  }

  headers(allowance: Allowance): Record<string, string> {
    return {
      "RateLimit-Policy": `"default";q=${this.perMinute};w=${WINDOW_MS / 1000}`,
      RateLimit: `"default";r=${allowance.remaining};t=${allowance.resetSeconds}`,
    };
  }
}

/** The first four groups of an IPv6 address, or an IPv4 address as it is. */
function network(address: string): string {
  const plain = address.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain)?.[1];
  if (mapped !== undefined) return mapped;
  if (isIP(plain) !== 6) return plain;
  const [head = "", tail] = plain.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Who a request counts against. */
export function clientOf(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const last = (c.req.header("x-forwarded-for") ?? "").split(",").at(-1)?.trim() ?? "";
    if (isIP(last) !== 0) return network(last);
  }
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return network(incoming?.socket?.remoteAddress ?? "unknown");
}
