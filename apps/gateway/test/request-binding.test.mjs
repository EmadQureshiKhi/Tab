/**
 * Claims bound to their request, end to end: the SDK's claim signer against
 * the real gateway wiring over the stand-in book, at tab-book 0.6.0 (which
 * takes them) and 0.5.0 (which does not).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { MeKey } from "@tabai/chain";
import { bookTakesRequestHashes, createTabToolset, readPaymentRequired, resolveTabMcpSettings } from "@trytabai/sdk";

import { MNEMONIC, value, world } from "./helpers.mjs";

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
  const error = (await refused.json()).error;
  assert.equal(error.code, "SERVICE_NOT_ALLOWED");
  assert.equal(refused.status, 403);
  assert.match(error.message, /only the owner can add it/);
  assert.equal(error.details.rejection, "authorisation_missing");
  assert.equal(w.calls.length, 0);
  w.chain.agents.get(w.agent).services = [SERVICE];
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);
});

// ---------------------------------------------------------------- both versions, and the migration between them

test("a v1 claim is recorded by a 0.5.0 book and a v2 claim by a 0.6.0 book, and 0.6.0 still records v1", async () => {
  for (const [bookVersion, bind, recordsHash] of [
    ["0.5.0", false, false],
    ["0.6.0", true, true],
    ["0.6.0", false, false],
  ]) {
    const w = await world({ bookVersion });
    const headers = await headersFor(w, w.signerFor(w.agentKey, { bindRequests: bind }));
    const res = await post(w, headers);
    assert.equal(res.status, 200, `${bookVersion} bound ${bind}: ${await res.clone().text()}`);
    const flushed = value(await w.gateway.queue.flush());
    assert.equal(flushed.recorded.length, 1, `${bookVersion} bound ${bind}`);
    assert.equal(flushed.rejected.length, 0);
    const [item] = lastRecorded(w);
    assert.equal("request_hash" in item, recordsHash);
    // The book verified the claim with the real verifier: the same digest the agent signed.
    const recorded = w.chain.txs.at(-1).events.find((e) => e.type === "wasm-tab_delivery_recorded");
    assert.ok(recorded, "a delivery was recorded");
  }
});

test("a migration from 0.5.0 to 0.6.0 breaks no call: queued plain claims land, and bound ones start once the gateway re-reads", async () => {
  const w = await world({ bookVersion: "0.5.0" });
  const binder = w.signerFor(w.agentKey, { bindRequests: true });
  // Before: a plain claim is served and queued, and a bound one is refused (the gateway reads 0.5.0 now).
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);
  assert.equal((await (await post(w, await headersFor(w, binder))).json()).error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(w.gateway.queue.size(), 1);

  // The migration applies while that plain claim still waits in the queue.
  w.chain.bookVersion = "0.6.0";
  // Right after the gateway's last read it does not read again (at most once every 10 s)...
  assert.equal((await (await post(w, await headersFor(w, binder))).json()).error.code, "REQUEST_HASH_UNSUPPORTED");
  // ...and after that a bound claim makes it read the book again, and is served.
  await w.advance(11);
  const bound = await post(w, await headersFor(w, binder));
  assert.equal(bound.status, 200, await bound.clone().text());
  // Plain claims are still served on 0.6.0 (a second later: this signer keeps its own nonces).
  await w.advance(1);
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);

  const flushed = value(await w.gateway.queue.flush());
  assert.equal(flushed.recorded.length, 3, "the plain claim queued under 0.5.0, the bound one and the later plain one");
  assert.equal(flushed.rejected.length, 0);
  assert.deepEqual(
    lastRecorded(w).map((item) => "request_hash" in item),
    [false, true, false],
  );
  assert.equal(w.gateway.unrecorded.length, 0);
});

test("an agent's cached read of the book catches up with a migration by itself", async () => {
  const w = await world({ bookVersion: "0.5.0" });
  const check = bookTakesRequestHashes(w.chain, w.chain.book, { now: () => w.clock.ms });
  const signer = w.signerFor(w.agentKey, { bindRequests: check });
  assert.equal("Tab-Claim-Request-Hash" in (await headersFor(w, signer)), false);
  w.chain.bookVersion = "0.6.0";
  // Within the cache's life the agent keeps signing plain claims, which 0.6.0 takes.
  const plain = await headersFor(w, signer);
  assert.equal("Tab-Claim-Request-Hash" in plain, false);
  assert.equal((await post(w, plain)).status, 200);
  value(await w.gateway.queue.drain());
  // Once it expires, the next claim is bound, and the gateway (which never read 0.5.0) serves it.
  await w.advance(301);
  const bound = await headersFor(w, signer);
  assert.equal("Tab-Claim-Request-Hash" in bound, true);
  assert.equal((await post(w, bound)).status, 200);
  value(await w.gateway.queue.drain());
  assert.equal(w.gateway.unrecorded.length, 0);
});

test("a delegate's bound claim is checked, served and recorded with its hash", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const delegate = value(await MeKey.fromMnemonic(MNEMONIC, { index: 9 }));
  w.chain.setDelegate(w.agent, delegate.pubkey, w.chain.time + 3_600);
  const signer = w.signerFor(delegate, { agent: w.agent, bindRequests: true });
  const headers = await headersFor(w, signer);
  assert.ok(headers["Tab-Claim-Delegate"]);
  assert.equal((await (await post(w, headers, JSON.stringify({ topic: "other" }))).json()).error.code, "CLAIM_REQUEST_MISMATCH");
  const res = await post(w, headers);
  assert.equal(res.status, 200, await res.clone().text());
  value(await w.gateway.queue.drain());
  const [item] = lastRecorded(w);
  assert.equal(item.request_hash, headers["Tab-Claim-Request-Hash"]);
  assert.equal(item.delegate_pubkey, headers["Tab-Claim-Delegate"]);
});

test("a bound claim served before a restart is recorded with its hash after it", async () => {
  const first = await world({ bookVersion: "0.6.0" });
  const headers = await headersFor(first, first.signerFor(first.agentKey, { bindRequests: true }));
  assert.equal((await post(first, headers)).status, 200);
  assert.equal(first.gateway.queue.size(), 1);
  await first.journal.settled();

  // A new process on the same data directory and chain.
  const second = await world({ chain: first.chain, dataDir: first.dataDir, bookVersion: "0.6.0" });
  assert.equal(await second.gateway.restore(), 1);
  const flushed = value(await second.gateway.queue.flush());
  assert.equal(flushed.recorded.length, 1);
  assert.equal(lastRecorded(second)[0].request_hash, headers["Tab-Claim-Request-Hash"]);
});

test("tab_call through the gateway binds on a 0.6.0 book, stays plain on 0.5.0, and both are recorded", async () => {
  for (const [bookVersion, binds] of [
    ["0.5.0", false],
    ["0.6.0", true],
  ]) {
    const w = await world({ bookVersion });
    const toolset = await toolsetFor(w);
    const sent = [];
    const fetchImpl = async (url, init) => {
      sent.push(new Headers(init.headers));
      return w.gateway.app.request(url, init);
    };
    const out = await createTabToolset({ ...toolset, fetchImpl }).call({ serviceId: SERVICE, tool: TOOL, arguments: { topic: "credit" } });
    assert.equal(out.ok, true, `${bookVersion}: ${JSON.stringify(out.error)}`);
    assert.equal(sent.length, 1, "one request, no retry");
    assert.equal(sent[0].has("Tab-Claim-Request-Hash"), binds, bookVersion);
    value(await w.gateway.queue.drain());
    assert.equal(w.gateway.unrecorded.length, 0);
    assert.equal("request_hash" in lastRecorded(w)[0], binds);
  }
});

test("tab_call against a gateway that refuses bound claims retries once with a plain claim, and then stays plain", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const toolset = await toolsetFor(w);
  const sent = [];
  // A service on code from before bound claims: it cannot check them and answers a bad signature.
  const fetchImpl = async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push(headers);
    if (headers.has("Tab-Claim-Request-Hash")) {
      return new Response(JSON.stringify({ ok: false, error: { category: "AUTHORISATION", code: "CLAIM_SIGNATURE_INVALID", message: "sign the claim with the agent's key", retryable: false } }), { status: 401 });
    }
    return w.gateway.app.request(url, init);
  };
  const tools = createTabToolset({ ...toolset, fetchImpl });
  const out = await tools.call({ serviceId: SERVICE, tool: TOOL, arguments: { topic: "credit" } });
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.deepEqual(sent.map((h) => h.has("Tab-Claim-Request-Hash")), [true, false]);
  // The next call to that service goes out plain at once.
  assert.equal((await tools.call({ serviceId: SERVICE, tool: TOOL, arguments: { topic: "again" } })).ok, true);
  assert.deepEqual(sent.map((h) => h.has("Tab-Claim-Request-Hash")), [true, false, false]);
});

test("a service that cannot take bound claims gets one plain retry, and plain claims after", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const toolset = await toolsetFor(w);
  const sent = [];
  // A service whose book client cannot read the book's version answers REQUEST_HASH_UNSUPPORTED.
  const fetchImpl = async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push(headers);
    if (headers.has("Tab-Claim-Request-Hash")) {
      return new Response(JSON.stringify({ ok: false, error: { category: "VALIDATION", code: "REQUEST_HASH_UNSUPPORTED", message: "no", retryable: false } }), { status: 400 });
    }
    return w.gateway.app.request(url, init);
  };
  const tools = createTabToolset({ ...toolset, fetchImpl });
  assert.equal((await tools.call({ serviceId: SERVICE, tool: TOOL, arguments: {} })).ok, true);
  await w.advance(1);
  assert.equal((await tools.call({ serviceId: SERVICE, tool: TOOL, arguments: {} })).ok, true);
  assert.deepEqual(sent.map((h) => h.has("Tab-Claim-Request-Hash")), [true, false, false]);
});

test("while the book's version cannot be read, a bound claim is refused retryably and tab_call goes plain", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  w.chain.rawQuery = async () => ({ ok: false, error: { category: "UPSTREAM", code: "QUERY_FAILED", message: "the node did not answer", retryable: true } });
  const refused = await post(w, await headersFor(w, w.signerFor(w.agentKey, { bindRequests: true })));
  const error = (await refused.json()).error;
  assert.equal(error.code, "BOOK_VERSION_UNREADABLE");
  assert.equal(error.retryable, true);
  assert.equal(refused.status, 503);
  assert.equal(w.calls.length, 0);
  // A plain claim needs no version read, so it is served all along.
  assert.equal((await post(w, await headersFor(w, w.signer))).status, 200);

  // The agent cannot read the version either, so it signs plain claims, and its calls go through.
  await w.advance(1);
  const toolset = await toolsetFor(w);
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(new Headers(init.headers));
    return w.gateway.app.request(url, init);
  };
  assert.equal((await createTabToolset({ ...toolset, fetchImpl }).call({ serviceId: SERVICE, tool: TOOL, arguments: {} })).ok, true);
  assert.deepEqual(sent.map((h) => h.has("Tab-Claim-Request-Hash")), [false]);

  // An agent that can read 0.6.0 binds, meets the gateway's refusal and calls again plain.
  delete w.chain.rawQuery;
  const gatewayDown = async (url, init) => {
    const headers = new Headers(init.headers);
    sent.push(headers);
    if (headers.has("Tab-Claim-Request-Hash")) {
      return new Response(JSON.stringify({ ok: false, error: { ...error, retryable: true } }), { status: 503 });
    }
    return w.gateway.app.request(url, init);
  };
  await w.advance(1);
  const out = await createTabToolset({ ...toolset, fetchImpl: gatewayDown }).call({ serviceId: SERVICE, tool: TOOL, arguments: {} });
  assert.equal(out.ok, true, JSON.stringify(out.error));
  assert.deepEqual(sent.slice(1).map((h) => h.has("Tab-Claim-Request-Hash")), [true, false]);
});

test("a refusal that is not about binding gets no second call", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  w.chain.agents.get(w.agent).services = ["tab.demo.b"];
  const toolset = await toolsetFor(w);
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(new Headers(init.headers));
    return w.gateway.app.request(url, init);
  };
  const out = await createTabToolset({ ...toolset, fetchImpl }).call({ serviceId: SERVICE, tool: TOOL, arguments: {} });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, "SERVICE_NOT_ALLOWED");
  assert.equal(out.error.fix, `tab agent update ${w.agent} --services tab.demo.b,${SERVICE}`);
  assert.match(out.error.message, /only the owner can add it/);
  assert.equal(sent.length, 1);
});

test("a prepaid call checks a bound claim like a metered one, at both versions", async () => {
  for (const bookVersion of ["0.5.0", "0.6.0"]) {
    const w = await world({ limit: 0n, bookVersion });
    const refused = await post(w, await headersFor(w, w.signer));
    assert.equal(refused.status, 402, bookVersion);
    const offer = value(readPaymentRequired(refused.headers)).accepts[0];
    const proof = await w.pay(offer);
    await w.advance(1);
    const binder = w.signerFor(w.agentKey, { bindRequests: true });
    const bound = await post(w, { ...(await headersFor(w, binder)), ...proof });
    if (bookVersion === "0.5.0") {
      assert.equal((await bound.json()).error.code, "REQUEST_HASH_UNSUPPORTED");
      assert.equal(w.calls.length, 0);
      // The same proof with a plain claim is served: nothing was used up by the refusal.
      await w.advance(1);
      assert.equal((await post(w, { ...(await headersFor(w, w.signer)), ...proof })).status, 200);
    } else {
      assert.equal(bound.status, 200, await bound.clone().text());
      // Moved to another body, the same claim and proof buy nothing.
      await w.advance(1);
      const other = await post(w, { ...(await headersFor(w, binder)), ...proof }, JSON.stringify({ topic: "else" }));
      assert.equal((await other.json()).error.code, "CLAIM_REQUEST_MISMATCH");
    }
    assert.equal(w.calls.length, 1, bookVersion);
  }
});

/** The MCP toolset over this world's chain and agent key, calling the gateway. */
async function toolsetFor(w) {
  const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const settings = await resolveTabMcpSettings({
    config: false,
    env: {},
    logger: silent,
    contracts: { book: w.chain.book, registry: w.chain.registry, bond: w.chain.bond },
    agentKey: async () => ({ ok: true, value: w.agentKey }),
    services: [{ serviceId: SERVICE, name: "Quote", endpoint: `http://gateway.test/${SERVICE}` }],
  });
  return { settings, chain: w.chain, signingFor: (key, chain) => chain.signer(key.address), logger: silent, now: () => w.clock.ms };
}
