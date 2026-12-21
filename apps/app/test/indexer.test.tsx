/**
 * The indexer reads against a fake indexer: health and the lag rule, the
 * fallback to the node (always labelled, never mixed), the reads the app
 * moved to it (disputes by service and payments between two addresses;
 * receipts by payee are in receipts.test.tsx), the allowlisted route, run
 * records, and how each screen states where its list came from.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ok } from "@tabai/shared";

import { SourceLine } from "../components/app/kit";
import { ServiceDetailView, type ServiceDetail } from "../components/app/screens/services";
import { ReceiptsView } from "../components/app/screens/rounds";
import { RecordsView } from "../components/app/screens/records";
import { StatusBarView, indexerWords } from "../components/app/status-bar";
import { SignSheetBody } from "../components/app/sign-sheet";
import { indexerUrl } from "../src/config/contracts";
import { healthFrom, IndexerClient, MAX_HEALTHY_LAG, readWithFallback, sourceWords, type IndexerFetch } from "../src/indexer/client";
import { handleIndexer, indexerAllowed } from "../src/proxy/indexer";
import { RateLimiter } from "../src/proxy/mainnet";
import { recordsFromIndexer } from "../src/records/parse";
import { readIndexerRecords } from "../src/records/read";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const A = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const B = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const HASH = "AE774B0BE9B3C702CC84E55842E621F8D113B09E675BB39F6CC7770844A09E2B";

/** A fake indexer: routes to answers, and every path it was asked. */
function fakeIndexer(routes: Record<string, { status: number; body: unknown }>) {
  const asked: string[] = [];
  const fetchImpl: IndexerFetch = async (url) => {
    asked.push(url);
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (hit === undefined) return { status: 404, json: async () => ({ error: { message: "no route" } }) };
    return { status: hit[1].status, json: async () => hit[1].body };
  };
  return { asked, client: new IndexerClient("/api/indexer/testnet", fetchImpl) };
}

const index = (lagBlocks: number | null) => ({ lastHeight: 100, head: 100 + (lagBlocks ?? 0), lagBlocks });

test("health: ok and close is healthy; degraded, far behind, unknown lag or unset are not", () => {
  assert.deepEqual(healthFrom(200, { status: "ok", index: index(2) }), { state: "healthy", lagBlocks: 2 });
  assert.equal(healthFrom(200, { status: "degraded", index: index(0) }).state, "unhealthy");
  assert.deepEqual(healthFrom(200, { status: "ok", index: index(MAX_HEALTHY_LAG + 1) }), { state: "unhealthy", reason: `the indexer is ${MAX_HEALTHY_LAG + 1} blocks behind`, lagBlocks: MAX_HEALTHY_LAG + 1 });
  assert.equal(healthFrom(200, { status: "ok", index: index(null) }).state, "unhealthy");
  assert.deepEqual(healthFrom(503, { error: { code: "INDEXER_NOT_CONFIGURED" } }), { state: "unset" });
  assert.equal(healthFrom(500, {}).state, "unhealthy");
});

test("fallback: a healthy indexer answers; a failed read or a missing or unhealthy indexer reads the node and says why", async () => {
  const indexerOk = async () => ok({ value: "from indexer", lagBlocks: 3 });
  const indexerFails = async () => ({ ok: false as const, error: { category: "UPSTREAM" as const, code: "X", message: "boom", retryable: true } });
  const node = async () => ok("from node");
  assert.deepEqual(await readWithFallback({ state: "healthy", lagBlocks: 1 }, indexerOk, node), ok({ value: "from indexer", source: { kind: "indexer", lagBlocks: 3 } }));
  const failed = await readWithFallback({ state: "healthy", lagBlocks: 1 }, indexerFails, node);
  assert.ok(failed.ok);
  assert.equal(failed.value.value, "from node");
  assert.deepEqual(failed.value.source, { kind: "node", reason: "the indexer read failed (boom)" });
  const unset = await readWithFallback({ state: "unset" }, indexerOk, node);
  assert.ok(unset.ok);
  assert.deepEqual(unset.value.source, { kind: "node", reason: "this deployment has no indexer" });
  let called = false;
  const unhealthy = await readWithFallback({ state: "unhealthy", reason: "the indexer is 40 blocks behind", lagBlocks: 40 }, async () => ((called = true), indexerOk()), node);
  assert.equal(called, false);
  assert.ok(unhealthy.ok);
  assert.match(sourceWords(unhealthy.value.source), /because the indexer is 40 blocks behind; this may be incomplete/);
  assert.equal(sourceWords({ kind: "indexer", lagBlocks: 0 }), "From the indexer, up to date.");
});

test("the client: disputes by service in the book's shape, and paidBefore", async () => {
  const { client, asked } = fakeIndexer({
    "/api/indexer/testnet/disputes": {
      status: 200,
      body: { index: index(2), disputes: [{ did: "7", serviceId: "svc", denom: "umec", seq: 3, amount: "300", reasonHash: "ab", contestHash: null, status: "open", deadline: 10, openedAt: 5, resolvedBy: null, resolvedAt: null }] },
    },
    "/api/indexer/testnet/payments": { status: 200, body: { index: index(1), paidBefore: true, payments: [] } },
    "/api/indexer/testnet/health": { status: 200, body: { status: "ok", index: index(4) } },
  });
  const disputes = await client.disputesForService("svc");
  assert.ok(disputes.ok);
  assert.deepEqual(disputes.value.value[0], { did: "7", service_id: "svc", denom: "umec", seq: 3, amount: "300", reason_hash: "ab", contest_hash: null, status: "open", deadline: 10, opened_at: 5, resolved_at: null, resolved_by: null, financed: false, credit: "0" });
  assert.equal(disputes.value.lagBlocks, 2);
  assert.match(asked[0] ?? "", /serviceId=svc&limit=100$/);
  const paid = await client.paidBefore(A, B);
  assert.deepEqual(paid, ok({ value: true, lagBlocks: 1 }));
  assert.match(asked.at(-1) ?? "", new RegExp(`from=${A}&to=${B}&limit=1$`));
  assert.deepEqual(await client.health(), { state: "healthy", lagBlocks: 4 });
});

test("the client refuses an answer it cannot read rather than guessing", async () => {
  const { client } = fakeIndexer({
    "/api/indexer/testnet/disputes": { status: 200, body: { disputes: [{ did: 7 }] } },
    "/api/indexer/testnet/payments": { status: 200, body: { payments: [] } },
    [`/api/indexer/testnet/payees/${A}/receipts`]: { status: 500, body: { error: { message: "database down" } } },
  });
  assert.equal((await client.disputesForService("svc")).ok, false);
  assert.equal((await client.paidBefore(A, B)).ok, false);
  const receipts = await client.payeeReceipts(A);
  assert.ok(!receipts.ok);
  assert.match(receipts.error.message, /database down/);
  const down = new IndexerClient("/x", async () => Promise.reject(new Error("refused")));
  assert.equal((await down.health()).state, "unhealthy");
});

test("the route forwards only the indexer reads the app uses, and says when there is no indexer", async () => {
  assert.ok(indexerAllowed("/health", new URLSearchParams()));
  // Cloud Run's front end answers /healthz itself, so the app never asks for it.
  assert.ok(!indexerAllowed("/healthz", new URLSearchParams()));
  assert.ok(indexerAllowed("/disputes", new URLSearchParams("serviceId=a&limit=100")));
  assert.ok(indexerAllowed("/rounds/12/payouts", new URLSearchParams()));
  assert.ok(indexerAllowed("/payments", new URLSearchParams(`from=${A}&to=${B}&limit=1`)));
  assert.ok(indexerAllowed("/tabs", new URLSearchParams("serviceId=a&delinquent=true&limit=100")));
  assert.ok(!indexerAllowed("/tabs", new URLSearchParams("did=7")));
  assert.ok(!indexerAllowed("/keeper/overdue", new URLSearchParams()));
  assert.ok(!indexerAllowed("/disputes", new URLSearchParams("sql=1")));
  const seen: string[] = [];
  const deps = (upstream: string | undefined) => ({
    upstream,
    fetch: async (url: string) => {
      seen.push(url);
      return new Response('{"status":"ok"}', { status: 200 });
    },
    limiter: new RateLimiter(100, 60_000),
    now: () => 0,
  });
  const get = (path: string) => new Request(`http://app.test/api/indexer/testnet/${path}`);
  const unset = await handleIndexer(get("health"), ["health"], deps(undefined));
  assert.equal(unset.status, 503);
  assert.match(await unset.text(), /INDEXER_NOT_CONFIGURED/);
  assert.equal((await handleIndexer(get("health"), ["health"], deps("http://ix:44020"))).status, 200);
  assert.equal(seen[0], "http://ix:44020/health");
  assert.equal((await handleIndexer(get("keeper/overdue"), ["keeper", "overdue"], deps("http://ix:44020"))).status, 403);
  assert.equal((await handleIndexer(new Request("http://app.test/x", { method: "POST" }), ["health"], deps("http://ix:44020"))).status, 405);
  const down = await handleIndexer(get("health"), ["health"], { ...deps("http://ix:44020"), fetch: async () => Promise.reject(new Error("refused")) });
  assert.equal(down.status, 502);
  assert.equal(indexerUrl("testnet", { NEXT_PUBLIC_INDEXER_URL_TESTNET: "http://ix:44020/" }), "http://ix:44020");
  assert.equal(indexerUrl("mainnet", { NEXT_PUBLIC_INDEXER_URL_TESTNET: "http://ix" }), undefined);
});

test("run records from the indexer are read, merged after the deploy records, and the page says what the indexer gave", async () => {
  const records = recordsFromIndexer("testnet", { records: [{ txHash: HASH.toLowerCase(), height: 9, time: "2026-12-13T00:00:00Z", events: ["settled", "settled"], notApplied: 0 }, { txHash: "nope" }] });
  assert.deepEqual(records, [{ network: "testnet", source: "indexer", label: "settled", hash: HASH, height: 9, at: "2026-12-13T00:00:00Z", note: undefined }]);
  const fetchOk = (async () => new Response(JSON.stringify({ index: index(2), records: [{ txHash: HASH, events: ["round_paid"] }] }), { status: 200 })) as unknown as typeof fetch;
  const answer = await readIndexerRecords("testnet", "http://ix", fetchOk);
  assert.equal(answer.state, "ok");
  assert.deepEqual(await readIndexerRecords("testnet", undefined), { state: "unset" });
  const failed = await readIndexerRecords("testnet", "http://ix", (async () => new Response("", { status: 500 })) as unknown as typeof fetch);
  assert.equal(failed.state, "failed");
  const page = html(<RecordsView records={records ?? []} sources={[]} explorers={{ testnet: "t", mainnet: "m" }} indexer={{ testnet: answer, mainnet: failed }} />);
  assert.match(page, /ME Network Testnet: the indexer&#x27;s latest 1 transactions are included, 2 blocks behind the chain/);
  assert.match(page, /ME Network Mainnet: the indexer answered HTTP 500, so only the deploy records are listed and this may be incomplete/);
});

test("screens state where a list came from: the status bar, the inbox, receipts and the sign sheet", () => {
  assert.equal(indexerWords({ state: "unset" }), undefined);
  assert.equal(indexerWords({ state: "healthy", lagBlocks: 3 }), "index 3 blocks behind");
  assert.equal(indexerWords({ state: "unhealthy", reason: "x", lagBlocks: null }), "index unavailable");
  const bar = html(<StatusBarView networkName="T" heartbeat={{ latest: { height: 5, timeMs: 0 }, lastNewBlockAt: 0, paused: false, error: undefined }} nowMs={1000} indexer={{ state: "healthy", lagBlocks: 0 }} />);
  assert.match(bar, /index up to date/);
  assert.match(html(<SourceLine source={{ kind: "node", reason: "this deployment has no indexer" }} />), /may be incomplete/);

  const service = { service_id: "svc", owner: A, owner_did: "7", operator: A, collections: [{ denom: "umec", address: B }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated" as const, registered_at: 0, paused: false };
  const detail: ServiceDetail = { service, prices: [], pending: [], ledger: null, stats: null, inbox: { disputes: [], source: { kind: "indexer", lagBlocks: 2 } } };
  const page = html(<ServiceDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: detail }} nowSeconds={0} me={undefined} bondAmount="" bondDenom="umec" assets={[]} onBondAmount={noop} onBondDenom={noop} onDeposit={noop} onApply={noop} onPrune={noop} onAccept={noop} onContest={noop} onRetry={noop} />);
  assert.match(page, /From the indexer, 2 blocks behind the chain\./);

  const receipt = { roundId: 1, title: "R", mode: "lines" as const, roundStatus: "approved" as const, denom: "umec", payBy: 2_000_000_000, index: 0, amount: "5", state: "paid" as const, txHash: HASH };
  const receipts = html(<ReceiptsView networkName="T" explorerUrl="x" address={A} receipts={{ state: "ready", value: { receipts: [receipt], source: { kind: "node", reason: "the indexer is 40 blocks behind" } } }} nowSeconds={0} onRetry={noop} />);
  assert.match(receipts, /Read from the node because the indexer is 40 blocks behind; this may be incomplete\./);
  // Read from the node, the page says which Merkle leaves it cannot see.
  assert.match(receipts, /a leaf still waiting is known only from the round&#x27;s published tree/);

  const model = {
    status: "explained" as const,
    title: "Settle",
    sentence: "You pay.",
    amounts: [],
    recipients: [{ role: "Collection", address: B, amount: null, identity: null, identityTone: "muted" as const, firstPayment: true, note: null }],
    parties: [],
    facts: [],
    warnings: [],
    feeSentence: "",
    messageHash: null,
    complete: true,
    blocked: undefined,
    send: undefined,
  };
  const sheet = html(<SignSheetBody title="Settle" model={model} buildError={undefined} phase="ready" status={undefined} error={undefined} walletName={undefined} walletConnected explorerUrl="x" networkName="T" historySource="From the indexer, up to date." onConfirm={noop} />);
  assert.match(sheet, /Payment history: From the indexer, up to date\./);
});

test("before the indexer's health is known, lists wait and the status bar says it is checking", () => {
  assert.equal(indexerWords({ state: "checking" }), "index checking");
});
