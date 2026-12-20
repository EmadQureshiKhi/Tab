/**
 * Claims bound to their request, end to end: the SDK's claim signer against
 * the real gateway wiring over the stand-in book, at tab-book 0.6.0 (which
 * takes them) and 0.5.0 (which does not).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { bookTakesRequestHashes } from "@tabai/sdk";

import { value, world } from "./helpers.mjs";

const SERVICE = "tab.demo.a";
const TOOL = "quote.generate";
const URL = `http://gateway.test/${SERVICE}/meter/${TOOL}`;
const BODY = JSON.stringify({ topic: "credit" });

/** Headers for one call signed over `body` and `url` by `signer`. */
async function headersFor(w, signer, body = BODY, url = URL) {
  return { "Tab-Agent": w.agent, ...value(await signer({ agent: w.agent, serviceId: SERVICE, tool: TOOL, units: 1, method: "POST", url, body })) };
}

const post = (w, headers, body = BODY, url = URL) =>
  w.gateway.app.request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

/** The items of the last `record_deliveries` the book accepted. */
const lastRecorded = (w) => {
  const entry = w.chain.executed.filter((e) => e.ok && e.msg?.record_deliveries !== undefined).at(-1);
  return entry?.msg.record_deliveries.items ?? [];
};

test("a claim bound to its request is served, and recorded with its hash, by a 0.6.0 book", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const headers = await headersFor(w, w.signerFor(w.agentKey, { bindRequests: true }));
  assert.match(headers["Tab-Claim-Request-Hash"], /^[0-9a-f]{64}$/);
  const res = await post(w, headers);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(w.calls.length, 1);
  value(await w.gateway.queue.drain());
  const [item] = lastRecorded(w);
  assert.equal(item.request_hash, headers["Tab-Claim-Request-Hash"]);
  assert.equal(w.chain.tabs.size, 1);
  assert.ok(w.chain.txs.at(-1).events.some((e) => e.type === "wasm-tab_delivery_request"));
});

test("a bound claim sent with another body or another path is refused before any work", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const signer = w.signerFor(w.agentKey, { bindRequests: true });
  const tampered = await post(w, await headersFor(w, signer), JSON.stringify({ topic: "something else" }));
  assert.equal((await tampered.json()).error.code, "CLAIM_REQUEST_MISMATCH");
  const moved = await post(w, await headersFor(w, signer), BODY, `${URL}?again=1`);
  assert.equal((await moved.json()).error.code, "CLAIM_REQUEST_MISMATCH");
  assert.equal(w.calls.length, 0, "nothing was served");
  assert.equal(w.gateway.queue.size(), 0, "nothing was charged");
  // The same signer's next claim, for the request actually sent, is served.
  const res = await post(w, await headersFor(w, signer, BODY, `${URL}?again=1`), BODY, `${URL}?again=1`);
  assert.equal(res.status, 200, await res.clone().text());
});

test("a 0.5.0 book takes no bound claims: the gateway refuses them and serves plain ones", async () => {
  const w = await world();
  const bound = await post(w, await headersFor(w, w.signerFor(w.agentKey, { bindRequests: true })));
  assert.equal((await bound.json()).error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(w.calls.length, 0);
  const plain = await post(w, await headersFor(w, w.signer));
  assert.equal(plain.status, 200);
  value(await w.gateway.queue.drain());
  assert.equal("request_hash" in lastRecorded(w)[0], false, "the field is left out for an older book");
});

test("an agent that binds only when the book takes it works against both versions", async () => {
  for (const [bookVersion, binds] of [["0.6.0", true], ["0.5.0", false]]) {
    const w = await world({ bookVersion });
    const signer = w.signerFor(w.agentKey, { bindRequests: bookTakesRequestHashes(w.chain, w.chain.book) });
    const headers = await headersFor(w, signer);
    assert.equal("Tab-Claim-Request-Hash" in headers, binds, bookVersion);
    const res = await post(w, headers);
    assert.equal(res.status, 200, `${bookVersion}: ${await res.clone().text()}`);
    value(await w.gateway.queue.drain());
    assert.equal(w.gateway.queue.size(), 0);
    assert.equal(w.gateway.unrecorded.length, 0);
  }
});

test("an owner whose ME ID cannot be read is recorded on a later flush, not dropped", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const res = await post(w, await headersFor(w, w.signer));
  assert.equal(res.status, 200);
  w.chain.setMeId(w.owner.address, "fail");
  const first = value(await w.gateway.queue.flush());
  assert.deepEqual(first.rejected.map((r) => r.reason), ["owner_me_id_unreadable"]);
  assert.equal(w.gateway.queue.size(), 1, "kept for the next flush");
  assert.equal(w.gateway.unrecorded.length, 0);
  w.chain.setMeId(w.owner.address, { did: "2612129581092", active: true, kycLevel: 2, regionId: "me_earth" });
  const second = value(await w.gateway.queue.flush());
  assert.equal(second.recorded.length, 1);
  assert.equal(w.gateway.queue.size(), 0);
});

test("an item whose owner stays unreadable is retried twice, then reported", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);
  w.chain.setMeId(w.owner.address, "fail");
  for (let i = 0; i < 3; i += 1) value(await w.gateway.queue.flush());
  assert.equal(w.gateway.queue.size(), 0);
  assert.deepEqual(w.gateway.unrecorded.map((u) => u.reason), ["owner_me_id_unreadable"]);
});

test("an agent its owner limited to other services is refused before any work", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  w.chain.agents.get(w.agent).services = ["tab.demo.b"];
  const refused = await post(w, await headersFor(w, w.signer));
  assert.equal((await refused.json()).error.code, "AUTHORISATION_MISSING");
  assert.equal(w.calls.length, 0);
  w.chain.agents.get(w.agent).services = [SERVICE];
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);
});
