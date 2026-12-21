/**
 * The mainnet proxy, called directly with an injected upstream: only the
 * allowlist passes, sizes and rates are capped, and the upstream's own status
 * and body come back unchanged (a "no ME ID" 500 stays an answer).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { handleRest, handleRpc, RateLimiter, restAllowed, rpcAllowed, MAX_RPC_BODY_BYTES, type ProxyDeps } from "../src/proxy/mainnet";
import { forwardDraft } from "../src/proxy/ai";
import { broadcastOne } from "../src/signer/mepass-broadcast";

const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const CONTRACT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";

function deps(answer: (url: string, init: { method: string; body?: string }) => Response = () => new Response('{"ok":true}', { status: 200 })) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const value: ProxyDeps = {
    restUpstream: "http://upstream:1317",
    rpcUpstream: "http://upstream:26657",
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, ...(init.body === undefined ? {} : { body: init.body }) });
      return answer(url, init);
    },
    now: () => 0,
    reads: new RateLimiter(100, 60_000),
    broadcasts: new RateLimiter(2, 60_000),
  };
  return { deps: value, calls };
}

const get = (path: string) => new Request(`http://app.test/api/chain/mainnet/rest/${path}`);
const segs = (path: string) => path.split("?")[0]?.split("/").map(decodeURIComponent) ?? [];

test("REST reads the app makes pass, unchanged, with their status", async () => {
  const notFound = '{"code":2,"message":"codespace did code 111: DID not found","details":[]}';
  const { deps: d, calls } = deps(() => new Response(notFound, { status: 500, headers: { "content-type": "application/json" } }));
  const response = await handleRest(get(`metaearth/did/did?address=${ADDR}`), segs("metaearth/did/did"), d);
  assert.equal(response.status, 500);
  assert.equal(await response.text(), notFound);
  assert.equal(calls[0]?.url, `http://upstream:1317/metaearth/did/did?address=${ADDR}`);
});

test("the REST allowlist: known paths and their query keys only", () => {
  const q = (s: string) => new URLSearchParams(s);
  assert.ok(restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/smart/eyJ3aG9pcyI6e319`, q("")));
  assert.ok(restAllowed("/cosmos/tx/v1beta1/txs", q("events=tx.hash%3D%27AB%27&pagination.limit=1")));
  assert.ok(restAllowed("/cosmos/base/tendermint/v1beta1/blocks/latest", q("")));
  assert.ok(restAllowed(`/cosmos/bank/v1beta1/balances/${ADDR}/by_denom`, q("denom=umec")));
  // Delegated settlement reads its grants on mainnet too.
  assert.ok(restAllowed("/cosmos/authz/v1beta1/grants", q(`granter=${ADDR}&grantee=${ADDR}&msg_type_url=%2Fcosmwasm.wasm.v1.MsgExecuteContract&pagination.limit=100`)));
  assert.ok(restAllowed(`/cosmos/authz/v1beta1/grants/granter/${ADDR}`, q("pagination.limit=100&pagination.key=abc")));
  assert.ok(restAllowed(`/cosmos/authz/v1beta1/grants/grantee/${ADDR}`, q("pagination.limit=100")));
  assert.ok(!restAllowed(`/cosmos/authz/v1beta1/grants/other/${ADDR}`, q("")));
  assert.ok(!restAllowed("/cosmos/authz/v1beta1/grants", q("height=1")));
  assert.ok(!restAllowed("/cosmos/base/tendermint/v1beta1/blocks/latest", q("x=1")));
  assert.ok(!restAllowed("/cosmos/staking/v1beta1/validators", q("")));
  assert.ok(!restAllowed("/cosmos/tx/v1beta1/txs", q("tx_bytes=abc")));
  assert.ok(!restAllowed(`/cosmos/auth/v1beta1/accounts/not-an-address`, q("")));
});

test("the REST allowlist: of a contract's raw state, only its cw2 record passes, through the handler too", async () => {
  const q = (s: string) => new URLSearchParams(s);
  assert.ok(restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw==`, q("")));
  // Any other key (here `config`), a key without its padding or with a query is refused.
  assert.ok(!restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29uZmln`, q("")));
  assert.ok(!restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw`, q("")));
  assert.ok(!restAllowed(`/cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw==`, q("height=1")));
  const { deps: d, calls } = deps();
  const path = `cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw==`;
  const response = await handleRest(get(path), segs(path), d);
  assert.notEqual(response.status, 403);
  assert.equal(calls[0]?.url, `http://upstream:1317/${path}`);
});

test("REST refuses other methods, other paths and path tricks", async () => {
  const { deps: d, calls } = deps();
  assert.equal((await handleRest(new Request("http://app.test/x", { method: "POST" }), ["x"], d)).status, 405);
  assert.equal((await handleRest(get("cosmos/staking/v1beta1/validators"), segs("cosmos/staking/v1beta1/validators"), d)).status, 403);
  assert.equal((await handleRest(get("x"), ["cosmos", "..", "metaearth", "did", "did"], d)).status, 403);
  assert.equal(calls.length, 0);
});

test("REST is rate-limited per client", async () => {
  const { deps: d } = deps();
  const tight: ProxyDeps = { ...d, reads: new RateLimiter(1, 60_000) };
  const request = () => new Request("http://app.test/x", { headers: { "x-forwarded-for": "1.2.3.4" } });
  assert.equal((await handleRest(request(), segs("cosmos/base/node/v1beta1/config"), tight)).status, 200);
  const limited = await handleRest(request(), segs("cosmos/base/node/v1beta1/config"), tight);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
});

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://app.test/api/chain/mainnet/rpc", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("RPC: one allowlisted call per request; batches, other methods, other query paths and proofs are refused", async () => {
  assert.deepEqual(rpcAllowed({ jsonrpc: "2.0", id: 1, method: "status", params: {} }), { ok: true, method: "status" });
  assert.equal(rpcAllowed({ jsonrpc: "2.0", id: 1, method: "abci_query", params: { path: "/cosmos.auth.v1beta1.Query/Account", data: "" } }).ok, true);
  assert.equal(rpcAllowed([{ jsonrpc: "2.0", method: "status" }]).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "broadcast_tx_commit" }).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "abci_query", params: { path: "/cosmos.staking.v1beta1.Query/Validators" } }).ok, false);
  assert.equal(rpcAllowed({ jsonrpc: "2.0", method: "abci_query", params: { path: "/cosmos.bank.v1beta1.Query/Balance", prove: true } }).ok, false);
  assert.equal(rpcAllowed({ method: "status" }).ok, false);
  const { deps: d, calls } = deps();
  const ok = await handleRpc(rpc({ jsonrpc: "2.0", id: 1, method: "tx", params: { hash: "AA" } }), d);
  assert.equal(ok.status, 200);
  assert.equal(calls[0]?.url, "http://upstream:26657");
  assert.equal((await handleRpc(rpc({ jsonrpc: "2.0", id: 2, method: "net_info" }), d)).status, 403);
  assert.equal((await handleRpc(rpc("not json"), d)).status, 400);
  assert.equal((await handleRpc(new Request("http://app.test/rpc"), d)).status, 405);
  assert.equal(calls.length, 1);
});

test("RPC: an oversized body is refused, and broadcasts have their own tighter limit", async () => {
  const { deps: d, calls } = deps();
  const big = rpc({ jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: "A".repeat(MAX_RPC_BODY_BYTES) } });
  assert.equal((await handleRpc(big, d)).status, 413);
  const send = () => handleRpc(rpc({ jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: "AA==" } }, { "x-forwarded-for": "9.9.9.9" }), d);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
  assert.equal(calls.length, 2);
});

test("an upstream that does not answer is a 502, and an oversized answer is cut", async () => {
  const { deps: down } = deps(() => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal((await handleRest(get("x"), segs("cosmos/base/node/v1beta1/config"), down)).status, 502);
  const { deps: huge } = deps(() => new Response("x".repeat(5 * 1024 * 1024)));
  assert.equal((await handleRest(get("x"), segs("cosmos/base/node/v1beta1/config"), huge)).status, 502);
});

test("the draft forwarder: off without a URL or token, the token and origin sent, a per-client limit, and a dead service worded", async () => {
  const body = JSON.stringify({ csv: "a,b", rule: "equal" });
  const request = (ip = "1.1.1.1") => new Request("http://app.test/api/ai/draft", { method: "POST", body, headers: { "x-forwarded-for": ip } });
  let seen: { url: string; body: string; headers: Record<string, string> } | undefined;
  const deps = (patch: Partial<Parameters<typeof forwardDraft>[1]> = {}): Parameters<typeof forwardDraft>[1] => ({
    aiUrl: "http://ai:44040",
    token: "t0ken",
    origin: "https://app.example",
    limiter: new RateLimiter(2, 60_000),
    now: () => 0,
    fetch: async (url, init) => {
      seen = { url, body: init.body, headers: init.headers };
      return new Response('{"error":{"code":"BODY_INVALID"}}', { status: 400 });
    },
    ...patch,
  });
  assert.equal((await forwardDraft(request(), deps({ aiUrl: undefined }))).status, 503);
  const noToken = await forwardDraft(request(), deps({ token: undefined }));
  assert.match(await noToken.text(), /AI_NOT_CONFIGURED/);
  const shared = deps();
  const passed = await forwardDraft(request(), shared);
  assert.equal(passed.status, 400);
  assert.equal(seen?.url, "http://ai:44040/draft");
  assert.equal(seen?.body, body);
  assert.equal(seen?.headers["authorization"], "Bearer t0ken");
  assert.equal(seen?.headers["origin"], "https://app.example");
  assert.equal((await forwardDraft(request(), shared)).status, 400);
  const limited = await forwardDraft(request(), shared);
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /TOO_MANY_DRAFTS/);
  assert.equal((await forwardDraft(request("2.2.2.2"), shared)).status, 400);
  const refused = await forwardDraft(request(), deps({ fetch: async () => new Response("", { status: 401 }) }));
  // The code tells an operator which credential failed; a visitor is not shown the setting's name.
  const refusedText = await refused.text();
  assert.match(refusedText, /AI_REFUSED_APP/);
  assert.doesNotMatch(refusedText, /AI_API_TOKEN/);
  assert.doesNotMatch(await (await forwardDraft(request(), deps({ fetch: async () => new Response("", { status: 401 }) }))).text(), /t0ken/);
  const dead = await forwardDraft(request(), deps({ fetch: async () => Promise.reject(new Error("refused")) }));
  assert.equal(dead.status, 503);
});

test("RPC: the broadcast Tab sends for a transaction ME Pass signed passes the proxy unchanged, and the node's answer comes back", async () => {
  // ME Pass's real signed whoami (public on Mainnet as the fixture's hash).
  const field = JSON.parse(readFileSync(new URL("../../../packages/chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8")) as { hash: string; txRaw: string };
  const { deps: d, calls } = deps(() => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { code: 0, log: "", codespace: "", hash: field.hash } }), { status: 200 }));
  const result = await broadcastOne(Buffer.from(field.txRaw, "base64"), { network: "mainnet", rpcUrl: "http://app.test/api/chain/mainnet/rpc" }, async (url, init) => {
    const response = await handleRpc(new Request(url, { method: init.method, headers: init.headers, body: init.body }), d);
    return { status: response.status, text: () => response.text() };
  });
  assert.deepEqual(result, { network: "mainnet", accepted: true, code: 0, log: "", hash: field.hash });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://upstream:26657");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: field.txRaw } });
});
