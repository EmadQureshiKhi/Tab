/**
 * The gateway's parts on their own: the queue's unknown-outcome path, the
 * operator sender's ordering and sequence tracking, the durable ledger, the
 * claim window, and the configuration with its services file.
 */

import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeFiles from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { holdFor } from "../dist/assemble.js";
import { checkFreshness, createNonceGuard } from "../dist/authorisation.js";
import { claimWindow, createChainClock } from "../dist/clock.js";
import { DEFAULT_SERVICES_FILE, loadGatewayConfig, parseServicesFile, readServicesFile } from "../dist/config.js";
import { createDenyList } from "../dist/deny.js";
import { JOURNAL_RETRY_MS, openDeliveryJournal, SLOW_WRITE_MS } from "../dist/journal.js";
import { LEDGER_FILE, openPrepayLedger } from "../dist/ledger.js";
import { createMinuteLimiter } from "../dist/limiter.js";
import { createDeliveryQueue } from "../dist/queue.js";
import { createOperatorSender } from "../dist/sender.js";
import { tempDir } from "./helpers.mjs";

const terms = (nonce, overrides = {}) => ({
  agent: "me1agent",
  did: "1",
  serviceId: "tab.demo.a",
  denom: "umec",
  tool: "quote.generate",
  units: 1,
  unitPrice: 10n,
  amount: 10n,
  issuedAt: 1_000n,
  nonce: BigInt(nonce),
  signature: new Uint8Array(64),
  ...overrides,
});

// ---------------------------------------------------------------- queue

test("an unknown outcome is looked up by hash before anything is sent again", async () => {
  const sent = [];
  let lookups = 0;
  let landed = false;
  const queue = createDeliveryQueue({
    maxItems: 10,
    flushIntervalMs: 10_000,
    chainNowSeconds: () => 1_000,
    record: async (items) => {
      sent.push(items.length);
      return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "not seen", retryable: true, details: { txHash: "AB".repeat(32) } } };
    },
    lookup: async (hash, items) => {
      lookups += 1;
      assert.equal(hash, "AB".repeat(32));
      return { ok: true, value: landed ? { txHash: hash, recorded: items.map((_, index) => ({ index, seq: BigInt(index + 1) })), rejected: [] } : null };
    },
  });
  for (const n of [1, 2]) queue.commit(queue.reserve(terms(n)));
  assert.equal((await queue.flush()).ok, false);
  assert.equal(queue.size(), 2);
  landed = true;
  const found = await queue.flush();
  assert.equal(found.ok, true);
  assert.equal(lookups, 1);
  assert.deepEqual(sent, [2], "found by hash, so never sent twice");
  assert.equal(queue.size(), 0);
});

test("an unknown outcome that never landed is sent again; reservations count as pending until released", async () => {
  let attempt = 0;
  const queue = createDeliveryQueue({
    maxItems: 10,
    flushIntervalMs: 10_000,
    chainNowSeconds: () => 1_000,
    record: async (items) => {
      attempt += 1;
      if (attempt === 1) return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "x", retryable: true, details: { txHash: "CD".repeat(32) } } };
      return { ok: true, value: { txHash: "EF".repeat(32), recorded: items.map((_, index) => ({ index, seq: 1n })), rejected: [] } };
    },
    lookup: async () => ({ ok: true, value: null }),
  });
  const held = queue.reserve(terms(1));
  assert.equal(queue.pending(() => true), 10n);
  queue.release(held);
  assert.equal(queue.pending(() => true), 0n);
  queue.commit(queue.reserve(terms(2)));
  await queue.flush();
  assert.equal((await queue.flush()).ok, true);
  assert.equal(attempt, 2);
  assert.equal(queue.size(), 0);
});

test("a batch that landed after it was sent again counts as recorded; the same refusal for a call sent once is reported", async () => {
  const already = [];
  const refused = [];
  let attempt = 0;
  const queue = createDeliveryQueue({
    maxItems: 10,
    flushIntervalMs: 10_000,
    chainNowSeconds: () => 1_000,
    record: async (items) => {
      attempt += 1;
      if (attempt === 1) return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "x", retryable: true, details: { txHash: "CD".repeat(32) } } };
      return { ok: true, value: { txHash: "EF".repeat(32), recorded: [], rejected: items.map((_, index) => ({ index, code: 13, reason: "nonce_not_increasing" })) } };
    },
    lookup: async () => ({ ok: true, value: null }),
    onAlreadyRecorded: (items, txHash) => already.push([items.map((item) => item.nonce), txHash]),
    onUnrecorded: (entries) => refused.push(...entries.map((entry) => [entry.item.nonce, entry.reason])),
  });
  queue.restore(terms(1));
  queue.commit(queue.reserve(terms(2)));
  await queue.flush();
  queue.commit(queue.reserve(terms(3)));
  assert.equal((await queue.flush()).ok, true);
  assert.equal((await queue.flush()).ok, true);
  assert.equal(queue.size(), 0);
  assert.deepEqual(already.flatMap(([nonces]) => nonces), [1n, 2n]);
  assert.deepEqual(refused, [[3n, "nonce_not_increasing"]]);
});

test("the queue flushes by itself at its size bound and never sends more than 50", async () => {
  const sizes = [];
  const queue = createDeliveryQueue({
    maxItems: 500,
    flushIntervalMs: 10_000,
    chainNowSeconds: () => 1_000,
    record: async (items) => {
      sizes.push(items.length);
      return { ok: true, value: { txHash: "AA".repeat(32), recorded: [], rejected: [] } };
    },
  });
  for (let n = 1; n <= 50; n += 1) queue.commit(queue.reserve(terms(n)));
  await queue.flush();
  assert.equal(sizes[0], 50);
});

/** The contract refusing a whole message: nothing was sent, or nothing it did was kept. */
const wholeRefused = { ok: false, error: { category: "CHAIN", code: "CONTRACT_ERROR", message: "the contract refused the message", retryable: false } };

/** A queue whose book fails the whole message for any item `bad` names, and records the rest. */
function pickyQueue(bad, options = {}) {
  const seen = { sent: [], billed: [], lost: [], failed: 0 };
  const clock = { at: 1_000_000 };
  const queue = createDeliveryQueue({
    maxItems: 20,
    flushIntervalMs: 10_000,
    now: () => clock.at,
    chainNowSeconds: () => Math.floor(clock.at / 1000),
    record: async (items) => {
      seen.sent.push(items.map((item) => Number(item.nonce)));
      if (items.some(bad)) return wholeRefused;
      // The book refuses a nonce at or below the last one it took, item by item.
      if (items.some((item) => item.nonce <= (seen.highest ?? 0n))) return { ok: true, value: { txHash: "B", recorded: [], rejected: items.map((_, index) => ({ index, reason: "nonce_not_increasing", code: 4 })) } };
      seen.billed.push(...items.map((item) => Number(item.nonce)));
      return { ok: true, value: { txHash: "A", recorded: items.map((_, index) => ({ index, seq: 1n })), rejected: [] } };
    },
    onUnrecorded: (entries) => seen.lost.push(...entries.map((entry) => [Number(entry.item.nonce), entry.reason])),
    onFlushFailed: () => (seen.failed += 1),
    ...options,
  });
  const serve = (nonce, overrides = {}) => queue.commit(queue.reserve(terms(nonce, { issuedAt: BigInt(Math.floor(clock.at / 1000)), ...overrides })));
  return { queue, seen, clock, serve };
}

test("an item the contract fails a whole message for costs the ones beside it nothing, and does not stop the gateway", async () => {
  const { queue, seen, clock, serve } = pickyQueue((item) => item.nonce === 3n);
  for (let n = 1; n <= 8; n += 1) await serve(n, { agent: `me1agent${n}` });
  assert.equal((await queue.flush()).ok, true);
  assert.deepEqual(seen.billed, [1, 2, 4, 5, 6, 7, 8], "each once, in order");
  assert.deepEqual([queue.size(), seen.failed, queue.failing()], [1, 1, false]);

  // It is left alone for a minute, so it does not cost every flush a search; then it is tried again.
  const before = seen.sent.length;
  for (let n = 9; n <= 12; n += 1) {
    clock.at += 10_000;
    await serve(n, { agent: `me1agent${n}` });
    assert.equal((await queue.flush()).ok, true);
  }
  assert.deepEqual(seen.sent.slice(before), [[9], [10], [11], [12]]);
  for (let minutes = 0; minutes < 3; minutes += 1) {
    clock.at += 60_000;
    await queue.flush();
    assert.deepEqual([seen.sent.at(-1), queue.failing()], [[3], false], "alone, and one known bad item is not a book that cannot be reached");
  }
  clock.at += 70_000;
  await queue.flush();
  assert.deepEqual([queue.size(), seen.lost], [0, [[3, "CLAIM_EXPIRED_IN_QUEUE"]]]);
});

test("later calls of the same agent go ahead of the one the contract fails a message for, which the book then refuses by its nonce", async () => {
  let bad = 2n;
  const { queue, seen, clock, serve } = pickyQueue((item) => item.nonce === bad, { onAlreadyRecorded: () => assert.fail("it was never recorded") });
  for (let n = 1; n <= 4; n += 1) await serve(n);
  assert.equal((await queue.flush()).ok, true);
  assert.deepEqual([seen.billed, queue.size()], [[1, 3, 4], 1]);
  bad = undefined;
  clock.at += 60_000;
  seen.highest = 4n;
  assert.equal((await queue.flush()).ok, true);
  assert.deepEqual([seen.billed, queue.size(), seen.lost], [[1, 3, 4], 0, [[2, "nonce_not_increasing"]]], "reported, not billed out of order");
});

test("when the contract takes nothing at all, everything stays queued and the gateway stops taking calls, as with any failure", async () => {
  let closed = true;
  const { queue, seen, clock, serve } = pickyQueue(() => closed);
  for (let n = 1; n <= 3; n += 1) {
    await serve(2 * n - 1);
    await serve(2 * n);
    assert.equal((await queue.flush()).ok, false);
    assert.equal(queue.failing(), n === 3);
    clock.at += 10_000;
  }
  assert.deepEqual([queue.size(), seen.lost], [6, []]);
  closed = false;
  clock.at += 60_000;
  assert.equal((await queue.flush()).ok, true);
  assert.deepEqual(seen.billed, [1, 2, 3, 4, 5, 6], "in the order of their nonces");
});

test("a search for the bad item stops at the first failure of another kind, so nothing is sent past an unknown outcome", async () => {
  let calls = 0;
  const looked = [];
  const { queue, seen, serve } = pickyQueue(() => false, {
    record: async (items) => {
      calls += 1;
      if (calls === 1) return wholeRefused;
      seen.sent.push(items.map((item) => Number(item.nonce)));
      return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "not seen", retryable: true, details: { txHash: "AB" } } };
    },
    lookup: async (hash, items) => (looked.push([hash, items.map((item) => Number(item.nonce))]), { ok: true, value: { txHash: hash, recorded: items.map((_, index) => ({ index, seq: 1n })), rejected: [] } }),
  });
  for (let n = 1; n <= 4; n += 1) await serve(n);
  assert.equal((await queue.flush()).ok, false);
  assert.deepEqual(seen.sent, [[1, 2]], "the second half waits");
  assert.equal((await queue.flush()).ok, true);
  assert.deepEqual([looked, queue.size()], [[["AB", [1, 2]]], 2]);
});

// ---------------------------------------------------------------- sender

test("the operator sender runs one send at a time, in order", async () => {
  let sequence = 7;
  let running = 0;
  const order = [];
  const sender = createOperatorSender({ sequence: { sequence: async () => ({ ok: true, value: sequence }) }, sleep: async () => {} });
  const send = (label) => async () => {
    running += 1;
    assert.equal(running, 1, "never two at once");
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(label);
    sequence += 1;
    running -= 1;
    return { ok: true, value: label };
  };
  await Promise.all([sender.run(send("a")), sender.run(send("b")), sender.run(send("c"))]);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(sender.expected(), 10);
});

test("the sender waits out a lagging node, and reports a key used elsewhere", async () => {
  const reads = [5, 4, 4, 6, 9];
  const jumps = [];
  const sender = createOperatorSender({
    sequence: { sequence: async () => ({ ok: true, value: reads.shift() ?? 10 }) },
    sleep: async () => {},
    onSequenceJump: (expected, found) => jumps.push([expected, found]),
  });
  await sender.run(async () => ({ ok: true, value: 1 }));
  assert.equal(sender.expected(), 6);
  await sender.run(async () => ({ ok: true, value: 2 }));
  assert.equal(reads.length, 1, "read until the node caught up");
  await sender.run(async () => ({ ok: true, value: 3 }));
  assert.deepEqual(jumps, [[7, 9]]);
  const failed = await sender.run(async () => {
    throw new Error("boom");
  });
  assert.equal(failed.ok, false);
  assert.equal(sender.expected(), undefined, "read again after a failure");
});

// ---------------------------------------------------------------- ledger

const offer = (ref) => ({ ref, serviceId: "tab.demo.a", tool: "quote.generate", denom: "umec", amount: "10", payTo: "me1book", network: "cosmos:mechain_400-1", at: 1 });

test("the ledger keeps offers, payments and service across a restart, and tolerates a torn last line", async () => {
  const dir = tempDir();
  const ledger = await openPrepayLedger(dir);
  assert.notEqual(readFileSync(join(dir, LEDGER_FILE), "utf8"), "", "it holds a line, written and closed, before the first offer depends on it");
  await ledger.issue(offer("x402:a"));
  await ledger.issue(offer("x402:b"));
  assert.equal(await ledger.claim("x402:a", "TX1"), true);
  assert.equal(await ledger.claim("x402:a", "TX1"), false, "in flight");
  await ledger.served("x402:a");
  assert.equal(await ledger.claim("x402:b", "TX2"), true);
  ledger.release("x402:b");
  await ledger.close();
  appendFileSync(join(dir, LEDGER_FILE), "{\"t\":\"served\",\"ref\":\"x40");

  const reopened = await openPrepayLedger(dir);
  assert.equal(reopened.state("x402:a"), "served");
  assert.equal(reopened.state("x402:b"), "paid");
  assert.equal(reopened.offer("x402:b").amount, "10");
  assert.equal(await reopened.claim("x402:a", "TX1"), false, "served is spent forever");
  assert.equal(await reopened.claim("x402:b", "TX3"), false, "another transaction cannot take a paid ref");
  assert.equal(await reopened.claim("x402:b", "TX2"), true, "the same proof may repeat until served");
  await reopened.served("x402:b");
  await reopened.close();
  const third = await openPrepayLedger(dir);
  assert.equal(third.state("x402:b"), "served", "the line after the torn one is read on its own");
  await third.close();
  assert.ok(readFileSync(join(dir, LEDGER_FILE), "utf8").includes("\"t\":\"paid\""));
});

// ---------------------------------------------------------------- claim window, nonces, deny list

test("the claim window is the book's, narrowed by the flush interval", () => {
  const window = claimWindow(10_000);
  assert.deepEqual(window, { maxAgeSecs: 275, maxFutureSecs: 60 });
  assert.equal(checkFreshness(1_000n, 1_275, window).ok, true);
  assert.equal(checkFreshness(1_000n, 1_276, window).error.code, "CLAIM_STALE");
  // The service's own time and a held batch come off it too, so a claim at the edge can still be recorded.
  assert.equal(claimWindow(10_000, 20_000).maxAgeSecs, 255);
  assert.equal(claimWindow(10_000, 20_000, 60_000).maxAgeSecs, 195);
  assert.equal(checkFreshness(1_060n, 1_000, window).ok, true);
  assert.equal(checkFreshness(1_061n, 1_000, window).error.code, "CLAIM_FROM_FUTURE");
});

test("the chain clock follows the block time, not the local clock", async () => {
  let local = 1_000_000;
  const clock = createChainClock({ status: async () => ({ syncInfo: { latestBlockTime: new Date(900_000) } }) }, () => local);
  assert.equal(clock.nowSeconds(), 1_000);
  assert.equal((await clock.refresh()).ok, true);
  assert.equal(clock.nowSeconds(), 900);
  local += 5_000;
  assert.equal(clock.nowSeconds(), 905);
  const broken = createChainClock({ status: async () => { throw new Error("down"); } });
  assert.equal((await broken.refresh()).error.code, "BLOCK_TIME_UNREADABLE");
});

test("the nonce guard seeds from the book once and only accepts rising nonces", async () => {
  let reads = 0;
  const guard = createNonceGuard(async () => (reads += 1, { ok: true, value: 5n }));
  await guard.seed("a", "s");
  await guard.seed("a", "s");
  assert.equal(reads, 1);
  assert.equal(guard.accept("a", "s", 5n).error.code, "NONCE_NOT_INCREASING");
  assert.equal(guard.accept("a", "s", 6n).ok, true);
  assert.equal(guard.accept("a", "s", 6n).ok, false);
});

test("the deny list remembers agent and person refusals for a while", () => {
  let now = 0;
  const deny = createDenyList(1_000, () => now);
  assert.equal(deny.noteRejection(2, "agent_revoked", "a", "d"), "agent");
  assert.equal(deny.noteRejection(15, "signature_invalid", "s", "d"), "agent", "a claim the book found badly signed denies the agent");
  assert.equal(deny.noteRejection(6, "owner_inactive", "b", "e"), "person");
  assert.equal(deny.noteRejection(20, "limit_exceeded", "c", "f"), undefined);
  assert.equal(deny.check("a", undefined), "agent_revoked");
  assert.equal(deny.check("z", "e"), "owner_inactive");
  now = 1_000;
  assert.equal(deny.check("a", "e"), undefined);
});

// ---------------------------------------------------------------- config

test("the shipped services file is valid and names Tab's four paid services on their ports", () => {
  const file = readServicesFile(DEFAULT_SERVICES_FILE);
  assert.equal(file.ok, true, file.ok ? "" : file.error.message);
  assert.deepEqual(file.value.services.map((s) => [s.serviceId, s.port]), [
    ["tab.explain", 44011],
    ["tab.watch", 44012],
    ["tab.demo.c", 44013],
    ["tab.grants", 44015],
  ]);
  assert.equal(DEFAULT_SERVICES_FILE, fileURLToPath(new URL("../../services/services.json", import.meta.url)));
});

test("a services file is refused by name when it is wrong", () => {
  const good = { denom: "umec", settlementWindowSecs: 300, disputeWindowSecs: 240, services: [{ serviceId: "tab.x", name: "X", port: 1, tools: [{ tool: "t", unitPrice: "5" }] }] };
  assert.equal(parseServicesFile(JSON.stringify(good), "f").ok, true);
  for (const broken of [
    "not json",
    { ...good, denom: "" },
    { ...good, disputeWindowSecs: 400 },
    { ...good, services: [] },
    { ...good, services: [{ ...good.services[0], serviceId: "X" }] },
    { ...good, services: [good.services[0], { ...good.services[0], serviceId: "tab.y" }] },
    { ...good, services: [{ ...good.services[0], tools: [{ tool: "t", unitPrice: 5 }] }] },
  ]) {
    const parsed = parseServicesFile(typeof broken === "string" ? broken : JSON.stringify(broken), "f");
    assert.equal(parsed.ok, false, JSON.stringify(broken));
    assert.equal(parsed.error.code, "SERVICES_FILE_INVALID");
  }
});

test("the environment is checked variable by variable", () => {
  const dir = tempDir();
  const path = join(dir, "services.json");
  writeFileSync(path, readFileSync(DEFAULT_SERVICES_FILE, "utf8"));
  const loaded = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, GATEWAY_UPSTREAM_HOST: "services.internal" });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.value.port, 44010);
  assert.equal(loaded.value.flushMaxItems, 20);
  assert.equal(loaded.value.services[2].upstream, "http://services.internal:44013");
  assert.equal(loaded.value.publicUrl, "http://127.0.0.1:44010");
  assert.equal(loaded.value.trustProxy, false);
  assert.equal(loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, GATEWAY_TRUST_PROXY: "1" }).value.trustProxy, true);
  for (const [name, bad] of [
    ["ME_CHAIN_ID", "cosmoshub-4"],
    ["TAB_BOOK_ADDRESS", "not-an-address"],
    ["GATEWAY_FLUSH_MAX_ITEMS", "51"],
    ["GATEWAY_PORT", "port"],
    ["GATEWAY_PUBLIC_URL", "ftp://x"],
    ["GATEWAY_TRUST_PROXY", "yes"],
  ]) {
    const result = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, [name]: bad });
    assert.equal(result.ok, false, name);
    assert.equal(result.error.details.variable, name);
  }
  assert.equal(loadGatewayConfig({ GATEWAY_SERVICES_FILE: join(dir, "missing.json") }).error.code, "SERVICES_FILE_UNREADABLE");
});

test("the mainnet services file names only the services the mainnet launch registers, at services.json's ports and umec prices", () => {
  const mainnet = readServicesFile(fileURLToPath(new URL("../../services/services.mainnet.json", import.meta.url)));
  assert.equal(mainnet.ok, true, mainnet.ok ? "" : mainnet.error.message);
  const shipped = readServicesFile(DEFAULT_SERVICES_FILE).value;
  assert.equal(mainnet.value.denom, "umec");
  assert.deepEqual(mainnet.value.services.map((s) => s.serviceId), ["tab.explain", "tab.watch", "tab.grants"]);
  for (const service of mainnet.value.services) {
    const same = shipped.services.find((s) => s.serviceId === service.serviceId);
    assert.equal(service.port, same.port, service.serviceId);
    assert.deepEqual(service.tools.map((t) => [t.tool, t.unitPrice]), same.tools.map((t) => [t.tool, t.unitPrice]), service.serviceId);
  }
  // 48-hour windows, as deploy/lib/params.mjs registers them on mainnet.
  assert.deepEqual([mainnet.value.settlementWindowSecs, mainnet.value.disputeWindowSecs], [172_800, 172_800]);
});

test("on mainnet the gateway needs a daily fee budget for its operator key; elsewhere it is optional", () => {
  const path = join(tempDir(), "services.json");
  writeFileSync(path, readFileSync(DEFAULT_SERVICES_FILE, "utf8"));
  assert.equal(loadGatewayConfig({ GATEWAY_SERVICES_FILE: path }).value.feeBudgetPerDay, undefined);
  const missing = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, ME_CHAIN_ID: "me-chain" });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.details.variable, "GATEWAY_FEE_BUDGET_UMEC_PER_DAY");
  assert.equal(loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, ME_CHAIN_ID: "me-chain", GATEWAY_FEE_BUDGET_UMEC_PER_DAY: "1000000" }).value.feeBudgetPerDay, 1_000_000n);
  for (const bad of ["0", "-1", "1e6", "lots", "010"]) {
    const result = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, GATEWAY_FEE_BUDGET_UMEC_PER_DAY: bad });
    assert.equal(result.ok, false, bad);
    assert.equal(result.error.details.variable, "GATEWAY_FEE_BUDGET_UMEC_PER_DAY");
  }
});

test("one gateway meters one denom: a uusdt services file loads on mainnet and is refused on testnet, where Tab settles only umec", () => {
  const file = JSON.parse(readFileSync(fileURLToPath(new URL("../../services/services.mainnet.json", import.meta.url)), "utf8"));
  const path = join(tempDir(), "services.uusdt.json");
  writeFileSync(path, JSON.stringify({ ...file, denom: "uusdt" }));
  const mainnet = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path, ME_CHAIN_ID: "me-chain", GATEWAY_FEE_BUDGET_UMEC_PER_DAY: "1000000" });
  assert.equal(mainnet.ok, true, mainnet.ok ? "" : mainnet.error.message);
  assert.equal(mainnet.value.denom, "uusdt");
  const testnet = loadGatewayConfig({ GATEWAY_SERVICES_FILE: path });
  assert.equal(testnet.ok, false);
  assert.equal(testnet.error.details.variable, "GATEWAY_SERVICES_FILE");
});

// ---------------------------------------------------------------- journal

const journalFiles = (dir) => readdirSync(dir).filter((name) => name.startsWith("unbilled-")).sort();

test("the journal keeps every field exactly and removes each file once its last call is billed", async () => {
  const dir = tempDir();
  const first = await openDeliveryJournal(dir, { id: "a" });
  const item = terms(9_007_199_254_740_991, { signature: new Uint8Array(64).fill(7), delegatePubkey: new Uint8Array(33).fill(3), requestHash: new Uint8Array(32).fill(9), amount: 12_345_678_901_234_567_890n });
  await first.keep(item);
  await first.keep(terms(3));
  await Promise.all([first.keep(terms(4)), first.keep(terms(5)), first.keep(terms(6))]);
  assert.deepEqual(journalFiles(dir), ["unbilled-a-1.json", "unbilled-a-2.json", "unbilled-a-3.json", "unbilled-a-4.json"], "the last two arrived during the write of the third");

  // Another process takes them over where they are, and nothing is written again.
  const second = await openDeliveryJournal(dir, { id: "b" });
  assert.deepEqual(second.found, [terms(3), terms(4), terms(5), terms(6), item]);
  second.forget([item, terms(5)]);
  await second.settled();
  assert.deepEqual(journalFiles(dir), ["unbilled-a-2.json", "unbilled-a-3.json", "unbilled-a-4.json"], "6 is still unbilled, so the file it shares with 5 stays");
  second.forget([terms(3), terms(4), terms(6)]);
  await second.settled();
  assert.deepEqual(journalFiles(dir), []);
});

test("a call counts as kept only once its file is written, synced and closed, and its name is in the directory", async () => {
  const dir = tempDir();
  const steps = [];
  const spy = (name, handle) => ({
    writeFile: async (...args) => (await handle.writeFile(...args), steps.push(`write ${name}`)),
    sync: async () => (await handle.sync(), steps.push(`sync ${name}`)),
    close: async () => (await handle.close(), steps.push(`close ${name}`)),
  });
  const files = { ...nodeFiles, open: async (path, flags, mode) => spy(path === dir ? "directory" : `file (${flags})`, await nodeFiles.open(path, flags, mode)) };
  const journal = await openDeliveryJournal(dir, { id: "a", files });
  await journal.keep(terms(1)).then(() => steps.push("kept"));
  assert.deepEqual(steps, ["write file (wx)", "sync file (wx)", "close file (wx)", "sync directory", "close directory", "kept"]);
});

test("an error from any step, the close included, means the call is not kept and its file goes; a directory that cannot be synced is fine", async () => {
  for (const step of ["open", "writeFile", "sync", "close", "directory", "directory unsupported"]) {
    const dir = tempDir();
    let failing = true;
    let at = 0;
    const problems = [];
    const files = {
      ...nodeFiles,
      open: async (path, ...rest) => {
        const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
        if (path === dir) {
          if (!failing || !step.startsWith("directory")) return nodeFiles.open(path, ...rest);
          return { sync: () => fail(step === "directory" ? "EIO" : "EINVAL"), close: async () => undefined };
        }
        if (failing && step === "open") return fail("ENOSPC");
        const handle = await nodeFiles.open(path, ...rest);
        const run = (name) => async (...args) => {
          await handle[name](...args);
          if (failing && step === name) await fail("EIO");
        };
        return { writeFile: run("writeFile"), sync: run("sync"), close: run("close") };
      },
    };
    const journal = await openDeliveryJournal(dir, { id: "a", files, now: () => at, onError: (stage) => problems.push(stage) });
    assert.equal(journal.working(), true);
    if (step === "directory unsupported") {
      await journal.keep(terms(1));
      assert.deepEqual([journal.working(), problems], [true, []]);
      continue;
    }
    await assert.rejects(journal.keep(terms(1)), undefined, step);
    await journal.settled();
    assert.deepEqual([journal.working(), journalFiles(dir), problems], [false, [], ["write"]], step);
    at += JOURNAL_RETRY_MS;
    assert.equal(journal.working(), true, "tried again after a while");
    failing = false;
    await journal.keep(terms(2));
    assert.deepEqual((await openDeliveryJournal(dir, { id: "b" })).found, [terms(2)], step);
  }
});

test("a write that hangs stops the gateway taking more calls until it ends", async () => {
  const dir = tempDir();
  let at = 0;
  let go;
  const files = { ...nodeFiles, open: async (path, ...rest) => (path === dir ? undefined : await new Promise((resolve) => (go = resolve)), nodeFiles.open(path, ...rest)) };
  const journal = await openDeliveryJournal(dir, { files, now: () => at });
  const kept = journal.keep(terms(1));
  assert.equal(journal.working(), true);
  at += SLOW_WRITE_MS;
  assert.equal(journal.working(), false);
  go();
  await kept;
  assert.equal(journal.working(), true);
});

test("a file that cannot be removed is reported and tried again with the next one", async () => {
  const dir = tempDir();
  const problems = [];
  let stuck = true;
  const files = { ...nodeFiles, rm: async (...args) => (stuck ? Promise.reject(new Error("busy")) : nodeFiles.rm(...args)) };
  const journal = await openDeliveryJournal(dir, { id: "a", files, onError: (stage) => problems.push(stage) });
  await journal.keep(terms(1));
  await journal.keep(terms(2));
  journal.forget([terms(1)]);
  await journal.settled();
  assert.deepEqual([problems, journalFiles(dir)], [["remove"], ["unbilled-a-1.json", "unbilled-a-2.json"]]);
  stuck = false;
  journal.forget([terms(2)]);
  await journal.settled();
  assert.deepEqual(journalFiles(dir), []);
});

test("the file of an earlier version, its whole queue in one, is taken over; a call in two files is found once and both files go with it", async () => {
  const dir = tempDir();
  const line = (nonce) => ({ agent: "me1agent", did: "1", service_id: "tab.demo.a", denom: "umec", tool: "quote.generate", units: 1, unit_price: "10", amount: "10", issued_at: "1000", nonce: String(nonce), signature: Buffer.alloc(64).toString("base64") });
  writeFileSync(join(dir, "unbilled-1797120000000-7.json"), JSON.stringify({ items: [line(1), line(2)] }));
  writeFileSync(join(dir, "unbilled-1797120000001-7.json"), JSON.stringify({ items: [line(2)] }));
  writeFileSync(join(dir, "unbilled-1797120000002-7.json"), JSON.stringify({ items: [] }));
  const journal = await openDeliveryJournal(dir, { id: "b" });
  assert.deepEqual(journal.found, [terms(1), terms(2)]);
  journal.forget([terms(2)]);
  await journal.settled();
  assert.deepEqual(journalFiles(dir), ["unbilled-1797120000000-7.json"]);
  journal.forget([terms(1)]);
  await journal.settled();
  assert.deepEqual(journalFiles(dir), []);
});

test("whatever a killed write left is out of the way after one start, and the other files are still read", async () => {
  const dir = tempDir();
  await (await openDeliveryJournal(dir, { id: "good" })).keep(terms(4));
  // All three were seen on disk after a SIGKILL inside a write: no byte of it stored, or all of them zero, or part of it with something else behind.
  writeFileSync(join(dir, "unbilled-empty.json"), "");
  writeFileSync(join(dir, "unbilled-zeros.json"), Buffer.alloc(2771));
  const torn = Buffer.concat([Buffer.from('{"items":[{"agent":"me1'), Buffer.from([0, 0, 0xff, 0xfe])]);
  writeFileSync(join(dir, "unbilled-torn.json"), torn);
  // JSON, so it was written to its end: by a version this one cannot read, for one.
  writeFileSync(join(dir, "unbilled-odd.json"), JSON.stringify({ items: [{ agent: "me1agent", units: 1.5 }] }));
  const problems = [];
  const journal = await openDeliveryJournal(dir, { id: "next", onError: (stage, error) => problems.push(`${stage}: ${error.message}`) });
  assert.deepEqual(journal.found, [terms(4)]);
  assert.deepEqual(problems, ["read: no call in unbilled-odd.json can be read: issued_at is missing", "read: unbilled-torn.json is not JSON; set aside in set-aside-unbilled-torn.json"]);
  journal.forget(journal.found);
  await journal.settled();
  assert.deepEqual(readdirSync(dir).sort(), ["set-aside-unbilled-torn.json", "unbilled-odd.json"]);
  assert.deepEqual(readFileSync(join(dir, "set-aside-unbilled-torn.json")), torn, "byte for byte");
});

test("a file another gateway is still writing is neither lost nor taken for a torn one", async () => {
  const dir = tempDir();
  const path = join(dir, "unbilled-1.json");
  const problems = [];
  for (const soFar of ["", '{"items":[{"agent":"me1']) {
    writeFileSync(path, soFar);
    const opening = openDeliveryJournal(dir, { onError: (stage, error) => problems.push([stage, error.message]) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(path, JSON.stringify({ items: [line(1)] }));
    const journal = await opening;
    await journal.settled();
    assert.deepEqual([journal.found, problems, readdirSync(dir)], [[terms(1)], [], ["unbilled-1.json"]]);
  }
});

/** One call as a journal file holds it. */
const line = (nonce, overrides = {}) => ({ agent: "me1agent", did: "1", service_id: "tab.demo.a", denom: "umec", tool: "quote.generate", units: 1, unit_price: "10", amount: "10", issued_at: "1000", nonce: String(nonce), signature: Buffer.alloc(64).toString("base64"), ...overrides });

test("a call that cannot be read costs the ones beside it nothing, and is set aside where a person can find it", async () => {
  const dir = tempDir();
  const items = [line(1), line(2), line(3, { units: 0 }), line(4), "not a call"];
  writeFileSync(join(dir, "unbilled-1.json"), JSON.stringify({ items }));
  const problems = [];
  const open = (id, options = {}) => openDeliveryJournal(dir, { id, onError: (stage, error) => problems.push([stage, error.message]), ...options });
  const journal = await open("a");
  assert.deepEqual(journal.found, [terms(1), terms(2), terms(4)]);
  assert.equal(problems.length, 1);
  assert.equal(problems[0][0], "read");
  for (const part of ["2 of the 5 calls", "unbilled-1.json", "set-aside-unbilled-1.json", "units is not a whole number"]) assert.ok(problems[0][1].includes(part), problems[0][1]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "set-aside-unbilled-1.json"), "utf8")), { items: [items[2], items[4]] }, "exactly as they were");

  // Read again before the good ones are billed: the same. Once they are, only what was set aside is left, and nothing reads it again.
  assert.deepEqual((await open("b")).found.length, 3);
  journal.forget(journal.found);
  await journal.settled();
  assert.deepEqual(readdirSync(dir), ["set-aside-unbilled-1.json"]);
  problems.length = 0;
  assert.deepEqual([(await open("c")).found, problems], [[], []]);
});

test("a file stays when what is bad in it could not be set aside, though its good calls are billed", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "unbilled-1.json"), JSON.stringify({ items: [line(1), line(2, { units: 0 })] }));
  writeFileSync(join(dir, "unbilled-2.json"), "torn");
  const problems = [];
  const files = { ...nodeFiles, open: (path, ...rest) => (path.includes("set-aside") ? Promise.reject(new Error("full")) : nodeFiles.open(path, ...rest)) };
  const journal = await openDeliveryJournal(dir, { id: "a", files, onError: (stage, error) => problems.push(`${stage}: ${error.message}`) });
  assert.deepEqual(journal.found, [terms(1)]);
  assert.deepEqual(problems.sort(), ["read: 1 of the 2 calls in unbilled-1.json cannot be read (units is not a whole number)", "read: unbilled-2.json is not JSON", "write: full", "write: full"].sort(), "never that they are set aside");
  journal.forget(journal.found);
  await journal.settled();
  assert.deepEqual(readdirSync(dir), ["unbilled-1.json", "unbilled-2.json"]);
  assert.equal(journal.working(), true, "calls of now can still be written");
});

test("the journal takes back only what the server could have written", async () => {
  const seconds = Math.floor(Date.now() / 1000);
  for (const [what, wrong] of [
    ["a nonce the book's message cannot carry", { nonce: "9007199254740992" }],
    ["a nonce of any size", { nonce: "99999999999999999999" }],
    ["a time the book's message cannot carry", { issued_at: "9007199254740992" }],
    ["a time the claim would never expire at", { issued_at: String(seconds + 2 * 60 * 60) }],
    ["a short signature", { signature: "AA==" }],
    ["a short delegate key", { delegate_pubkey: Buffer.alloc(32).toString("base64") }],
    ["a call for nothing", { units: 0 }],
  ]) {
    const dir = tempDir();
    writeFileSync(join(dir, "unbilled-1.json"), JSON.stringify({ items: [line(1), line(2, wrong)] }));
    const journal = await openDeliveryJournal(dir, { onError: () => undefined });
    assert.deepEqual(journal.found, [terms(1)], what);
  }
  const dir = tempDir();
  writeFileSync(join(dir, "unbilled-1.json"), JSON.stringify({ items: [line("9007199254740991", { issued_at: String(seconds + 60) })] }));
  assert.equal((await openDeliveryJournal(dir)).found.length, 1, "the largest it does carry, dated as far ahead as the server takes");
});

test("an offer nobody paid is forgotten after a day; a paid one is kept until it is served", async () => {
  const dir = tempDir();
  let at = 1_000_000;
  const ledger = await openPrepayLedger(dir, () => at);
  const offer = (ref) => ({ ref, serviceId: "tab.demo.a", tool: "t", denom: "umec", amount: "1", payTo: "me1book", network: "n", at });
  await ledger.issue(offer("unpaid"));
  await ledger.issue(offer("paid"));
  assert.equal(await ledger.claim("paid", "AB"), true);
  ledger.release("paid");
  at += 25 * 60 * 60_000;
  await ledger.issue(offer("fresh"));
  assert.deepEqual(["unpaid", "paid", "fresh"].map((ref) => ledger.state(ref)), ["unknown", "paid", "offered"]);
  await ledger.close();
});

test("the minute limiter counts each key alone, opens again after a minute, and never grows without bound", () => {
  let at = 0;
  const limiter = createMinuteLimiter(2, () => at);
  assert.deepEqual([limiter.take("a"), limiter.take("a"), limiter.take("a"), limiter.take("b")], [0, 0, 60, 0]);
  at = 59_000;
  assert.equal(limiter.take("a"), 1);
  at = 60_000;
  assert.equal(limiter.take("a"), 0);
  for (let i = 0; i < 20_000; i += 1) limiter.take(`k${i}`);
  assert.equal(limiter.take("k19999"), 0);
});

test("with the fee budget running down, a small batch waits up to a minute to share its fee; a full one never waits", async () => {
  const limit = "1000000";
  assert.deepEqual([null, "0", "249999", "250000", "499999", "500000", "999999"].map((spent) => holdFor({ limit, spent })), [0, 0, 0, 30_000, 30_000, 60_000, 60_000]);
  assert.equal(holdFor(undefined), 0);

  let at = 0;
  let hold = 60;
  const sent = [];
  const queue = createDeliveryQueue({
    maxItems: 3,
    flushIntervalMs: 5,
    holdMs: () => hold,
    now: () => at,
    chainNowSeconds: () => 1_000,
    record: async (items) => (sent.push(items.length), { ok: true, value: { txHash: "A", recorded: items.map((_, index) => ({ index, seq: 1n })), rejected: [] } }),
  });
  const ticks = () => new Promise((resolve) => setTimeout(resolve, 30));
  queue.start();
  queue.commit(queue.reserve(terms(1)));
  await ticks();
  assert.deepEqual(sent, [], "one call is held");
  at = 60;
  await ticks();
  assert.deepEqual(sent, [1], "until it has waited as long as it may");
  for (const n of [2, 3, 4]) queue.commit(queue.reserve(terms(n)));
  await ticks();
  assert.deepEqual(sent, [1, 3], "a full batch goes at once");
  hold = 0;
  queue.commit(queue.reserve(terms(5)));
  await ticks();
  assert.deepEqual(sent, [1, 3, 1]);
  queue.stop();
});
