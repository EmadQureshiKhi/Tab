/**
 * The data API client, the events feed and webhooks, against a service played
 * here. `apps/indexer/test/sdk.test.ts` runs the same client against the real
 * one; what is here is what only a stand-in can do: fail, lie and be slow.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { verifyWebhookRequest } from "@tabai/chain";

import { createTabApi, createTabWebhooks, MeKey, runCli, tabWebhookChallenge, TAB_API_URLS, verifyTabWebhook } from "../dist/index.js";

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
const code = (result) => (result.ok ? "ok" : result.error.code);
const INDEX = { chainId: "mechain_400-1", height: 10, head: 11, lagBlocks: 1 };

/** A fetch that answers from a list of replies, or a function of the request. */
function playing(reply) {
  const asked = [];
  const queue = Array.isArray(reply) ? [...reply] : undefined;
  const fetchImpl = async (url, init) => {
    asked.push({ url, ...init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const next = queue === undefined ? reply(url, init) : (queue.length > 1 ? queue.shift() : queue[0]);
    if (next instanceof Error) throw next;
    const { status = 200, headers = {}, body } = next;
    return { status, headers: { get: (name) => headers[name] ?? null }, json: async () => (body === undefined ? JSON.parse("<html>") : body) };
  };
  return { asked, fetchImpl };
}

// ------------------------------------------------------------------ reading

test("a call goes to the network's own address, its parameters where they belong", async () => {
  const { asked, fetchImpl } = playing([{ body: { index: INDEX, data: [], nextCursor: null } }]);
  const api = createTabApi({ network: "testnet", fetchImpl });
  value(await api.listServices());
  value(await api.listServices({ tier: "curated", limit: 5, after: undefined }));
  value(await api.getTab({ did: "did:me:a/b", serviceId: "tab.explain", denom: "umec" }));
  value(await api.listTabs({ did: "a b", overdue: true }));
  assert.deepEqual(asked.map(({ url }) => url.replace(TAB_API_URLS.testnet, "")), ["/v1/services", "/v1/services?tier=curated&limit=5", "/v1/tabs/did%3Ame%3Aa%2Fb/tab.explain/umec", "/v1/tabs?did=a+b&overdue=true"]);
  assert.ok(asked.every(({ method, redirect, signal }) => method === "GET" && redirect === "error" && signal instanceof AbortSignal));
  assert.equal(code(await api.getTab({ did: "1", serviceId: "", denom: "umec" })), "PARAMETER_MISSING");
  assert.equal(code(await api.getOwner({})), "PARAMETER_MISSING");
  assert.equal(asked.length, 4);
});

test("the address is Tab's or one https origin, and nothing is asked of another", async () => {
  const { asked, fetchImpl } = playing([{ body: { index: INDEX, data: {} } }]);
  for (const baseUrl of ["https://api.example", "https://api.example/", "https://api.example/v1", "http://127.0.0.1:44020", "http://localhost:44020/"]) value(await createTabApi({ baseUrl, fetchImpl }).getStatus());
  assert.deepEqual([...new Set(asked.map(({ url }) => url))], ["https://api.example/v1/status", "http://127.0.0.1:44020/v1/status", "http://localhost:44020/v1/status"]);
  const before = asked.length;
  for (const baseUrl of ["http://api.example", "http://10.0.0.1", "ftp://api.example", "https://user:pass@api.example", "https://api.example/tab", "https://api.example?x=1", "api.example", ""]) {
    assert.equal(code(await createTabApi({ baseUrl, fetchImpl }).getStatus()), "API_URL_INVALID", baseUrl);
  }
  for (const target of [{}, { network: "testnet", baseUrl: "https://api.example" }, { network: "devnet" }, { network: "constructor" }]) assert.equal(code(await createTabApi({ ...target, fetchImpl }).getStatus()), "API_TARGET_INVALID", JSON.stringify(target));
  assert.equal(asked.length, before);
});

test("the service's own errors arrive as they are; anything else is told apart by whether to ask again", async () => {
  const of = async (...replies) => {
    const answer = await createTabApi({ network: "testnet", fetchImpl: playing(replies).fetchImpl }).getStatus();
    assert.ok(!answer.ok);
    const { category, code: name, retryable, retryAfterMs, details } = answer.error;
    return [category, name, retryable, retryAfterMs, details?.field];
  };
  const error = (category, name, retryable, extra = {}) => ({ error: { category, code: name, message: "why", retryable, ...extra } });
  assert.deepEqual(await of({ status: 400, body: error("VALIDATION", "LIMIT_INVALID", false, { details: { field: "limit" } }) }), ["VALIDATION", "LIMIT_INVALID", false, undefined, "limit"]);
  assert.deepEqual(await of({ status: 429, headers: { "retry-after": "12" }, body: error("LIMIT", "RATE_LIMITED", true) }), ["LIMIT", "RATE_LIMITED", true, 12_000, undefined]);
  assert.deepEqual(await of({ status: 404, body: { message: "Not Found" } }), ["UPSTREAM", "API_ANSWER_UNEXPECTED", false, undefined, undefined]);
  assert.deepEqual(await of({ status: 502 }), ["UPSTREAM", "API_ANSWER_UNEXPECTED", true, undefined, undefined]);
  assert.deepEqual(await of({ status: 200, body: { hello: 1 } }), ["UPSTREAM", "API_ANSWER_UNEXPECTED", false, undefined, undefined]);
  assert.deepEqual(await of({ status: 200, body: [] }), ["UPSTREAM", "API_ANSWER_UNEXPECTED", false, undefined, undefined]);
  assert.deepEqual(await of(new Error("ECONNREFUSED")), ["UPSTREAM", "API_UNREACHABLE", true, undefined, undefined]);
  assert.deepEqual(await of(Object.assign(new Error("late"), { name: "TimeoutError" })), ["UPSTREAM", "API_TIMEOUT", true, undefined, undefined]);
});

test("a slow service ends the read, through a host's own fetch", async () => {
  const server = createServer(() => {});
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    assert.equal(code(await createTabApi({ baseUrl: `http://127.0.0.1:${server.address().port}`, timeoutMs: 50 }).getStatus()), "API_TIMEOUT");
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

// ------------------------------------------------------------------- events

const event = (n) => ({ id: `E-${n}`, type: "round.closed", cursor: `c${n}`, data: {} });
const page = (events, nextCursor, hasMore = false) => ({ body: { index: INDEX, data: events, nextCursor, hasMore } });
const BUSY = { status: 503, headers: { "retry-after": "0" }, body: { error: { category: "UNAVAILABLE", code: "READ_TIMED_OUT", message: "busy", retryable: true } } };

test("the events iterator turns pages, also empty ones, and tells the place only when a page was taken", async () => {
  const { asked, fetchImpl } = playing([page([event(1), event(2)], "c2", true), page([], "c900", true), page([event(901)], "c901"), page([], "c901")]);
  const log = [];
  for await (const next of createTabApi({ network: "testnet", fetchImpl }).events({ types: ["round.*", "settlement.recorded"], round: 7, follow: false, onCursor: (cursor) => log.push(cursor) })) log.push(value(next).id);
  assert.deepEqual(log, ["E-1", "E-2", "c2", "c900", "E-901", "c901"]);
  assert.deepEqual(asked.map(({ url }) => new URL(url).searchParams.get("after")), [null, "c2", "c900"]);
  assert.equal(new URL(asked[0].url).searchParams.get("type"), "round.*,settlement.recorded");
});

test("a reader that stops in the middle of a page is not told that page was taken", async () => {
  const { fetchImpl } = playing([page([event(1), event(2)], "c2")]);
  const cursors = [];
  for await (const next of createTabApi({ network: "testnet", fetchImpl }).events({ onCursor: (cursor) => cursors.push(cursor) })) {
    assert.equal(value(next).id, "E-1");
    break;
  }
  assert.deepEqual(cursors, []);
});

test("a read that may work next time is tried again from the same place; one that cannot ends it with the reason", async () => {
  const reset = { status: 409, body: { error: { category: "CONFLICT", code: "FEED_RESET", message: "built again", retryable: false } } };
  const { asked, fetchImpl } = playing([page([event(1)], "c1", true), BUSY, page([event(2)], "c2", true), reset]);
  const retries = [];
  const seen = [];
  for await (const next of createTabApi({ network: "testnet", fetchImpl }).events({ onRetry: (error, wait) => retries.push([error.code, wait]) })) seen.push(next.ok ? next.value.id : next.error.code);
  assert.deepEqual(seen, ["E-1", "E-2", "FEED_RESET"]);
  assert.deepEqual(retries, [["READ_TIMED_OUT", 1_000]]);
  assert.deepEqual(asked.map(({ url }) => new URL(url).searchParams.get("after")), [null, "c1", "c1", "c2"]);
});

test("the signal ends it while it waits, at once", async () => {
  const stop = new AbortController();
  const { fetchImpl } = playing([page([], "c0")]);
  const started = Date.now();
  setTimeout(() => stop.abort(), 30);
  for await (const _ of createTabApi({ network: "testnet", fetchImpl }).events({ signal: stop.signal, pollMs: 60_000 })) assert.fail();
  assert.ok(Date.now() - started < 5_000);
});

// ---------------------------------------------------------------- receiving

const SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const signed = (body, { secret = SECRET, id = "A-1", at = 1_700_000_000 } = {}) => ({
  "webhook-id": id,
  "webhook-timestamp": String(at),
  "webhook-signature": `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${at}.${body}`).digest("base64")}`,
});
const now = () => 1_700_000_000;

test("the Standard Webhooks example verifies, from text, bytes, a Headers object or a server's headers", () => {
  const body = '{"test": 2432232314}';
  const headers = { "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": "1614265330", "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };
  const at = { now: () => 1614265330 };
  assert.deepEqual(value(verifyTabWebhook(body, headers, SECRET, at)), { test: 2432232314 });
  assert.ok(verifyTabWebhook(new TextEncoder().encode(body), new Headers(headers), SECRET, at).ok);
  assert.ok(verifyTabWebhook(body, { "Webhook-Id": headers["webhook-id"], "Webhook-Timestamp": headers["webhook-timestamp"], "Webhook-Signature": `v1a,AAAA v1,AAAA ${headers["webhook-signature"]}` }, SECRET, at).ok);
});

test("anything not signed by the secret, for this message, about now, is refused", () => {
  const body = '{"type":"round.closed"}';
  const other = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
  const headers = signed(body);
  const check = (...args) => code(verifyTabWebhook(...args));
  assert.equal(check(body, headers, SECRET, { now }), "ok");
  assert.equal(check(body, headers, [other, SECRET], { now }), "ok");
  assert.equal(check(`${body}\n`, headers, SECRET, { now }), "WEBHOOK_SIGNATURE_INVALID");
  assert.equal(check(body, headers, other, { now }), "WEBHOOK_SIGNATURE_INVALID");
  assert.equal(check(body, { ...headers, "webhook-id": "A-2" }, SECRET, { now }), "WEBHOOK_SIGNATURE_INVALID");
  assert.equal(check(body, { ...headers, "webhook-timestamp": "1700000001" }, SECRET, { now }), "WEBHOOK_SIGNATURE_INVALID");
  for (const signature of ["", "v1,", headers["webhook-signature"].slice(3), headers["webhook-signature"].replace("v1,", "v2,"), "v1,AAAA"]) assert.equal(check(body, { ...headers, "webhook-signature": signature }, SECRET, { now }), "WEBHOOK_SIGNATURE_INVALID", signature);
  for (const missing of Object.keys(headers)) assert.equal(check(body, { ...headers, [missing]: undefined }, SECRET, { now }), "WEBHOOK_UNSIGNED");
  for (const shift of [301, -301]) assert.equal(check(body, headers, SECRET, { now: () => now() + shift }), "WEBHOOK_TIME_INVALID");
  assert.equal(check(body, headers, SECRET, { now: () => now() + 301, toleranceSecs: 600 }), "ok");
  assert.equal(check(body, headers, SECRET), "WEBHOOK_TIME_INVALID", "the clock is this machine's unless a test says otherwise");
  for (const secret of ["", "secret", "whsec_", "whsec_short", [], undefined, null]) assert.equal(check(body, headers, secret, { now }), "WEBHOOK_SECRET_INVALID", String(secret));
  for (const parsed of [JSON.parse(body), undefined, null, 1]) assert.equal(check(parsed, headers, SECRET, { now }), "WEBHOOK_BODY_INVALID");
  assert.equal(check("not json", signed("not json"), SECRET, { now }), "WEBHOOK_BODY_INVALID");
});

test("only a challenge is answered with its challenge", () => {
  const body = JSON.stringify({ type: "webhook.challenge", timestamp: "2026-12-24T00:00:00.000Z", data: { challenge: "abc_DEF-1" } });
  assert.equal(tabWebhookChallenge(body), "abc_DEF-1");
  assert.equal(tabWebhookChallenge(Buffer.from(body)), "abc_DEF-1");
  for (const other of ["", "null", "[]", "{}", body.replace("webhook.challenge", "round.closed"), body.replace("abc_DEF-1", "<script>"), body.replace('"abc_DEF-1"', "1")]) assert.equal(tabWebhookChallenge(other), undefined, other);
});

// ----------------------------------------------------------------- managing

const KEY = value(MeKey.fromPrivateKey(fromHex("5e".repeat(32))));
const ORIGIN = "https://api.example";

/** A service that takes webhooks, and keeps what it was asked. */
const service = ({ audience = ORIGIN, enabled = true, chainId = INDEX.chainId } = {}) =>
  playing((url) => ({ body: url.endsWith("/v1/status") ? { index: { ...INDEX, chainId }, data: { webhooks: { enabled, audience } } } : { data: { ok: url } } }));

test("a request is signed for the service that was named and for one use", async () => {
  const { asked, fetchImpl } = service();
  const webhooks = createTabWebhooks({ baseUrl: ORIGIN, fetchImpl, key: KEY, now });
  value(await webhooks.add({ url: "https://hooks.example/tab", types: ["round.*"], round: 7 }));
  value(await webhooks.list());
  for (const action of ["test", "rotate", "remove"]) value(await webhooks[action]("wh_1"));
  const posts = asked.filter(({ method }) => method === "POST");
  assert.deepEqual(posts.map(({ url }) => url.replace(ORIGIN, "")), ["/v1/webhooks", "/v1/webhooks/list", "/v1/webhooks/wh_1/test", "/v1/webhooks/wh_1/rotate", "/v1/webhooks/wh_1/remove"]);
  for (const [at, action] of ["add", "list", "test", "rotate", "remove"].entries()) {
    const { address, publicKey, signature, expiresAt, nonce, url = null, filter = null } = posts[at].body;
    const id = ["add", "list"].includes(action) ? null : "wh_1";
    const request = { chainId: INDEX.chainId, audience: ORIGIN, action, address, id, url, filter, expiresAt, nonce };
    assert.equal(value(verifyWebhookRequest(request, fromHex(publicKey), fromHex(signature))), true, action);
    assert.equal(expiresAt, now() + 120);
  }
  assert.deepEqual(posts[0].body.filter, { types: ["round.*"], service: null, did: null, round: 7 });
  assert.equal(new Set(posts.map(({ body }) => body.nonce)).size, 5);
});

test("nothing is signed for a service that goes by another name, reads another chain or sends no webhooks", async () => {
  for (const [played, target, expected] of [
    [service({ audience: "https://tab.example" }), { baseUrl: ORIGIN }, "AUDIENCE_MISMATCH"],
    [service({ enabled: false, audience: null }), { baseUrl: ORIGIN }, "WEBHOOKS_OFF"],
    [service({ audience: TAB_API_URLS.mainnet }), { network: "mainnet" }, "CHAIN_MISMATCH"],
  ]) {
    assert.equal(code(await createTabWebhooks({ ...target, fetchImpl: played.fetchImpl, key: KEY }).list()), expected);
    assert.equal(played.asked.filter(({ method }) => method === "POST").length, 0);
  }
  assert.equal(code(await createTabWebhooks({ baseUrl: ORIGIN, fetchImpl: service().fetchImpl, key: KEY }).test("../status")), "WEBHOOK_ID_INVALID");
  assert.equal(code(await createTabWebhooks({ baseUrl: "http://api.example", fetchImpl: service().fetchImpl, key: KEY }).list()), "API_URL_INVALID");
});

// ----------------------------------------------------------------- tab webhook

test("tab webhook says what it did, shows a secret once, and fails with the service's reason", async () => {
  const webhook = {
    id: "wh_1", address: KEY.address, url: "https://hooks.example/tab", filter: { types: ["round.*"], service: null, did: null, round: 7 }, status: "active", pausedReason: null, secretVersion: 1,
    previousSecretUntil: null, createdAt: now(), lastDeliveredAt: null, lastDeliveredId: null, failure: null, position: "c",
  };
  const answers = {
    "/v1/webhooks": { webhook, secret: SECRET },
    "/v1/webhooks/list": [webhook, { ...webhook, id: "wh_2", status: "paused", pausedReason: "the endpoint took nothing for a day" }],
    "/v1/webhooks/wh_1/test": { webhook, delivered: false, reason: "the endpoint answered 500" },
    "/v1/webhooks/wh_1/rotate": { webhook: { ...webhook, secretVersion: 2, previousSecretUntil: now() + 86_400 }, secret: SECRET },
    "/v1/webhooks/wh_1/remove": { id: "wh_1", removed: true },
  };
  let chainId = INDEX.chainId;
  const asked = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (chunks.length > 0) asked.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      const origin = `http://${request.headers.host}`;
      const body = request.url === "/v1/status" ? { index: { ...INDEX, chainId }, data: { webhooks: { enabled: true, audience: origin } } } : request.url in answers ? { data: answers[request.url] } : undefined;
      response.writeHead(body === undefined ? 404 : 200).end(JSON.stringify(body ?? { error: { category: "NOT_FOUND", code: "WEBHOOK_NOT_FOUND", message: "no such webhook", retryable: false } }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const run = async (...args) => {
    const out = [];
    const err = [];
    const exit = await runCli(["webhook", ...args], {
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      env: { ME_CHAIN_ID: "mechain_400-1", INDEXER_API_URL: `http://127.0.0.1:${server.address().port}`, TAB_OWNER_PRIVATE_KEY: "5e".repeat(32) },
      now: () => now() * 1000,
    });
    return { exit, out: out.join("\n"), err: err.join("\n") };
  };
  try {
    const added = await run("add", "https://hooks.example/tab", "--types", "round.*", "--round", "7");
    assert.equal(added.exit, 0, added.err);
    assert.match(added.err, new RegExp(`Sends +round\\.\\* in round 7\nTo +https://hooks\\.example/tab\nLast taken nothing yet\nSecret +${SECRET}\n +This is the only time it is shown`));
    assert.equal(added.out, "");
    assert.deepEqual(asked[0].filter, { types: ["round.*"], service: null, did: null, round: 7 });
    assert.equal(asked[0].address, KEY.address);

    const json = await run("add", "https://hooks.example/tab", "--json");
    assert.deepEqual(JSON.parse(json.out), answers["/v1/webhooks"]);
    assert.equal(json.err, "");
    const list = await run("list");
    assert.match(list.err, /wh_1 {2}active\n[^]*wh_2 {2}paused: the endpoint took nothing for a day/);
    assert.doesNotMatch(list.err, /whsec_/);
    const failed = await run("test", "wh_1");
    assert.equal(failed.exit, 1);
    assert.match(failed.err, /Test +not taken: the endpoint answered 500/);
    assert.match((await run("rotate", "wh_1")).err, /The old one signs every message too until 2023-11-15T22:13:20\.000Z/);
    assert.match((await run("remove", "wh_1")).err, /Removed wh_1\./);

    const count = asked.length;
    const missing = await run("remove", "wh_9");
    assert.deepEqual([missing.exit, missing.err], [1, "tab webhook: WEBHOOK_NOT_FOUND: no such webhook"]);
    chainId = "me-chain";
    assert.match((await run("list")).err, /reads me-chain, not mechain_400-1/);
    for (const args of [[], ["delete"], ["add"], ["test"], ["add", "https://hooks.example", "--round", "seven"]]) assert.equal((await run(...args)).exit, 1);
    assert.equal(asked.length, count + 1, "a command that is refused here asks the service for nothing");
  } finally {
    await new Promise((done) => server.close(done));
  }
});
