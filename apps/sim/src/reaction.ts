import type { DelayTable } from "./scenario.js";

/** The probability a party with this reaction table acts within `window` seconds (uniform inside each bucket). */
export function inTime(delays: DelayTable, window: number): number {
  const total = delays.reduce((a, [, w]) => a + w, 0);
  let p = 0;
  let start = 0;
  for (const [end, weight] of delays) {
    const share = end <= window ? 1 : window <= start ? 0 : (window - start) / (end - start);
    p += (weight / total) * share;
    start = end;
  }
  return p;
}
