/**
 * What stands in front of /draft and /explain: the bearer token (constant
 * time, failing closed), the per-IP rate limit, and the CORS allowlist, called
 * directly with an injected client IP (tests never listen on a port).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ME_TESTNET, ok } from "@tabai/shared";
import type { ChainReader } from "@trytabai/explain";
import { Hono } from "hono";

import { loadAiConfig } from "../src/config.js";
import { clientIpOf, sameSecret, type GuardOptions } from "../src/guard.js";
import { memoryLogger } from "../src/log.js";
import { createAiApp } from "../src/server.js";
import { DRAFT_REQUEST, FakeMeIds } from "./helpers.js";

const TOKEN = "a-shared-token-for-the-ai-service-0001";
const APP = "http://localhost:44000";
const noChain: ChainReader = { smart: async () => ok({}) };

function app(guard: Partial<GuardOptions> = {}, now = () => 1_000_000) {
  let ip = "203.0.113.7";
  const meIds = new FakeMeIds();
  const log = memoryLogger();
  const server = createAiApp({
    network: ME_TESTNET,
    drafter: { claude: null, meIds },
    explainer: { meIds, chain: noChain, deployment: {}, claude: null },
    log,
    guard: { token: TOKEN, allowedOrigins: [APP], perMinute: { "/draft": 2, "/explain": 3 }, perDay: { "/draft": 1_000, "/explain": 1_000 }, clientIp: () => ip, now, ...guard },
  });
  return { server, log, setIp: (value: string) => (ip = value) };
}

const send = (server: Hono, path: string, headers: Record<string, string> = {}, method = "POST") =>
  server.request(path, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body: JSON.stringify(DRAFT_REQUEST) } : {}) });
const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;

test("the token is required, compared exactly, and never logged", async () => {
  const { server, log } = app({ perMinute: { "/draft": 100, "/explain": 100 } });
  const missing = await send(server, "/draft");
  assert.equal(missing.status, 401);
  assert.equal(await code(missing), "UNAUTHENTICATED");
  assert.equal(missing.headers.get("www-authenticate"), "Bearer");
  assert.equal(await code(await send(server, "/draft", { authorization: `Bearer ${TOKEN}x` })), "UNAUTHENTICATED");
  assert.equal(await code(await send(server, "/draft", { authorization: TOKEN })), "UNAUTHENTICATED");
  const good = await send(server, "/draft", { authorization: `Bearer ${TOKEN}` });
  assert.equal(await code(good), "AI_UNCONFIGURED", "past the guard, the drafter answers");
  assert.ok(!log.lines.join("\n").includes(TOKEN));
  assert.equal((await server.request("/health")).status, 200, "health needs no token");
  assert.equal(sameSecret("abc", "abc"), true);
  assert.equal(sameSecret("abc", "abcd"), false);
});

test("with no token configured, the guarded routes fail closed", async () => {
  const { server } = app({ token: undefined });
  const refused = await send(server, "/explain", { authorization: "Bearer anything" });
  assert.equal(refused.status, 503);
  assert.equal(await code(refused), "AI_AUTH_UNCONFIGURED");
  const health = (await (await server.request("/health")).json()) as { auth_configured: boolean };
  assert.equal(health.auth_configured, false);
});

test("the rate limit counts per IP and per route, and resets each minute", async () => {
  let clock = 1_000_000;
  const { server, setIp } = app({}, () => clock);
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.notEqual((await send(server, "/draft", auth)).status, 429);
  assert.notEqual((await send(server, "/draft", auth)).status, 429);
  const limited = await send(server, "/draft", auth);
  assert.equal(limited.status, 429);
  assert.equal(await code(limited), "RATE_LIMITED");
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal(await code(await send(server, "/draft")), "RATE_LIMITED", "guessing tokens counts too");
  assert.notEqual(await code(await send(server, "/explain", auth)), "RATE_LIMITED", "another route has its own window");
  setIp("198.51.100.9");
  assert.notEqual(await code(await send(server, "/draft", auth)), "RATE_LIMITED", "another IP has its own window");
  setIp("203.0.113.7");
  clock += 60_000;
  assert.notEqual(await code(await send(server, "/draft", auth)), "RATE_LIMITED");
});

test("CORS allows the app's origin only, and answers its preflight without a token", async () => {
  const { server } = app();
  const preflight = await server.request("/draft", { method: "OPTIONS", headers: { origin: APP, "access-control-request-method": "POST" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), APP);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/);
  const allowed = await send(server, "/draft", { origin: APP, authorization: `Bearer ${TOKEN}` });
  assert.equal(allowed.headers.get("access-control-allow-origin"), APP);
  const foreign = await send(server, "/draft", { origin: "https://elsewhere.example", authorization: `Bearer ${TOKEN}` });
  assert.equal(foreign.status, 403);
  assert.equal(await code(foreign), "ORIGIN_REFUSED");
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  const foreignPreflight = await server.request("/explain", { method: "OPTIONS", headers: { origin: "https://elsewhere.example" } });
  assert.equal(foreignPreflight.status, 403);
});

test("the client IP is the socket peer, or the last forwarded hop behind a trusted proxy", async () => {
  const probe = (trust: boolean, headers: Record<string, string>) => {
    const server = new Hono();
    server.get("/", (c) => c.text(clientIpOf(trust)(c)));
    return server.request("/", { headers }, { incoming: { socket: { remoteAddress: "10.0.0.5" } } });
  };
  assert.equal(await (await probe(false, { "x-forwarded-for": "1.2.3.4" })).text(), "10.0.0.5", "a forwarded header is ignored without a trusted proxy");
  assert.equal(await (await probe(true, { "x-forwarded-for": "1.2.3.4, 203.0.113.9" })).text(), "203.0.113.9");
  assert.equal(await (await probe(true, {})).text(), "10.0.0.5");
  assert.equal(await (await probe(true, { "x-forwarded-for": "2001:db8:0:1:ffff::2" })).text(), "2001:db8:0:1::/64", "one IPv6 customer has a whole /64");
});

test("config: the token, the origin allowlist and the limits", () => {
  const set = loadAiConfig({
    AI_API_TOKEN: TOKEN,
    NEXT_PUBLIC_APP_URL: "http://localhost:44000/app",
    AI_TRUST_PROXY: "1",
    AI_RATE_LIMIT_DRAFT_PER_MINUTE: "3",
    INDEXER_API_URL: "http://127.0.0.1:44020",
  });
  assert.ok(set.ok);
  if (set.ok) {
    assert.equal(set.value.apiToken, TOKEN);
    assert.deepEqual(set.value.allowedOrigins, [APP]);
    assert.equal(set.value.trustProxy, true);
    assert.equal(set.value.draftPerMinute, 3);
    assert.equal(set.value.explainPerMinute, 60);
    assert.equal(set.value.indexerUrl, "http://127.0.0.1:44020");
    assert.equal(set.value.rpcUrl, ME_TESTNET.rpcUrl);
  }
  const explicit = loadAiConfig({ AI_ALLOWED_ORIGIN: "https://tab.example", NEXT_PUBLIC_APP_URL: "http://localhost:44000" });
  assert.ok(explicit.ok && explicit.value.allowedOrigins.length === 1 && explicit.value.allowedOrigins[0] === "https://tab.example");
  for (const [env, name] of [
    [{ AI_API_TOKEN: "short" }, "AI_API_TOKEN"],
    [{ AI_ALLOWED_ORIGIN: "not a url" }, "AI_ALLOWED_ORIGIN"],
    [{ AI_RATE_LIMIT_EXPLAIN_PER_MINUTE: "0" }, "AI_RATE_LIMIT_EXPLAIN_PER_MINUTE"],
    [{ INDEXER_API_URL: "ftp://x" }, "INDEXER_API_URL"],
  ] as const) {
    const result = loadAiConfig(env);
    assert.equal(result.ok, false, name);
    if (!result.ok) assert.equal(result.error.details?.["variable"], name);
  }
});

test("the day's ceiling holds over every client together, counts only authorised requests, and opens again at 00:00 UTC", async () => {
  let at = 86_400_000 * 10 + 1_000;
  const { server, setIp } = app({ perMinute: { "/draft": 100, "/explain": 100 }, perDay: { "/draft": 2, "/explain": 5 } }, () => at);
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.equal(await code(await send(server, "/draft")), "UNAUTHENTICATED", "a request without the token spends nothing");
  for (const ip of ["198.51.100.1", "198.51.100.2"]) {
    setIp(ip);
    assert.equal(await code(await send(server, "/draft", auth)), "AI_UNCONFIGURED");
  }
  setIp("198.51.100.3");
  const spent = await send(server, "/draft", auth);
  assert.equal(spent.status, 429);
  assert.equal(await code(spent), "DAILY_LIMIT_REACHED");
  assert.equal(spent.headers.get("retry-after"), String(86_400 - 1));
  assert.notEqual(await code(await send(server, "/explain", auth)), "DAILY_LIMIT_REACHED", "each route has its own ceiling");
  at += 86_400_000;
  assert.equal(await code(await send(server, "/draft", auth)), "AI_UNCONFIGURED");
});
