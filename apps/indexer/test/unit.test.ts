import assert from "node:assert/strict";
import test from "node:test";

import { TAB_EVENTS } from "@tabai/chain";
import { ME_TESTNET } from "@tabai/shared";

import { createApi } from "../src/api.js";
import { ConfigError, loadConfig } from "../src/config.js";
import type { Sql } from "../src/db.js";
import type { TickReport } from "../src/ingest.js";
import type { IndexerStatus } from "../src/service.js";
import { decodeEvent, EVENT_NAMES, EVENT_SPEC, specMatchesTable } from "../src/decode.js";
import { keyCursor, page, positionCursor, readKeyCursor, readPageSize, readPositionCursor } from "../src/paging.js";
import { parseCaps } from "../src/project.js";
import { describe as describeRescan, rescanHeight } from "../src/rescan.js";
import { rowFingerprint } from "../src/rows.js";
import { appliedOf } from "../src/store.js";
import { CONTRACTS } from "./fake-chain.js";

test("the decoder knows every event of EVENTS.md, with its attributes in order", () => {
  assert.deepEqual([...EVENT_NAMES].sort(), Object.keys(TAB_EVENTS).sort());
  for (const name of EVENT_NAMES) assert.ok(specMatchesTable(name), name);
});

test("the decoder checks each attribute's type and reads none as absent", () => {
  const good = decodeEvent("delinquent_marked", { did: "did:me:1", service_id: "tab.demo.a", denom: "umec", seq: "7", by: CONTRACTS.book });
  assert.ok("event" in good);
  assert.equal(good.event.values["seq"], 7);
  const cases: [string, Record<string, string | null>, RegExp][] = [
    ["delinquent_marked", { did: "did:me:1", service_id: "tab.demo.a", denom: "umec", seq: "-1", by: CONTRACTS.book }, /seq is not a whole number/],
    ["delinquent_marked", { did: "did:me:1", service_id: "Bad Id", denom: "umec", seq: "1", by: CONTRACTS.book }, /service_id/],
    ["delinquent_marked", { did: "did:me:1", service_id: "tab.demo.a", denom: "umec", seq: "1", by: "cosmos1x" }, /by is not an me1 address/],
    ["delinquent_marked", { did: "did:me:1", service_id: "tab.demo.a", denom: "umec", seq: "1" }, /by is missing/],
    ["delinquent_marked", { did: null, service_id: "tab.demo.a", denom: "umec", seq: "1", by: CONTRACTS.book }, /did is not a DID/],
    ["delinquent_marked", { did: "d", service_id: "tab.demo.a", denom: "umec", seq: "99999999999999999999", by: CONTRACTS.book }, /2\^53/],
    ["settled", { did: "d", service_id: "tab.demo.a", denom: "umec", from_seq: "1", through_seq: "1", due: "1", to_service: "1", fee: "0", to_vault: "0", to_prepaid: "0", on_time: "yes", payer: CONTRACTS.book }, /on_time is not true or false/],
    ["dispute_opened", { did: "d", service_id: "tab.demo.a", denom: "umec", seq: "1", amount: "1", reason_hash: "ZZ", deadline: "1" }, /reason_hash/],
    ["bond_deposited", { service_id: "tab.demo.a", denom: "umec", amount: "1.5", from: CONTRACTS.book, free: "1" }, /amount is not an amount/],
    ["round_renamed", {}, /not an event this indexer knows/],
    ["change_dropped", { change_id: "1", target: "config", kind: "set_timelock", reason: "expired", superseded_by: "x" }, /superseded_by is not a whole number/],
  ];
  for (const [name, attributes, pattern] of cases) {
    const decoded = decodeEvent(name, attributes);
    assert.ok("problem" in decoded, `${name} ${JSON.stringify(attributes)}`);
    assert.match(decoded.problem, pattern);
  }
  const owner = decodeEvent("owner_registered", { did: "did:me:1", owner: CONTRACTS.book, guardian: null });
  assert.ok("event" in owner && owner.event.values["guardian"] === null);
  const agent = decodeEvent("agent_added", { did: "d", agent: CONTRACTS.book, label: null, expiry: "5", caps: null });
  assert.ok("event" in agent && Array.isArray(agent.event.values["caps"]) && (agent.event.values["caps"] as string[]).length === 0);
  assert.equal(Object.keys(EVENT_SPEC).length, Object.keys(TAB_EVENTS).length);
});

test("the decoder reads tab-rounds 0.3.0's Merkle-mode events", () => {
  const root = "ab".repeat(32);
  const mode = decodeEvent("round_mode", { round_id: "3", mode: "merkle" });
  assert.ok("event" in mode);
  assert.deepEqual(mode.event.values, { round_id: 3, mode: "merkle" });
  const sealed = decodeEvent("tree_sealed", { round_id: "3", split_version: "2", root, split_hash: "cd".repeat(32), line_count: "65536", total: "340282366920938463463374607431768211455" });
  assert.ok("event" in sealed);
  assert.deepEqual(sealed.event.values, { round_id: 3, split_version: 2, root, split_hash: "cd".repeat(32), line_count: 65_536, total: "340282366920938463463374607431768211455" });
  const claimed = decodeEvent("round_claimed", { round_id: "3", paid_count: "49", skipped_count: "1", paid_amount: "4900", skipped_amount: "100", processed: "50", done: "false" });
  assert.ok("event" in claimed);
  assert.equal(claimed.event.values["done"], false);
  assert.equal(claimed.event.values["processed"], 50);
  const refused: [string, Record<string, string | null>, RegExp][] = [
    ["round_mode", { round_id: "3", mode: null }, /mode is not text/],
    ["tree_sealed", { round_id: "3", split_version: "2", root: "AB".repeat(32), split_hash: "cd".repeat(32), line_count: "4", total: "1" }, /root is not lowercase hex/],
    ["tree_sealed", { round_id: "3", split_version: "2", root, split_hash: "cd".repeat(32), line_count: "4" }, /total is missing/],
    ["round_claimed", { round_id: "3", paid_count: "1", skipped_count: "0", paid_amount: "1", skipped_amount: "0", processed: "1", done: "yes" }, /done is not true or false/],
  ];
  for (const [name, attributes, pattern] of refused) {
    const decoded = decodeEvent(name, attributes);
    assert.ok("problem" in decoded, `${name} ${JSON.stringify(attributes)}`);
    assert.match(decoded.problem, pattern);
  }
});

test("caps parse as denom:max_spend and refuse anything else", () => {
  assert.deepEqual(parseCaps(["umec:5", "ibc/ABC:7"]), [{ denom: "umec", maxSpend: "5" }, { denom: "ibc/ABC", maxSpend: "7" }]);
  assert.throws(() => parseCaps(["umec"]), /denom:max_spend/);
  assert.throws(() => parseCaps(["umec:x"]), /denom:max_spend/);
});

test("rows of one transaction see each other, and rows with a problem are left out", () => {
  const row = (txIndex: number, eventIndex: number, name: string, attributes: Record<string, string | null>, problem: string | null = null) => ({
    height: 5,
    txIndex,
    eventIndex,
    txHash: "A".repeat(64),
    blockTime: 1,
    contract: CONTRACTS.rounds,
    name,
    attributes,
    enrichment: null,
    problem,
  });
  const paid = { round_id: "1", cursor: "3", paid_count: "2", skipped_count: "1", paid_amount: "5", skipped_amount: "2", done: "true" };
  const skipped = { round_id: "1", index: "1", address: CONTRACTS.book, amount: "2", reason: "kyc" };
  const applied = appliedOf([row(0, 3, "round_paid", paid), row(0, 4, "line_skipped", skipped), row(0, 5, "line_skipped", skipped, "bad"), row(1, 2, "line_skipped", skipped)]);
  assert.equal(applied.length, 3);
  assert.deepEqual(applied[0]?.txEvents.map((e) => e.name), ["round_paid", "line_skipped"]);
  assert.deepEqual(applied[2]?.txEvents.map((e) => e.eventIndex), [2]);
});

test("cursors carry a version and a key, and page sizes are refused out of range", () => {
  const position = { height: 9, txIndex: 1, eventIndex: 4 };
  assert.deepEqual(readPositionCursor(positionCursor(position)), { ok: true, value: position });
  assert.deepEqual(readKeyCursor(keyCursor("tab.demo.a")), { ok: true, value: "tab.demo.a" });
  assert.deepEqual(readPositionCursor(undefined), { ok: true, value: null });
  const old = Buffer.from("v1|9|1|4").toString("base64url");
  assert.equal(readPositionCursor(old).ok ? "" : (readPositionCursor(old) as { error: { code: string } }).error.code, "CURSOR_VERSION_UNKNOWN");
  const wrongKind = readPositionCursor(keyCursor("x"));
  assert.equal(wrongKind.ok, false);
  assert.deepEqual(readPageSize(undefined), { ok: true, value: 50 });
  assert.equal(readPageSize("0").ok, false);
  assert.equal(readPageSize("201").ok, false);
  assert.equal(readPageSize("abc").ok, false);
  assert.deepEqual(page([1, 2, 3], 2, String), { items: [1, 2], nextCursor: "2" });
  assert.deepEqual(page([1, 2], 2, String), { items: [1, 2], nextCursor: null });
});

test("the configuration needs a database, a start height and a trusted contract, and names a bad variable", () => {
  const env = { DATABASE_URL: "postgres://tab:tab@127.0.0.1:44050/tab", INDEXER_START_HEIGHT: "100", TAB_BOOK_ADDRESS: CONTRACTS.book };
  const config = loadConfig(env);
  assert.equal(config.port, 44_020);
  assert.equal(config.chain.network.chainId, "mechain_400-1");
  assert.equal(config.confirmations, 1);
  assert.equal(config.live, true);
  assert.equal(loadConfig({ ...env, INDEXER_LIVE: "0" }).live, false);
  assert.equal(config.ingest, "loop");
  assert.equal(config.tickSecret, undefined);
  const onRequest = loadConfig({ ...env, INDEXER_INGEST: "request", INDEXER_TICK_SECRET: "a-tick-secret-of-24-chars" });
  assert.equal(onRequest.ingest, "request");
  assert.equal(onRequest.tickSecret, "a-tick-secret-of-24-chars");
  // The public API: 120 points a minute, nobody's header believed, no webhooks, unless told otherwise.
  assert.deepEqual([config.apiPerMinute, config.trustProxy, config.webhooks], [120, false, undefined]);
  const key = "a webhook key of 32 characters or more";
  const hooks = { INDEXER_WEBHOOK_KEY: key, INDEXER_PUBLIC_URL: "https://api.example" };
  assert.deepEqual(loadConfig({ ...env, ...hooks, INDEXER_TRUST_PROXY: "1", INDEXER_API_PER_MINUTE: "300" }).webhooks, { masterKey: key, audience: "https://api.example", allowLocal: false });
  assert.equal(loadConfig({ ...env, ...hooks, INDEXER_WEBHOOK_ALLOW_LOCAL: "1" }).webhooks?.allowLocal, true);
  // Without a key the origin alone turns nothing on.
  assert.equal(loadConfig({ ...env, INDEXER_PUBLIC_URL: "https://api.example" }).webhooks, undefined);
  const bad: [Record<string, string>, string][] = [
    [{ ...env, ...hooks, INDEXER_WEBHOOK_KEY: "short" }, "INDEXER_WEBHOOK_KEY"],
    [{ ...env, INDEXER_WEBHOOK_KEY: key }, "INDEXER_PUBLIC_URL"],
    ...["https://api.example/", "https://api.example/v1", "api.example", "ftp://api.example"].map((url): [Record<string, string>, string] => [{ ...env, ...hooks, INDEXER_PUBLIC_URL: url }, "INDEXER_PUBLIC_URL"]),
    [{ ...env, ...hooks, ME_CHAIN_ID: "me-chain", INDEXER_WEBHOOK_ALLOW_LOCAL: "1" }, "INDEXER_WEBHOOK_ALLOW_LOCAL"],
    [{ ...env, INDEXER_TRUST_PROXY: "yes" }, "INDEXER_TRUST_PROXY"],
    [{ ...env, INDEXER_API_PER_MINUTE: "19" }, "INDEXER_API_PER_MINUTE"],
    [{ ...env, DATABASE_URL: "mysql://x" }, "DATABASE_URL"],
    [{ ...env, INDEXER_START_HEIGHT: "" }, "INDEXER_START_HEIGHT"],
    [{ ...env, TAB_BOOK_ADDRESS: "" }, "TAB_BOOK_ADDRESS"],
    [{ ...env, TAB_BOND_ADDRESS: "cosmos1abc" }, "TAB_BOND_ADDRESS"],
    [{ ...env, TAB_BOND_ADDRESS: CONTRACTS.book }, "TAB_BOOK_ADDRESS"],
    [{ ...env, INDEXER_CHUNK_HEIGHTS: "0" }, "INDEXER_CHUNK_HEIGHTS"],
    [{ ...env, INDEXER_LIVE: "yes" }, "INDEXER_LIVE"],
    [{ ...env, INDEXER_INGEST: "cron" }, "INDEXER_INGEST"],
    [{ ...env, INDEXER_INGEST: "request" }, "INDEXER_TICK_SECRET"],
    [{ ...env, INDEXER_TICK_SECRET: "short" }, "INDEXER_TICK_SECRET"],
    [{ ...env, ME_CHAIN_ID: "other-1" }, "ME_CHAIN_ID"],
  ];
  for (const [values, variable] of bad) {
    assert.throws(() => loadConfig(values), (error: unknown) => error instanceof ConfigError && error.variable === variable, variable);
  }
});

test("POST /tick exists only when ingesting on request, needs the secret, and joins a tick already running", async () => {
  const idle: IndexerStatus = {
    running: false,
    primed: false,
    lastHeight: null,
    head: null,
    headTime: null,
    lagBlocks: null,
    headAgeSeconds: null,
    chain: "unknown",
    caughtUp: false,
    ticks: 0,
    eventsInserted: 0,
    rebuilds: 0,
    consecutiveFailures: 1,
    lastError: { code: "CHAIN_UNREACHABLE", message: "the node did not answer" },
    lastTickAt: null,
    live: { state: "off", reconnects: 0, lastBlock: null, lastTx: null },
  };
  // The tick route never touches the database.
  const sql = {} as Sql;
  const without = createApi({ sql, network: ME_TESTNET, status: () => idle });
  assert.equal((await without.request("/tick", { method: "POST" })).status, 404);

  const secret = "a-tick-secret-of-24-chars";
  const report: TickReport = { head: 10, headTime: 1, fromHeight: 5, toHeight: 9, caughtUp: true, idle: false, transactions: 0, outcome: null, problems: [] };
  let runs = 0;
  let release: (value: TickReport | null) => void = () => {};
  const app = createApi({
    sql,
    network: ME_TESTNET,
    status: () => idle,
    tick: {
      secret,
      run: () => {
        runs += 1;
        return new Promise<TickReport | null>((resolve) => {
          release = resolve;
        });
      },
    },
  });
  assert.equal((await app.request("/tick", { method: "POST" })).status, 403);
  assert.equal((await app.request("/tick", { method: "POST", headers: { authorization: "Bearer wrong-secret-wrong-secret" } })).status, 403);
  const first = app.request("/tick", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  const second = app.request("/tick", { method: "POST", headers: { "x-indexer-secret": secret } });
  await new Promise((resolve) => setImmediate(resolve));
  release(report);
  const answers = await Promise.all([first, second]);
  assert.equal(runs, 1, "the second request joined the first tick");
  for (const answer of answers) assert.deepEqual(await answer.json(), report);

  const failing = app.request("/tick", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  await new Promise((resolve) => setImmediate(resolve));
  release(null);
  const failed = await failing;
  assert.equal(failed.status, 503);
  assert.equal(((await failed.json()) as { error: { code: string } }).error.code, "CHAIN_UNREACHABLE");
});

test("the rescan job takes one whole height and refuses anything else, changing nothing", () => {
  assert.deepEqual(rescanHeight(["--from", "5800000"]), { ok: true, height: 5800000 });
  for (const argv of [[], ["--from"], ["--from", "0"], ["--from", "-3"], ["--from", "12.5"], ["--from", "1e6"], ["--from", " 7"], ["5800000"], ["--from", "99999999999999999999"]]) {
    const parsed = rescanHeight(argv);
    assert.equal(parsed.ok, false, argv.join(" "));
  }
  assert.match(describeRescan({ kind: "rewound", before: 900, after: 499 }, 500), /from 900 to 499; the next ticks read heights from 500 again/);
  assert.match(describeRescan({ kind: "unchanged", cursor: 400 }, 500), /nothing changed/);
  assert.match(describeRescan({ kind: "never-ran" }, 500), /has not run yet/);
});

test("a row's fingerprint changes when only its problem does, so a rescan that now decodes it replaces the range", () => {
  const row = {
    height: 10,
    txIndex: 0,
    eventIndex: 2,
    txHash: "AB".repeat(32),
    blockTime: 1_700_000_000,
    contract: CONTRACTS.book,
    name: "delinquent_marked",
    attributes: { did: "did:me:1", service_id: "tab.demo.a", denom: "umec", seq: "7", by: CONTRACTS.book },
    enrichment: null,
    problem: "tab_delinquent_marked is not an event this indexer knows",
  };
  const decodedNow = { ...row, problem: null };
  assert.notEqual(rowFingerprint(row), rowFingerprint(decodedNow));
  assert.equal(rowFingerprint(row), rowFingerprint({ ...row, blockTime: 1 }), "the block time is not part of it");
  assert.equal(appliedOf([row]).length, 0, "a stored problem is not applied");
  assert.equal(appliedOf([decodedNow]).length, 1);
});
