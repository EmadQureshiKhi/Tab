/**
 * A fixed one-minute window per key, in memory: how many requests one address
 * may send before anything is read from the chain for it, and how many signed
 * calls one agent may make.
 */

export interface MinuteLimiter {
  /** Counts one request for `key`; the seconds to wait when it is over the limit, else 0. */
  take(key: string): number;
}

const MINUTE_MS = 60_000;
/** Windows kept before the finished ones are dropped. */
const MAX_KEYS = 10_000;

export function createMinuteLimiter(perMinute: number, now: () => number = Date.now): MinuteLimiter {
  const windows = new Map<string, { readonly start: number; count: number }>();
  return {
    take(key) {
      const at = now();
      let window = windows.get(key);
      if (window === undefined || at - window.start >= MINUTE_MS) {
        if (windows.size >= MAX_KEYS) {
          for (const [known, value] of windows) if (at - value.start >= MINUTE_MS) windows.delete(known);
          // Still full of live windows: the oldest goes, so the map never grows without bound.
          const oldest = windows.keys().next().value;
          if (windows.size >= MAX_KEYS && oldest !== undefined) windows.delete(oldest);
        }
        window = { start: at, count: 0 };
        windows.set(key, window);
      }
      window.count += 1;
      return window.count > perMinute ? Math.max(1, Math.ceil((window.start + MINUTE_MS - at) / 1000)) : 0;
    },
  };
}
