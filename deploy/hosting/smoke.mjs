#!/usr/bin/env node
/**
 * Smoke checks of the hosted deployment, over HTTPS, from the URLs in
 * deploy/hosting/gcp.json and deploy/hosting/vercel-projects.json.
 *
 *   node deploy/hosting/smoke.mjs
 *
 * - every back-end health route answers: 200 when the service is configured,
 *   503 `not_configured` when gcp.json says it is not; a service that names
 *   its chain (`chain_id` or `chainId`) reads the network gcp.json records for
 *   it (tab-ai-mainnet and tab-indexer-mainnet read me-chain), and each
 *   indexer must name it;
 * - each mainnet writer (once deployed) shows its daily fee budget;
 * - the AI service refuses /explain without the token, and accepts it with the
 *   token from the web app's origin (any answer but 401 and 403 is accepted;
 *   an explanation that names an undeployed contract is still an acceptance);
 * - the web app, its health route and the docs load, and the app's mainnet
 *   proxy answers one read-only `status` call.
 *
 * Exits 1 when any check fails. Prints no secret.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { gcloudFor, HOSTING, log } from "./lib/sh.mjs";

const config = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
const gcp = JSON.parse(readFileSync(join(HOSTING, "gcp.json"), "utf8"));
const vercelFile = join(HOSTING, "vercel-projects.json");
const vercel = existsSync(vercelFile) ? JSON.parse(readFileSync(vercelFile, "utf8")) : undefined;

const results = [];
const check = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
  }
};

async function get(url, init = {}) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(60_000), ...init });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, text, body };
}

const CHAIN_OF = { [config.network]: config.chainId, [config.mainnet.network]: config.mainnet.chainId };
/** The chain a health answer names, under either spelling. */
const chainIdOf = (body) => [body?.chain_id, body?.chainId].find((value) => typeof value === "string");
/** Services whose health must name their chain: reading the wrong network there is silent otherwise. */
const CHAIN_CHECKED = new Set(["tab-indexer", "tab-indexer-mainnet"]);

for (const [service, entry] of Object.entries(gcp.services)) {
  await check(`${service} health ${entry.health}`, async () => {
    const answer = await get(entry.health);
    if (entry.configured) {
      if (answer.status !== 200) throw new Error(`answered ${answer.status}: ${answer.text.slice(0, 200)}`);
      const expected = CHAIN_OF[entry.network ?? config.network];
      // The AI service names it chain_id, the indexer chainId; either must be the network's.
      const chain = chainIdOf(answer.body);
      if (chain !== undefined && chain !== expected) throw new Error(`reads ${chain}, expected ${expected}`);
      if (chain === undefined && CHAIN_CHECKED.has(service)) throw new Error(`its health names no chain; expected ${expected}`);
      return `200 ${answer.body?.status ?? ""} ${chain ?? ""}`.trim();
    }
    if (answer.status !== 503 || answer.body?.status !== "not_configured") throw new Error(`expected 503 not_configured, got ${answer.status}: ${answer.text.slice(0, 200)}`);
    return `503 not_configured (${answer.body.missing.join("; ")})`;
  });
}

// A mainnet writer must run with its daily fee budget: the gateway shows it on /status, the keeper on /health.
const BUDGET_ROUTE = { "tab-gateway-mainnet": "/status", "tab-keeper-mainnet": "/health" };
for (const [service, route] of Object.entries(BUDGET_ROUTE)) {
  const entry = gcp.services[service];
  if (entry === undefined || !entry.configured) continue;
  await check(`${service} runs with a daily fee budget`, async () => {
    const answer = await get(`${entry.url}${route}`);
    const limit = answer.body?.feeBudget?.limit;
    if (answer.status !== 200 || typeof limit !== "string") throw new Error(`no fee budget on ${route} (${answer.status}): ${answer.text.slice(0, 200)}`);
    return `limit ${limit} umec a UTC day, spent ${answer.body.feeBudget.spent ?? "not read yet"}`;
  });
}

const ai = gcp.services["tab-ai"].url;
// A well-formed request; before tab-book is deployed the explainer answers that it cannot explain it.
const book = gcp.contracts?.["tab-book"] ?? "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const explainBody = JSON.stringify({
  chain_id: config.chainId,
  contract: book,
  kind: "tab-book",
  sender: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m",
  msg: { settle: { did: "did:me:smoke", service_id: "tab.demo.a", denom: "umec", through_seq: 1 } },
  funds: [],
});
await check("AI /explain refuses a request without the token", async () => {
  const answer = await get(`${ai}/explain`, { method: "POST", headers: { "content-type": "application/json" }, body: explainBody });
  if (answer.status !== 401) throw new Error(`expected 401, got ${answer.status}: ${answer.text.slice(0, 200)}`);
  return `401 ${answer.body?.error?.code ?? ""}`.trim();
});
const aiMainnet = gcp.services["tab-ai-mainnet"]?.url;
if (aiMainnet !== undefined) {
  await check("mainnet AI /draft refuses a request without the token", async () => {
    const answer = await get(`${aiMainnet}/draft`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (answer.status !== 401) throw new Error(`expected 401, got ${answer.status}: ${answer.text.slice(0, 200)}`);
    return `401 ${answer.body?.error?.code ?? ""}`.trim();
  });
}
if (vercel?.app?.url) {
  await check("AI /explain accepts the token from the app's origin", async () => {
    const token = gcloudFor(config)(["secrets", "versions", "access", "latest", `--secret=${config.gcp.secrets.aiApiToken.name}`], { label: "read the AI token" });
    const answer = await get(`${ai}/explain`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: vercel.app.url },
      body: explainBody,
    });
    if (answer.status === 401 || answer.status === 403) throw new Error(`refused with ${answer.status}: ${answer.text.slice(0, 200)}`);
    if (answer.headers.get("access-control-allow-origin") !== vercel.app.url) throw new Error("no CORS allowance for the app's origin");
    return `${answer.status} ${answer.body?.error?.code ?? "explained"}`;
  });
  await check("web app loads", async () => {
    const answer = await get(vercel.app.url);
    if (answer.status !== 200) throw new Error(`answered ${answer.status}`);
    return "200";
  });
  if (vercel.app.vercelUrl && vercel.app.vercelUrl !== vercel.app.url) {
    // ME Pass opens the app at its .vercel.app address, so that one must keep serving too.
    await check("web app loads at its Vercel address", async () => {
      const answer = await get(vercel.app.vercelUrl);
      if (answer.status !== 200) throw new Error(`answered ${answer.status}`);
      return "200";
    });
  }
  await check("web app /api/health", async () => {
    const answer = await get(`${vercel.app.url}/api/health`);
    if (answer.status !== 200 || answer.body?.status !== "ok") throw new Error(`answered ${answer.status}: ${answer.text.slice(0, 200)}`);
    return `200 ${answer.body.chainId}`;
  });
  await check("web app mainnet proxy answers status", async () => {
    const answer = await get(`${vercel.app.url}/api/chain/mainnet/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "status", params: {} }),
    });
    const network = answer.body?.result?.node_info?.network;
    if (answer.status !== 200 || typeof network !== "string") throw new Error(`answered ${answer.status}: ${answer.text.slice(0, 200)}`);
    return `200 ${network} height ${answer.body.result.sync_info?.latest_block_height}`;
  });
}
if (vercel?.docs?.url) {
  await check("docs load", async () => {
    const answer = await get(vercel.docs.url);
    if (answer.status !== 200) throw new Error(`answered ${answer.status}`);
    return "200";
  });
}

for (const result of results) log(`${result.ok ? "ok  " : "FAIL"} ${result.name}: ${result.detail}`);
const failed = results.filter((result) => !result.ok).length;
log(`${results.length - failed} of ${results.length} passed`);
process.exitCode = failed === 0 ? 0 : 1;
