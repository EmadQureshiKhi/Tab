import assert from "node:assert/strict";
import { test } from "node:test";

import { attributesOf, eventsOf, txAbsent, txHashOf } from "../dist/index.js";

test("a transaction hash is 64 hex digits, with or without 0x, and comes back upper-cased", () => {
  assert.equal(txHashOf(` 0x${"ab".repeat(32)} `), "AB".repeat(32));
  for (const bad of ["", "ab", "g".repeat(64), 7, null, undefined]) assert.equal(txHashOf(bad), undefined);
});

test("only the node's own not-found is an absent transaction; an outage is not", () => {
  assert.equal(txAbsent({ status: 404, body: null }), true);
  assert.equal(txAbsent({ status: 500, body: { code: 5 } }), true);
  assert.equal(txAbsent({ status: 400, body: { message: "tx not found: ABC" } }), true);
  assert.equal(txAbsent({ status: 502, body: "bad gateway" }), false);
  assert.equal(txAbsent({ status: 200, body: { message: "not found" } }), false);
});

test("events are read loosely: other shapes are left out, a repeated key keeps its last value", () => {
  assert.deepEqual(eventsOf(null), []);
  assert.deepEqual(eventsOf({ events: [7, { type: 1 }, { type: "a" }, { type: "b", attributes: [{ key: "k", value: "1" }, { key: "k", value: null }, 3] }] }), [
    { type: "a", attributes: [] },
    { type: "b", attributes: [{ key: "k", value: "1" }, { key: "k", value: "" }] },
  ]);
  assert.deepEqual(attributesOf({ attributes: [{ key: "k", value: "1" }, { key: "k", value: "2" }, { key: 3 }] }), { k: "2" });
});
