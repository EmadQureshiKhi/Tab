/**
 * The mainnet proxy, called directly with an injected node: only the allowlist
 * passes, sizes and rates are capped, a client cannot choose the key it is
 * limited under, and the node's own status and body come back unchanged (a "no
 * ME ID" 500 stays an answer). The Node listener runs on a real server.
 */

import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { test } from "node:test";

import { clientKey, createChainProxy, MAX_RPC_BODY_BYTES, nodeListener, RateLimiter, readCapped, restAllowed, rpcAllowed, SHARED_CLIENT } from "../dist/proxy.js";

const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const CONTRACT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const CONFIG = "cosmos/base/node/v1beta1/config";
const XFF = "x-forwarded-for";

/** A proxy at `/api/chain` over a fake node, and what that node was asked. */
function proxyOver(options = {}, answer = () => new Response('{"ok":true}', { status: 200 })) {
  const calls = [];
  const proxy = createChainProxy({
    basePath: "/api/chain",
    restUrl: "http://upstream:1317",
    rpcUrl: "http://upstream:26657",
    now: () => 0,
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, ...(init.body === undefined ? {} : { body: init.body }) });
      return answer(url, init);
    },
    ...options,
  });
  return { proxy, calls };
}

const get = (path, headers = {}) => new Request(`http://app.test/api/chain/rest/${path}`, { headers });
const rpc = (body, headers = {}) =>
  new Request("http://app.test/api/chain/rpc", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

/* ---------------------------------------------------------------- what passes */

test("a REST read passes unchanged, and the node's status with it", async () => {
  const notFound = '{"code":2,"message":"codespace did code 111: DID not found","details":[]}';
  const { proxy, calls } = proxyOver({}, () => new Response(notFound, { status: 500, headers: { "content-type": "application/json" } }));
  const response = await proxy(get(`metaearth/did/did?address=${ADDR}`));
  assert.equal(response.status, 500);
  assert.equal(await response.text(), notFound);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(calls[0].url, `http://upstream:1317/metaearth/did/did?address=${ADDR}`);
});

test("the REST allowlist: known paths and their query keys only", () => {
  const q = (s) => new URLSearchParams(s);
  assert.ok(restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/smart/eyJ3aG9pcyI6e319`, q("")));
  assert.ok(restAllowed("/cosmos/tx/v1beta1/txs", q("events=tx.hash%3D%27AB%27&pagination.limit=1")));
  assert.ok(restAllowed("/cosmos/base/tendermint/v1beta1/blocks/latest", q("")));
  assert.ok(restAllowed(`/cosmos/bank/v1beta1/balances/${ADDR}/by_denom`, q("denom=umec")));
  assert.ok(!restAllowed("/cosmos/base/tendermint/v1beta1/blocks/latest", q("x=1")));
  assert.ok(!restAllowed("/cosmos/staking/v1beta1/validators", q("")));
  assert.ok(!restAllowed("/cosmos/tx/v1beta1/txs", q("tx_bytes=abc")));
  assert.ok(!restAllowed("/cosmos/auth/v1beta1/accounts/not-an-address", q("")));
  assert.ok(!restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29uZmln`, q("")));
});

test("a caller's own paths pass beside the built-in ones, matched whole even when written without anchors", async () => {
  const { proxy, calls } = proxyOver({ allowRest: [{ path: /\/cosmos\/upgrade\/v1beta1\/current_plan/g, query: [] }], allowAbci: ["/cosmos.staking.v1beta1.Query/Validators"] });
  // Twice: a pattern with the g flag remembers where it stopped, and must not be let.
  assert.equal((await proxy(get("cosmos/upgrade/v1beta1/current_plan"))).status, 200);
  assert.equal((await proxy(get("cosmos/upgrade/v1beta1/current_plan"))).status, 200);
  assert.equal((await proxy(get("cosmos/upgrade/v1beta1/current_plan/more"))).status, 403);
  assert.equal((await proxy(get("x/cosmos/upgrade/v1beta1/current_plan"))).status, 403);
  const abci = (path) => proxy(rpc({ jsonrpc: "2.0", id: 1, method: "abci_query", params: { path, data: "" } }));
  assert.equal((await abci("/cosmos.staking.v1beta1.Query/Validators")).status, 200);
  assert.equal((await abci("/cosmos.gov.v1.Query/Proposals")).status, 403);
  assert.equal(calls.length, 3);
});

test("REST refuses other methods, other paths and path tricks; a path outside the mount says where the proxy answers", async () => {
  const { proxy, calls } = proxyOver();
  assert.equal((await proxy(new Request(`http://app.test/api/chain/rest/${CONFIG}`, { method: "POST" }))).status, 405);
  assert.equal((await proxy(get("cosmos/staking/v1beta1/validators"))).status, 403);
  assert.equal((await proxy(get(`cosmos//base/node/v1beta1/config`))).status, 403);
  assert.equal((await proxy(get("cosmos/x%2F..%2Fbase/node/v1beta1/config"))).status, 403);
  assert.equal((await proxy(get("cosmos/%ZZ"))).status, 403);
  // `..` is resolved by the URL itself, so it can only leave the mount.
  assert.equal((await proxy(get("../../../secret"))).status, 404);
  const outside = await proxy(new Request("http://app.test/api/other/rest/x"));
  assert.equal(outside.status, 404);
  assert.match(await outside.text(), /this proxy answers \/api\/chain\/rest\/ and \/api\/chain\/rpc/);
  assert.equal(calls.length, 0);
});

test("the mount path is read with or without its slashes, and may be the root", async () => {
  for (const basePath of ["api/chain", "/api/chain/", "/api/chain"]) assert.equal((await proxyOver({ basePath }).proxy(get(CONFIG))).status, 200);
  assert.equal((await proxyOver({ basePath: "/" }).proxy(new Request(`http://app.test/rest/${CONFIG}`))).status, 200);
});

test("RPC: one allowlisted call per request; batches, other methods, other query paths and proofs are refused", async () => {
  assert.deepEqual(rpcAllowed({ jsonrpc: "2.0", id: 1, method: "status", params: {} }), { ok: true, method: "status" });
  assert.equal(rpcAllowed({ jsonrpc: "2.0", id: 1, method: "abci_query", params: { path: "/cosmos.auth.v1beta1.Query/Account", data: "" } }).ok, true);
  assert.equal(rpcAllowed([{ jsonrpc: "2.0", method: "status" }]).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "broadcast_tx_commit" }).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "abci_query", params: { path: "/cosmos.staking.v1beta1.Query/Validators" } }).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "abci_query", params: { path: "/cosmos.bank.v1beta1.Query/Balance", prove: true } }).ok, false);
  assert.equal(rpcAllowed({ method: "status" }).ok, false);
  const { proxy, calls } = proxyOver();
  assert.equal((await proxy(rpc({ jsonrpc: "2.0", id: 1, method: "tx", params: { hash: "AA" } }))).status, 200);
  assert.equal(calls[0].url, "http://upstream:26657");
  assert.equal((await proxy(rpc({ jsonrpc: "2.0", id: 2, method: "net_info" }))).status, 403);
  assert.equal((await proxy(rpc("not json"))).status, 400);
  assert.equal((await proxy(new Request("http://app.test/api/chain/rpc"))).status, 405);
  assert.equal(calls.length, 1);
});

test("RPC: an oversized body is refused, declared or not, and broadcasts have their own tighter limit", async () => {
  const { proxy, calls } = proxyOver({ broadcastsPerMinute: 2 });
  const big = { jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: "A".repeat(MAX_RPC_BODY_BYTES) } };
  assert.equal((await proxy(rpc(big))).status, 413);
  assert.equal((await proxy(rpc("{}", { "content-length": String(MAX_RPC_BODY_BYTES + 1) }))).status, 413);
  const send = () => proxy(rpc({ jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: "AA==" } }));
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
  assert.equal((await proxy(rpc({ jsonrpc: "2.0", id: 1, method: "status" }))).status, 200, "reads are counted apart");
  assert.equal(calls.length, 3);
});

test("a node that does not answer, or breaks off, is a 502, and an oversized answer is cut", async () => {
  const down = proxyOver({}, () => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal((await down.proxy(get(CONFIG))).status, 502);
  const broken = proxyOver({}, () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) })));
  assert.equal((await broken.proxy(get(CONFIG))).status, 502);
  const huge = proxyOver({}, () => new Response("x".repeat(5 * 1024 * 1024)));
  assert.equal((await huge.proxy(get(CONFIG))).status, 502);
});

/* ---------------------------------------------------------------- who is asking */

const asked = (value) => new Request("http://app.test/x", value === undefined ? {} : { headers: { [XFF]: value } });

test("the client is the entry a trusted proxy wrote, counted from the right; what the client wrote on the left is never read", () => {
  const last = { header: XFF };
  assert.equal(clientKey(asked("203.0.113.7"), last), "203.0.113.7");
  // The client sent `1.1.1.1`; the proxy in front appended the address it saw.
  assert.equal(clientKey(asked("1.1.1.1, 203.0.113.7"), last), "203.0.113.7");
  assert.equal(clientKey(asked("1.1.1.1, 2.2.2.2, 203.0.113.7"), last), "203.0.113.7");
  // Two proxies of our own: the outer one's entry is the second from the right.
  assert.equal(clientKey(asked("1.1.1.1, 203.0.113.7, 10.0.0.2"), { header: XFF, hop: 2 }), "203.0.113.7");
  // A port changes with every connection, so it is not part of the client.
  assert.equal(clientKey(asked("203.0.113.7:50123"), last), "203.0.113.7");
  assert.equal(clientKey(asked("[2001:db8::7]:50123"), last), "2001:db8:0:0::/64");
});

test("a header that is missing, short, empty or not an address shares one key, and never falls back to another source", () => {
  const last = { header: XFF };
  for (const value of [undefined, "", " ", "1.1.1.1,", "1.1.1.1, ", "unknown", "1.1.1.1, <script>", "12345", "1.2.3"]) {
    assert.equal(clientKey(asked(value), last, "198.51.100.9"), SHARED_CLIENT, String(value));
  }
  assert.equal(clientKey(asked("203.0.113.7"), { header: XFF, hop: 2 }), SHARED_CLIENT);
  for (const hop of [0, -1, 1.5]) assert.equal(clientKey(asked("1.1.1.1, 203.0.113.7"), { header: XFF, hop }), SHARED_CLIENT);
  const other = new Request("http://app.test/x", { headers: { "x-real-ip": "9.9.9.9" } });
  assert.equal(clientKey(other, last), SHARED_CLIENT);
});

test("an IPv6 client is its /64 network, however the address is written, and no new address of it is a new client", () => {
  const key = (address) => clientKey(asked(address), { header: XFF });
  for (const same of ["2001:db8:1:2::1", "2001:DB8:1:2::ffff", "2001:0db8:0001:0002:aaaa:bbbb:cccc:dddd", "2001:db8:1:2:0:0:192.0.2.1", "[2001:db8:1:2::9]:443"]) assert.equal(key(same), "2001:db8:1:2::/64", same);
  assert.notEqual(key("2001:db8:1:3::1"), key("2001:db8:1:2::1"));
  assert.equal(key("::1"), "0:0:0:0::/64");
  for (const wrong of ["2001:db8:1:2:3:4:5", "1:2:3:4:5:6:7:8:9", "1::2::3", "2001:db8:12345::1", "1:2:3:4::5:6:7:8", ":::", "::ffff:1.2.3.4.5"]) assert.equal(key(wrong), SHARED_CLIENT, wrong);
});

test("with no trusted header the connection's address counts, and no header a client writes changes it", () => {
  assert.equal(clientKey(asked("9.9.9.9"), undefined, "198.51.100.9"), "198.51.100.9");
  assert.equal(clientKey(asked("9.9.9.9"), undefined, "::ffff:198.51.100.9"), "198.51.100.9");
  assert.equal(clientKey(asked("9.9.9.9")), SHARED_CLIENT);
});

test("a client that forges X-Forwarded-For stays in its own bucket, whatever it writes", async () => {
  const appended = proxyOver({ readsPerMinute: 2, client: { header: XFF } });
  const from = (forged, real) => appended.proxy(get(CONFIG, { [XFF]: `${forged}, ${real}` }));
  assert.equal((await from("1.1.1.1", "203.0.113.7")).status, 200);
  assert.equal((await from("2.2.2.2", "203.0.113.7")).status, 200);
  const limited = await from("3.3.3.3", "203.0.113.7");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  // Someone else, whose address the first client also forged, is not affected.
  assert.equal((await from("203.0.113.7", "203.0.113.8")).status, 200);

  // No header trusted (the default): a wholly forged header buys nothing.
  const direct = proxyOver({ readsPerMinute: 1 });
  assert.equal((await direct.proxy(get(CONFIG, { [XFF]: "1.1.1.1" }), { clientAddress: "198.51.100.9" })).status, 200);
  assert.equal((await direct.proxy(get(CONFIG, { [XFF]: "2.2.2.2" }), { clientAddress: "198.51.100.9" })).status, 429);
  assert.equal((await direct.proxy(get(CONFIG, { [XFF]: "3.3.3.3" }), { clientAddress: "198.51.100.10" })).status, 200);
});

test("a flood of new clients neither fills the limiter's memory nor slows it down", () => {
  const limiter = new RateLimiter(1, 60_000);
  const started = performance.now();
  for (let n = 0; n < 200_000; n += 1) assert.equal(limiter.take(`client ${n}`, 1), 0);
  assert.ok(limiter.clients <= 50_000);
  assert.equal(limiter.take("client 199999", 2), 59_999, "the latest are still limited");
  // It takes well under a second; walking the clients on every new one takes far longer.
  assert.ok(performance.now() - started < 5_000);
});

test("the limiter opens again when its window ends", () => {
  const limiter = new RateLimiter(1, 60_000);
  assert.equal(limiter.take("a", 0), 0);
  assert.equal(limiter.take("a", 1_000), 59_000);
  assert.equal(limiter.take("b", 1_000), 0);
  assert.equal(limiter.take("a", 60_000), 0);
  assert.equal(limiter.take("b", 60_500), 500, "a window that has not ended is kept while others begin");
  // What has ended is forgotten as others come.
  for (const [n, now] of [200_000, 300_000, 400_000].entries()) assert.equal(limiter.take(`later ${n}`, now), 0);
  assert.equal(limiter.clients, 2);
});

test("readCapped: a declared size above the cap is not read, an undeclared one is dropped at the cap, and split characters survive", async () => {
  let pulled = 0;
  const stream = (chunks) =>
    new ReadableStream({
      pull(controller) {
        const chunk = chunks[pulled];
        pulled += 1;
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
    }, { highWaterMark: 0 });
  assert.equal(await readCapped(stream([Buffer.from("abc")]), 2, "3"), undefined);
  assert.equal(pulled, 0);
  assert.equal(await readCapped(stream([Buffer.from("ab"), Buffer.from("cd"), Buffer.from("ef")]), 3), undefined);
  pulled = 0;
  const euro = Buffer.from("€");
  assert.equal(await readCapped(stream([euro.subarray(0, 1), euro.subarray(1)]), 10), "€");
  assert.equal(await readCapped(null, 10), "");
});

/* ---------------------------------------------------------------- a plain Node server */

test("nodeListener: a real server forwards, refuses and limits by the connection's address", async (t) => {
  const { proxy, calls } = proxyOver({ readsPerMinute: 4 });
  const server = createServer(nodeListener(proxy));
  await new Promise((done) => server.listen(44094, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  const base = "http://127.0.0.1:44094/api/chain";

  const read = await fetch(`${base}/rest/metaearth/did/did?address=${ADDR}`);
  assert.equal(read.status, 200);
  assert.deepEqual(await read.json(), { ok: true });
  assert.equal(calls[0].url, `http://upstream:1317/metaearth/did/did?address=${ADDR}`);

  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "status", params: {} });
  const sent = await fetch(`${base}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(sent.status, 200);
  assert.equal(calls[1].body, body);
  assert.equal((await fetch("http://127.0.0.1:44094/elsewhere")).status, 404);

  // A body that keeps coming without a declared length is refused, and the refusal arrives.
  const chunked = await new Promise((resolve, reject) => {
    const request = httpRequest(`${base}/rpc`, { method: "POST" }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.on("error", reject);
    for (let i = 0; i < 6; i += 1) request.write("A".repeat(64 * 1024));
    request.end();
  });
  assert.equal(chunked, 413);

  // Two reads are left in this minute; forged headers do not add any.
  const statuses = [];
  for (const forged of ["1.1.1.1", "2.2.2.2", "3.3.3.3"]) statuses.push((await fetch(`${base}/rest/${CONFIG}`, { headers: { [XFF]: forged } })).status);
  assert.deepEqual(statuses, [200, 200, 429]);
});
