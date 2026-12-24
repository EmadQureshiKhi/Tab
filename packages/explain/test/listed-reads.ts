/** Every path a test's explanations asked a node for, held to `EXPLAIN_READS`. */

import assert from "node:assert/strict";

import { EXPLAIN_READS } from "../src/index.js";

export const isListed = (path: string): boolean => {
  const url = new URL(path, "http://node.test");
  return EXPLAIN_READS.some((read) => read.path.test(url.pathname) && [...url.searchParams.keys()].every((key) => read.query.includes(key)));
};

export function assertListed(asked: ReadonlySet<string>, atLeast: number): void {
  assert.ok(asked.size >= atLeast, `only ${asked.size} paths were asked for`);
  assert.deepEqual([...asked].filter((path) => !isListed(path)), []);
}
