// The REST reads of `pnpm verify:chain` (scripts/verify-onchain-code.mjs):
// one dropped connection or server error must not fail a run, and an answer
// that is final (a not-found, a 4xx) is not retried. Runs with a stand-in
// fetch and clock, so it needs no network.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { test } from "node:test";
import { REST_ATTEMPTS, rest, restBackoffMs } from "../../scripts/verify-onchain-code.mjs";

/** A fetch that answers each call with the next entry: an Error is thrown, a pair is a response. */
function scripted(answers) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const next = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    const [status, text] = next;
    return { status, text: async () => text };
  };
  return { fetch, calls };
}

test("a read that fails twice on the network and then answers succeeds", async () => {
  const waits = [];
  const { fetch, calls } = scripted([new Error("fetch failed"), [502, "bad gateway"], [200, '{"ok":true}']]);
  const answer = await rest("mainnet", "/cosmos/base/node/v1beta1/config", { fetch, wait: async (ms) => waits.push(ms), unanswered: new Set() });
  assert.deepEqual(answer, { status: 200, body: { ok: true } });
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2_000, 4_000]);
});

test("the waits grow and are capped, and a node gone for good is reported after every attempt", async () => {
  assert.deepEqual(Array.from({ length: REST_ATTEMPTS - 1 }, (_, i) => restBackoffMs(i + 1)), [2_000, 4_000, 8_000, 16_000, 30_000]);
  const waits = [];
  const { fetch, calls } = scripted([new Error("fetch failed")]);
  const unanswered = new Set();
  const answer = await rest("testnet", "/x", { fetch, wait: async (ms) => waits.push(ms), unanswered });
  assert.deepEqual(answer, { status: 0, body: "fetch failed" });
  assert.equal(calls.length, REST_ATTEMPTS);
  assert.ok(waits.reduce((a, b) => a + b, 0) >= 60_000, "a minute-long outage is ridden out");
  // The next read on that network tries once, the other network still gets every attempt, and an answer restores the retries.
  assert.equal((await rest("testnet", "/y", { fetch, wait: async () => assert.fail("no wait"), unanswered })).status, 0);
  assert.equal(calls.length, REST_ATTEMPTS + 1);
  const other = scripted([new Error("fetch failed"), [200, "{}"]]);
  assert.equal((await rest("mainnet", "/y", { fetch: other.fetch, wait: async () => undefined, unanswered })).status, 200);
  const back = scripted([[200, "{}"]]);
  assert.equal((await rest("testnet", "/z", { fetch: back.fetch, wait: async () => undefined, unanswered })).status, 200);
  assert.deepEqual([...unanswered], []);
});

test("a not-found or a refusal is final at once", async () => {
  const notFound = scripted([[500, '{"code":2,"message":"codespace did code 111"}']]);
  assert.equal((await rest("mainnet", "/x", { fetch: notFound.fetch, wait: async () => assert.fail("no wait"), unanswered: new Set() })).status, 500);
  assert.equal(notFound.calls.length, 1);
  const refused = scripted([[400, "bad request"]]);
  assert.equal((await rest("mainnet", "/x", { fetch: refused.fetch, wait: async () => assert.fail("no wait"), unanswered: new Set() })).status, 400);
  assert.equal(refused.calls.length, 1);
});
