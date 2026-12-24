/** Your rule for who gets what. Replace it with your own: equal shares, fixed prizes, hours worked. */

/**
 * Shares `pool` base units by points, to the last unit.
 *
 * Whole units only, so the shares never add up to more than the pool. What
 * rounding leaves over goes one unit at a time to those it cost the most.
 */
export function splitByPoints(helpers, pool) {
  if (typeof pool !== "bigint" || pool <= 0n) throw new Error("the pool must be more than nothing");
  if (helpers.length === 0) throw new Error("there is nobody to pay");
  const seen = new Set();
  for (const { address, points } of helpers) {
    if (!Number.isSafeInteger(points) || points < 1) throw new Error(`${JSON.stringify(address)} needs a whole number of points, at least 1`);
    if (seen.has(address)) throw new Error(`${JSON.stringify(address)} is listed twice: add its points together`);
    seen.add(address);
  }
  const all = helpers.reduce((sum, { points }) => sum + BigInt(points), 0n);
  const shares = helpers.map(({ points }, index) => ({ index, units: (pool * BigInt(points)) / all, lost: (pool * BigInt(points)) % all }));
  let left = pool - shares.reduce((sum, { units }) => sum + units, 0n);
  for (const share of [...shares].sort((a, b) => (a.lost === b.lost ? a.index - b.index : a.lost > b.lost ? -1 : 1))) {
    if (left === 0n) break;
    share.units += 1n;
    left -= 1n;
  }
  return helpers.map(({ address, note }, index) => ({ address, baseAmount: shares[index].units, ...(note === undefined ? {} : { note }) }));
}

/** `"1.25"` coins in base units. MEC has 8 decimals and USDT has 6. */
export function unitsOf(coins, denom) {
  const decimals = { umec: 8, uusdt: 6 }[denom];
  const [, whole, fraction = ""] = /^(\d+)(?:\.(\d+))?$/.exec(String(coins)) ?? [];
  if (decimals === undefined || whole === undefined || fraction.length > decimals) throw new Error(`${coins} ${denom} is not an amount`);
  return BigInt(whole + fraction.padEnd(decimals, "0"));
}
