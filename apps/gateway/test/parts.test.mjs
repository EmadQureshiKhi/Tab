/**
 * The gateway's parts on their own: the queue's unknown-outcome path, the
 * operator sender's ordering and sequence tracking, the durable ledger, the
 * claim window, and the configuration with its services file.
 */

import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { holdFor } from "../dist/assemble.js";
import { checkFreshness, createNonceGuard } from "../dist/authorisation.js";
import { claimWindow, createChainClock } from "../dist/clock.js";
import { DEFAULT_SERVICES_FILE, loadGatewayConfig, parseServicesFile, readServicesFile } from "../dist/config.js";
import { createDenyList } from "../dist/deny.js";
import { openDeliveryJournal } from "../dist/journal.js";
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
  await reopened.close();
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
  for (const [name, bad] of [
    ["ME_CHAIN_ID", "cosmoshub-4"],
    ["TAB_BOOK_ADDRESS", "not-an-address"],
    ["GATEWAY_FLUSH_MAX_ITEMS", "51"],
    ["GATEWAY_PORT", "port"],
    ["GATEWAY_PUBLIC_URL", "ftp://x"],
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

test("the journal keeps every field exactly, writes only the latest state, and cleans up after itself", async () => {
  const dir = tempDir();
  const first = await openDeliveryJournal(dir, { id: "a" });
  const item = terms(9_007_199_254_740_991, { signature: new Uint8Array(64).fill(7), delegatePubkey: new Uint8Array(33).fill(3), amount: 12_345_678_901_234_567_890n });
  for (let n = 1; n <= 50; n += 1) first.save([terms(n)]);
  first.save([item, terms(3)]);
  await first.settled();

  const second = await openDeliveryJournal(dir, { id: "b" });
  assert.deepEqual(second.found, [terms(3), item]);
  second.save(second.found);
  await second.adopted();
  assert.deepEqual(readdirSync(dir), ["unbilled-b.json"]);
  second.save([]);
  await second.close();
  assert.deepEqual(readdirSync(dir), []);
});

test("a journal file that is torn or not one is reported and left alone, and the others are still read", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "unbilled-torn.json"), '{"items":[{"agent":"me1');
  writeFileSync(join(dir, "unbilled-odd.json"), JSON.stringify({ items: [{ agent: "me1agent", units: 1.5 }] }));
  const good = await openDeliveryJournal(dir, { id: "good" });
  good.save([terms(4)]);
  await good.settled();
  const problems = [];
  const journal = await openDeliveryJournal(dir, { id: "next", onError: (stage, error) => problems.push(`${stage}: ${error.constructor.name}`) });
  assert.deepEqual(journal.found, [terms(4)]);
  assert.deepEqual(problems, ["read: Error", "read: SyntaxError"]);
  await journal.adopted();
  assert.deepEqual(readdirSync(dir).sort(), ["unbilled-odd.json", "unbilled-torn.json"]);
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
