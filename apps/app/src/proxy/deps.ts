/**
 * The proxy's production wiring: mainnet's published endpoints, the global
 * fetch, and one limiter pair per server instance.
 */

import { ME_MAINNET } from "@tabai/shared";

import { RateLimiter, type ProxyDeps } from "./mainnet";

/** Reads per client per minute, and broadcasts per client per minute. */
export const READS_PER_MINUTE = 240;
export const BROADCASTS_PER_MINUTE = 12;

let deps: ProxyDeps | undefined;

export function productionProxyDeps(): ProxyDeps {
  deps ??= {
    restUpstream: ME_MAINNET.restUrl,
    rpcUpstream: ME_MAINNET.rpcUrl,
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    now: Date.now,
    reads: new RateLimiter(READS_PER_MINUTE, 60_000),
    broadcasts: new RateLimiter(BROADCASTS_PER_MINUTE, 60_000),
  };
  return deps;
}
