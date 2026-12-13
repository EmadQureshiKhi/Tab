/**
 * The contract config (overrides, the generated table, refusals of bad
 * values), the browser endpoints (mainnet through the proxy) and the REST
 * readers (smart queries, ME ID, refusals worded as the chain layer words them).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { aiConfigured, aiServiceUrl, CONTRACT_ENV_NAMES, contractEnvName, resolveContracts } from "../src/config/contracts";
import { browserEndpoints } from "../src/config/endpoints";
import { identityCard } from "../src/identity";
import { isNotFoundError, latestBlock, meIdReaderFor, readConfig, smartQuery, type AppFetch } from "../src/chain/reads";

const BOOK = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";

test("contracts: an override wins, the generated table fills the rest, and junk is ignored", () => {
  const generated = { testnet: { probe: BOOK }, mainnet: {} };
  assert.deepEqual(resolveContracts("testnet", {}, generated), { probe: BOOK });
  assert.deepEqual(resolveContracts("testnet", { NEXT_PUBLIC_TAB_BOOK_TESTNET: BOOK, NEXT_PUBLIC_TAB_PROBE_TESTNET: "junk" }, generated), { "tab-book": BOOK });
  assert.deepEqual(resolveContracts("mainnet", { NEXT_PUBLIC_TAB_BOOK_TESTNET: BOOK }, generated), {});
  assert.equal(contractEnvName("tab-rounds", "mainnet"), "NEXT_PUBLIC_TAB_ROUNDS_MAINNET");
  assert.equal(CONTRACT_ENV_NAMES.length, 12);
  assert.equal(aiServiceUrl("testnet", { NEXT_PUBLIC_AI_URL_TESTNET: "http://127.0.0.1:44040/" }), "http://127.0.0.1:44040");
  assert.equal(aiServiceUrl("mainnet", { NEXT_PUBLIC_AI_URL_MAINNET: "https://ai-mainnet.example/" }), "https://ai-mainnet.example");
  // Each network reads only its own service: a Testnet one never drafts for Mainnet.
  assert.equal(aiServiceUrl("mainnet", { NEXT_PUBLIC_AI_URL_TESTNET: "http://127.0.0.1:44040" }), undefined);
  assert.equal(aiServiceUrl("testnet", { NEXT_PUBLIC_AI_URL_TESTNET: "ftp://x" }), undefined);
  assert.equal(aiServiceUrl("testnet", {}), undefined);
  assert.equal(aiConfigured("testnet", { NEXT_PUBLIC_AI_URL_TESTNET: "http://a" }), false);
  assert.equal(aiConfigured("testnet", { NEXT_PUBLIC_AI_URL_TESTNET: "http://a", AI_API_TOKEN: "x" }), true);
  assert.equal(aiConfigured("mainnet", { NEXT_PUBLIC_AI_URL_TESTNET: "http://a", AI_API_TOKEN: "x" }), false);
});

test("endpoints: testnet direct, mainnet through this app's proxy as absolute URLs", () => {
  const testnet = browserEndpoints("testnet", "https://app.example");
  assert.equal(testnet.proxied, false);
  assert.equal(testnet.restUrl, "https://beta-hub-1317.explorer-testnet.me");
  const mainnet = browserEndpoints("mainnet", "https://app.example/");
  assert.equal(mainnet.proxied, true);
  assert.equal(mainnet.restUrl, "https://app.example/api/chain/mainnet/rest");
  assert.equal(mainnet.rpcUrl, "https://app.example/api/chain/mainnet/rpc");
});

function rest(routes: Record<string, { status: number; body: unknown }>): { fetch: AppFetch; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    fetch: async (url) => {
      seen.push(url);
      const path = url.replace("https://beta-hub-1317.explorer-testnet.me", "");
      const hit = Object.entries(routes).find(([prefix]) => path.startsWith(prefix));
      if (hit === undefined) return { status: 404, text: async () => '{"code":5,"message":"not found"}' };
      return { status: hit[1].status, text: async () => JSON.stringify(hit[1].body) };
    },
  };
}

test("smart queries go as URL-safe base64 and come back as data, or as the contract's refusal", async () => {
  const ok = rest({ "/cosmwasm/wasm/v1/contract/": { status: 200, body: { data: { owner: { did: "1" } } } } });
  const answer = await smartQuery<{ owner: { did: string } }>(readConfig(browserEndpoints("testnet", "x"), ok.fetch), BOOK, { owner_by_address: { address: ADDR } });
  assert.ok(answer.ok);
  assert.equal(answer.value.owner.did, "1");
  assert.doesNotMatch(ok.seen[0] ?? "", /smart\/[^/]*[+/]/);
  const refused = rest({ "/cosmwasm/": { status: 500, body: { code: 2, message: "codespace wasm code 9: query wasm contract failed: owner not found" } } });
  const no = await smartQuery(readConfig(browserEndpoints("testnet", "x"), refused.fetch), BOOK, {});
  assert.ok(!no.ok);
  assert.equal(no.error.code, "CONTRACT_ERROR");
  assert.ok(isNotFoundError(no.error));
});

test("the ME ID reader maps the chain layer's record into the explainer's", async () => {
  const found = rest({
    "/metaearth/did/did": { status: 200, body: { info: { did: "2612129581092", address: ADDR, status: "DID_STATUS_ACTIVE", regionId: "ken", kycLevel: "KYC_LEVEL_TWO", sub_account: "" } } },
  });
  const read = await meIdReaderFor(readConfig(browserEndpoints("testnet", "x"), found.fetch)).read(ADDR);
  assert.deepEqual(read, { ok: true, value: { found: true, record: { did: "2612129581092", address: ADDR, status: "active", kyc_level: 2, region: "ken" } } });
  const none = rest({ "/metaearth/did/did": { status: 500, body: { code: 2, message: "codespace did code 111: DID not found" } } });
  assert.deepEqual(await meIdReaderFor(readConfig(browserEndpoints("testnet", "x"), none.fetch)).read(ADDR), { ok: true, value: { found: false } });
});

test("the latest block is read from either block shape", async () => {
  const r = rest({ "/cosmos/base/tendermint": { status: 200, body: { sdk_block: { header: { height: "42", time: "2026-12-13T00:00:00Z" } } } } });
  const block = await latestBlock(readConfig(browserEndpoints("testnet", "x"), r.fetch));
  assert.deepEqual(block, { ok: true, value: { height: 42, timeMs: Date.parse("2026-12-13T00:00:00Z") } });
});

test("identity card: every refusal and tier in the exact words", () => {
  const card = (active: boolean, kycLevel: number) =>
    identityCard({ found: true, id: { did: "7", address: ADDR, active, kycLevel, regionId: "ken", subAccount: "" } });
  const none = identityCard({ found: false });
  assert.equal(none.headline, "This address has no ME ID; use your main ME Pass address.");
  assert.match(none.detail, /EVM-style address/);
  assert.equal(none.canRegister, false);
  assert.equal(card(false, 2).kind, "inactive");
  assert.match(card(false, 2).detail, /settle still works/);
  assert.equal(card(true, 0).kind, "inactive");
  assert.equal(card(true, 1).headline, "Verified human, KYC level 1, region Kenya (ken).");
  assert.match(card(true, 1).detail, /Advanced Verification/);
  assert.equal(card(true, 1).canRegister, true);
  assert.equal(card(true, 2).headline, "Verified human, KYC level 2, region Kenya (ken).");
  assert.equal(card(true, 5).tier, 2);
});

test("a settle link: every parameter checked, the amount kept only to compare", async () => {
  const { parseSettleLink } = await import("../src/screens/settle-link");
  const good = parseSettleLink({ did: "2612129581092", service: "tab.demo.a", denom: "umec", through: "4", amount: "600000", chain: "mechain_400-1" });
  assert.deepEqual(good, { did: "2612129581092", service: "tab.demo.a", denom: "umec", through: 4, amount: "600000", chain: "mechain_400-1", problems: [] });
  const bad = parseSettleLink({ did: "abc", service: "UPPER", denom: "u", through: "-1", amount: "1.5", chain: "other-1" });
  assert.equal(bad.problems.length, 6);
  assert.deepEqual(parseSettleLink({}).problems, []);
});

test("each contract's own 'no such record' words count as not found, and nothing else does", () => {
  const refusal = (contractMessage: string) => ({ category: "CHAIN" as const, code: "CONTRACT_ERROR", message: "x", retryable: false, details: { contractMessage } });
  for (const words of [
    "Generic error: me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq is not a registered owner",
    "no owner is registered for DID 7",
    "no service tab.demo.a",
    "unknown service x",
    "no tab for 7 with tab.demo.a in umec",
    "no dispute on delivery 3",
    "no queued change 4",
    "round 9 does not exist",
    "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq is not an agent",
    "tab_book::state::Owner not found",
  ]) {
    assert.equal(isNotFoundError(refusal(words)), true, words);
  }
  for (const words of ["the ME ID of x is not active", "Error parsing into type", "agent x belongs to another owner"]) {
    assert.equal(isNotFoundError(refusal(words)), false, words);
  }
  assert.equal(isNotFoundError({ category: "UPSTREAM", code: "READ_FAILED", message: "not found", retryable: true }), false);
});

test("a missing record reads as nothing to show, not as a failure", async () => {
  const { missingRecord } = await import("../src/chain/reads");
  assert.equal(missingRecord("the contract refused the query: Generic error: no tab for 7 with s in umec"), "no tab for 7 with s in umec");
  assert.equal(missingRecord("the contract refused the query: round 4 does not exist"), "round 4 does not exist");
  assert.equal(missingRecord("the node could not run the query: timeout"), undefined);
  assert.equal(missingRecord("the node could not run the query: HTTP 404 not found"), undefined);
  assert.equal(missingRecord("no tab for 7 with s in umec"), undefined);
});

test("contract-event searches go to RPC tx_search, which takes hyphenated event types", async () => {
  const { searchTxs } = await import("../src/chain/reads");
  let sent: { url: string; body: string } | undefined;
  const fetchImpl: AppFetch = async (url, init) => {
    sent = { url, body: init?.body ?? "" };
    return {
      status: 200,
      text: async () =>
        JSON.stringify({ result: { txs: [{ hash: "ab".repeat(32), height: "9", tx_result: { code: 0, events: [{ type: "wasm-tab_dispute_opened", attributes: [{ key: "seq", value: "3", index: true }] }] } }, { hash: "cd".repeat(32), height: "8", tx_result: { code: 5 } }] } }),
    };
  };
  const found = await searchTxs(readConfig(browserEndpoints("testnet", "x"), fetchImpl), ["wasm-tab_dispute_opened.service_id='svc'"], 50);
  assert.ok(found.ok);
  assert.deepEqual(found.value, [{ hash: "AB".repeat(32), height: 9, timestamp: "", events: [{ type: "wasm-tab_dispute_opened", attributes: [{ key: "seq", value: "3" }] }] }]);
  assert.equal(sent?.url, "https://beta-hub-26657.explorer-testnet.me");
  assert.deepEqual(JSON.parse(sent?.body ?? "{}").params, { query: "wasm-tab_dispute_opened.service_id='svc'", page: "1", per_page: "50", order_by: "desc" });
  const failed = await searchTxs(readConfig(browserEndpoints("testnet", "x"), async () => ({ status: 500, text: async () => JSON.stringify({ error: { data: "timeout" } }) })), ["a.b='c'"]);
  assert.ok(!failed.ok);
  assert.match(failed.error.message, /timeout/);
});
