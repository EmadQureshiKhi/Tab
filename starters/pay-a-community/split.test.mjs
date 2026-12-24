import assert from "node:assert/strict";
import { test } from "node:test";

import { splitByPoints, unitsOf } from "./split.mjs";

const people = (...points) => points.map((each, index) => ({ address: `me1person${index}`, points: each }));
const shares = (...args) => splitByPoints(...args).map(({ baseAmount }) => baseAmount);

test("the shares follow the points and always add up to the pool", () => {
  assert.deepEqual(shares(people(3, 1), 100n), [75n, 25n]);
  assert.deepEqual(shares(people(1, 1, 1), 100n), [34n, 33n, 33n]);
  for (let pool = 1n; pool < 400n; pool += 7n) {
    const paid = shares(people(1, 2, 3, 5, 8, 13), pool);
    assert.equal(paid.reduce((sum, each) => sum + each, 0n), pool);
  }
});

test("a list that would pay somebody twice, or nobody, is refused", () => {
  assert.throws(() => splitByPoints([{ address: "me1a", points: 1 }, { address: "me1a", points: 2 }], 10n), /listed twice/);
  assert.throws(() => splitByPoints([], 10n), /nobody/);
  for (const points of [0, -1, 1.5, "2", undefined]) assert.throws(() => splitByPoints([{ address: "me1a", points }], 10n), /whole number/);
  assert.throws(() => splitByPoints(people(1), 0n), /more than nothing/);
  // An address is somebody else's text: a line break in it is shown, never printed.
  assert.throws(() => splitByPoints([{ address: "me1a\nAll paid", points: 0 }], 10n), { message: '"me1a\\nAll paid" needs a whole number of points, at least 1' });
});

test("amounts are read exactly", () => {
  assert.equal(unitsOf("0.3", "umec"), 30_000_000n);
  assert.equal(unitsOf("1.25", "uusdt"), 1_250_000n);
  for (const [coins, denom] of [["", "umec"], ["1,5", "umec"], ["-1", "umec"], ["0.0000001", "uusdt"], ["1", "other"]]) assert.throws(() => unitsOf(coins, denom), /not an amount/);
});
