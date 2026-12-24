/**
 * The app's forwarders, called directly with an injected upstream: the mainnet
 * proxy as the app mounts it (the kit's own tests hold its rules), who a client
 * is, and the AI service's forwarder.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { EXPLAIN_READS, explainMessages, explainTransaction, ME_MAINNET, restSource } from "@trytabai/explain";
import { createChainProxy, RateLimiter, type ProxyOptions } from "@trytabai/me/proxy";

import { MAINNET_PROXY_REST_PATH, MAINNET_PROXY_RPC_PATH } from "../src/config/endpoints";
import { forwardDraft } from "../src/proxy/ai";
import { clientOf } from "../src/proxy/client";
import { handleIndexer } from "../src/proxy/indexer";
import { mainnetProxy, tabMainnetProxy } from "../src/proxy/mainnet";
import { broadcastOnce } from "@trytabai/me/mepass";

const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const CONTRACT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const CONFIG = "cosmos/base/node/v1beta1/config";

function proxyOver(answer: (url: string, init: { method: string; body?: string }) => Response = () => new Response('{"ok":true}', { status: 200 }), options: Partial<ProxyOptions> = {}) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const proxy = tabMainnetProxy({
    restUrl: "http://upstream:1317",
    rpcUrl: "http://upstream:26657",
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, ...(init.body === undefined ? {} : { body: init.body }) });
      return answer(url, init);
    },
    now: () => 0,
    ...options,
  });
  return { proxy, calls };
}

const get = (path: string, headers: Record<string, string> = {}) => new Request(`http://app.test${MAINNET_PROXY_REST_PATH}/${path}`, { headers });

test("the proxy answers at the paths the browser is given, and an ME ID that does not exist stays the node's 500", async () => {
  const notFound = '{"code":2,"message":"codespace did code 111: DID not found","details":[]}';
  const { proxy, calls } = proxyOver(() => new Response(notFound, { status: 500, headers: { "content-type": "application/json" } }));
  const response = await proxy(get(`metaearth/did/did?address=${ADDR}`));
  assert.equal(response.status, 500);
  assert.equal(await response.text(), notFound);
  assert.equal(calls[0]?.url, `http://upstream:1317/metaearth/did/did?address=${ADDR}`);
});

test("beyond the kit's reads, Tab's own pass: grants, a payer's fee allowances, the upgrade plan, and of raw state only the cw2 record", async () => {
  const { proxy, calls } = proxyOver();
  const status = async (path: string) => (await proxy(get(path))).status;
  // Delegated settlement reads its grants on mainnet too.
  assert.equal(await status(`cosmos/authz/v1beta1/grants?granter=${ADDR}&grantee=${ADDR}&msg_type_url=%2Fcosmwasm.wasm.v1.MsgExecuteContract&pagination.limit=100`), 200);
  assert.equal(await status(`cosmos/authz/v1beta1/grants/granter/${ADDR}?pagination.limit=100&pagination.key=abc`), 200);
  assert.equal(await status(`cosmos/authz/v1beta1/grants/grantee/${ADDR}?pagination.limit=100`), 200);
  assert.equal(await status(`cosmos/feegrant/v1beta1/allowances/${ADDR}`), 200);
  assert.equal(await status("cosmos/upgrade/v1beta1/current_plan"), 200);
  const cw2 = `cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw==`;
  assert.equal(await status(cw2), 200);
  assert.equal(calls.at(-1)?.url, `http://upstream:1317/${cw2}`);
  const passed = calls.length;
  // Another list, another query key, another raw key (here `config`), and one without its padding are refused.
  assert.equal(await status(`cosmos/authz/v1beta1/grants/other/${ADDR}`), 403);
  assert.equal(await status("cosmos/authz/v1beta1/grants?height=1"), 403);
  assert.equal(await status(`cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29uZmln`), 403);
  assert.equal(await status(`cosmwasm/wasm/v1/contract/${CONTRACT}/raw/Y29udHJhY3RfaW5mbw`), 403);
  assert.equal(await status(`${cw2}?height=1`), 403);
  assert.equal(await status("cosmos/staking/v1beta1/validators"), 403);
  assert.equal(calls.length, passed);
});

test("the app's proxy forwards only what it checked, follows no redirect and answers in JSON, whatever the node does", async () => {
  const rpc = (body: unknown) => new Request(`http://app.test${MAINNET_PROXY_RPC_PATH}`, { method: "POST", body: JSON.stringify(body) });
  const { proxy, calls } = proxyOver(() => new Response("<p>hello</p>", { status: 200, headers: { "content-type": "text/html" } }));
  assert.equal((await proxy(rpc({ jsonrpc: "2.0", id: 1, method: "status", Method: "broadcast_tx_commit" }))).status, 403);
  assert.equal(calls.length, 0);
  const page = await proxy(get(CONFIG));
  assert.equal(page.headers.get("content-type"), "application/json");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await proxyOver(() => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } })).proxy(get(CONFIG))).status, 502);
  assert.equal((await proxyOver(() => new Response(null, { status: 204 })).proxy(get(CONFIG))).status, 204);
});

/* ---------------------------------------------------------------- who is asking */

const FORGED = ["1.1.1.1, 203.0.113.7", "2.2.2.2, 203.0.113.7", "3.3.3.3, 9.9.9.9, 203.0.113.7"];

test("what a client writes into X-Forwarded-For does not choose the key it is limited under", async () => {
  const keyOf = (headers: Record<string, string>) => clientOf(new Request("http://app.test/", { headers }));
  for (const forged of FORGED) assert.equal(keyOf({ "x-forwarded-for": forged }), "203.0.113.7");
  assert.equal(keyOf({ "x-forwarded-for": "203.0.113.7" }), "203.0.113.7", "as Vercel writes it");
  // Without the header there is one shared key, whatever else the client sends.
  assert.equal(keyOf({}), keyOf({ "x-real-ip": "9.9.9.9", "x-vercel-forwarded-for": "8.8.8.8", forwarded: "for=7.7.7.7" }));
});

test("the mainnet proxy, the indexer forwarder and the AI forwarder all limit a forging client as one client", async () => {
  const { proxy } = proxyOver(undefined, { readsPerMinute: 2 });
  const reads: number[] = [];
  for (const forged of FORGED) reads.push((await proxy(get(CONFIG, { "x-forwarded-for": forged }))).status);
  assert.deepEqual(reads, [200, 200, 429]);
  assert.equal((await proxy(get(CONFIG, { "x-forwarded-for": "203.0.113.8" }))).status, 200, "another client is not affected");

  const indexer = { upstream: "http://indexer", limiter: new RateLimiter(2, 60_000), now: () => 0, fetch: async () => new Response("{}") };
  const lists: number[] = [];
  for (const forged of FORGED) lists.push((await handleIndexer(new Request("http://app.test/api/indexer/testnet/payments", { headers: { "x-forwarded-for": forged } }), ["payments"], indexer)).status);
  assert.deepEqual(lists, [200, 200, 429]);

  const ai = { aiUrl: "http://ai", token: "t", origin: undefined, limiter: new RateLimiter(2, 60_000), now: () => 0, fetch: async () => new Response("{}") };
  const drafts: number[] = [];
  for (const forged of FORGED) drafts.push((await forwardDraft(new Request("http://app.test/api/ai/draft", { method: "POST", body: "{}", headers: { "x-forwarded-for": forged } }), ai)).status);
  assert.deepEqual(drafts, [200, 200, 429]);
});

test("the routes serve the one proxy, each with its own method", async () => {
  const rest = await import("../app/api/chain/mainnet/rest/[...path]/route");
  const rpc = await import("../app/api/chain/mainnet/rpc/route");
  assert.equal(rest.GET, mainnetProxy);
  assert.equal(rpc.POST, mainnetProxy);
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
  const { proxy, calls } = proxyOver(() => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { code: 0, log: "", codespace: "", hash: field.hash } }), { status: 200 }));
  const result = await broadcastOnce(field.hash, Buffer.from(field.txRaw, "base64"), { network: "mainnet", rpcUrl: `http://app.test${MAINNET_PROXY_RPC_PATH}` }, async (url, init) => {
    const response = await proxy(new Request(url, init as RequestInit));
    return { status: response.status, text: () => response.text() };
  }).result;
  assert.deepEqual(result, { network: "mainnet", accepted: true, code: 0, log: "", hash: field.hash });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "http://upstream:26657");
  assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: field.txRaw } });
});

test("the kit's proxy lets through everything the explainer reads when it is given the explainer's list, and as little as before without it", async () => {
  const validator = "mevaloper1gvtxss79kgcu0spdq3elhlpsvjxy39l9mgl3kv";
  const coin = { denom: "umec", amount: "1000000" };
  const messages = [
    { "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: ADDR, to_address: ADDR, amount: [coin] },
    { "@type": "/cosmos.staking.v1beta1.MsgDelegate", delegator_address: ADDR, validator_address: validator, amount: coin },
    { "@type": "/cosmos.staking.v1beta1.MsgUndelegate", delegator_address: ADDR, validator_address: validator, amount: coin },
    { "@type": "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward", delegator_address: ADDR, validator_address: validator },
    { "@type": "/cosmos.authz.v1beta1.MsgRevoke", granter: ADDR, grantee: ADDR, msg_type_url: "/cosmos.bank.v1beta1.MsgSend" },
    { "@type": "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", granter: ADDR, grantee: ADDR },
    { "@type": "/cosmos.gov.v1.MsgVote", proposal_id: "9", voter: ADDR, option: "VOTE_OPTION_YES" },
    { "@type": "/ibc.applications.transfer.v1.MsgTransfer", source_port: "transfer", source_channel: "channel-0", token: coin, sender: ADDR, receiver: "osmo1" },
    { "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: ADDR, contract: CONTRACT, msg: { whoami: {} }, funds: [] },
  ];
  const run = async (allowRest: ProxyOptions["allowRest"]) => {
    const statuses: number[] = [];
    const proxy = createChainProxy({ basePath: "/api/me-chain", ...(allowRest === undefined ? {} : { allowRest }), fetch: async () => new Response("{}", { status: 501 }), now: () => 0 });
    const source = restSource(ME_MAINNET, {
      url: "https://site.test/api/me-chain/rest",
      fetch: async (url) => {
        const response = await proxy(new Request(url));
        statuses.push(response.status);
        return response;
      },
    });
    for (const message of messages) {
      const answer = await explainMessages([message], { source, signer: ADDR });
      assert.ok(answer.ok);
      assert.notEqual(answer.value.verdict, "ok", "what could not be read is never ok");
    }
    await explainTransaction("AB".repeat(32), { source });
    return statuses;
  };
  const listed = await run(EXPLAIN_READS);
  assert.ok(listed.length >= 15, `${listed.length} reads`);
  assert.ok(listed.every((status) => status === 501), "every read reached the node");
  assert.ok((await run(undefined)).includes(403));
});
