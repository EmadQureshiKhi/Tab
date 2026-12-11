import assert from "node:assert/strict";
import test from "node:test";

import { ok, type TabError } from "@tabai/shared";

import { newClaimMemory } from "../src/claims.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { HttpKeeperFeed, type FetchLike } from "../src/feed.js";
import { HaltTracker } from "../src/halts.js";
import { isNotFoundAnswer } from "../src/chain.js";
import { Sender } from "../src/sender.js";
import { createKeeperApp, Keeper, sameSecret } from "../src/service.js";
import { BOOK, FakeChain, FakeFeed, FakePort, ROUNDS } from "./fakes.js";

test("halts: a gap over the threshold is found by bisection from block times, and old halts age out", async () => {
  const times = new Map<number, number>();
  for (let h = 1; h <= 10_000; h += 1) times.set(h, 1_000_000 + h * 5 + (h > 9_000 ? 700 : 0));
  let reads = 0;
  const read = async (height: number) => {
    reads += 1;
    return ok(times.get(height) ?? 0);
  };
  const tracker = new HaltTracker({ gapSeconds: 600, lookbackSeconds: 20_000 });
  const head = { height: 10_000, time: times.get(10_000) as number };
  const found = await tracker.observe(head, read);
  assert.ok(found.ok);
  assert.deepEqual(found.value.map((halt) => [halt.before.height, halt.after.height, halt.gapSeconds]), [[9_000, 9_001, 705]]);
  assert.ok(reads < 400, `${reads} reads`);
  assert.equal(tracker.scannedTo, 10_000);

  // The skip: a 300 s window after the halt ended.
  const end = times.get(9_001) as number;
  assert.deepEqual(tracker.skipsMark(end + 299, 300).skip, true);
  assert.equal(tracker.skipsMark(end + 299, 300).until, end + 300);
  assert.equal(tracker.skipsMark(end + 300, 300).skip, false);

  // Only the new blocks are scanned next time; a halt past the lookback is forgotten.
  reads = 0;
  const later = { height: 10_010, time: end + 30_000 };
  for (let h = 10_001; h <= 10_010; h += 1) times.set(h, h === 10_010 ? later.time : (times.get(10_000) as number) + (h - 10_000) * 5);
  const again = await tracker.observe(later, read);
  assert.ok(again.ok);
  assert.deepEqual(again.value.map((halt) => halt.after.height), [10_010]);
  assert.ok(reads <= 10);
});

test("halts: a failed header read reports and leaves the scan where it was", async () => {
  const tracker = new HaltTracker({ gapSeconds: 600, lookbackSeconds: 1_000 });
  const failed = await tracker.observe({ height: 500, time: 10_000 }, async () => ({
    ok: false,
    error: { category: "UPSTREAM", code: "READ_FAILED", message: "rpc down", retryable: true },
  }));
  assert.equal(failed.ok, false);
  assert.equal(tracker.scannedTo, null);
});

test("sender: sends are serial, a pending broadcast is cleared when superseded or after the hold, and never resent", async () => {
  const port = new FakePort();
  let now = 0;
  const sender = new Sender(port, { holdSeconds: 60, now: () => now });
  const [first, second] = await Promise.all([sender.send(BOOK, { a: 1 }, "a"), sender.send(BOOK, { b: 1 }, "b")]);
  assert.equal(first.kind, "sent");
  assert.equal(second.kind, "sent");
  assert.deepEqual(port.sent.map((s) => s.sequence), [7, 8]);
  assert.equal(sender.lastSequence, 9);

  port.timeouts = 1;
  const timedOut = await sender.send(BOOK, { c: 1 }, "c");
  assert.equal(timedOut.kind, "pending");
  assert.equal((await sender.send(BOOK, { d: 1 }, "d")).kind, "held");
  assert.equal((await sender.resolvePending())?.outcome, "waiting");
  port.sequenceNumber += 1;
  assert.equal((await sender.resolvePending())?.outcome, "superseded");
  assert.equal(sender.pending, null);

  port.timeouts = 1;
  await sender.send(BOOK, { e: 1 }, "e");
  now = 61_000;
  assert.equal((await sender.resolvePending())?.outcome, "dropped");
  assert.equal(await sender.resolvePending(), null);
  assert.equal(port.sent.filter((s) => s.msg["c"] !== undefined).length, 1);

  const failing = new FakePort();
  failing.send = async () => ({ ok: false, error: { category: "CHAIN", code: "CONTRACT_ERROR", message: "refused", retryable: false } });
  assert.equal((await new Sender(failing, { holdSeconds: 60 }).send(BOOK, {}, "x")).kind, "refused");
});

test("feed: rows are read from the indexer and a malformed row or a failed read is an error, not a short list", async () => {
  const bodies: Record<string, unknown> = {
    "/keeper/overdue": { overdue: [{ did: "did:me:1", serviceId: "tab.demo.a", denom: "umec", seq: 3 }] },
    "/keeper/disputes": { disputes: [{ did: "did:me:1", serviceId: "tab.demo.a", denom: "umec", seq: "x" }] },
    "/keeper/rounds": { rounds: [{ roundId: 4 }] },
    "/keeper/limits": { nope: [] },
    "/keeper/vault-hooks": { hooks: [{ contract: BOOK, id: 4 }] },
    "/keeper/vault-services": { services: [{ serviceId: "tab.demo.a" }, { serviceId: "Not An Id" }] },
    "/keeper/vault-refunds": { refunds: [{ did: "did:me:1", serviceId: "tab.demo.a", denom: "umec", seq: 2 }] },
  };
  const urls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    urls.push(url);
    const path = new URL(url).pathname;
    return { status: 200, json: async () => bodies[path] };
  };
  const feed = new HttpKeeperFeed("http://127.0.0.1:44020/", fetchImpl);
  assert.deepEqual(await feed.overdue(123), { ok: true, value: [{ did: "did:me:1", serviceId: "tab.demo.a", denom: "umec", seq: 3 }] });
  assert.match(urls[0] ?? "", /^http:\/\/127\.0\.0\.1:44020\/keeper\/overdue\?before=123/);
  assert.equal((await feed.disputes(1)).ok, false);
  assert.deepEqual(await feed.rounds(), { ok: true, value: [4] });
  assert.equal((await feed.limits()).ok, false);
  assert.deepEqual(await feed.vaultHooks(), { ok: true, value: [{ contract: BOOK, id: 4 }] });
  assert.equal((await feed.vaultServices(ROUNDS)).ok, false, "a malformed service id fails the read");
  assert.ok(urls.some((url) => url.endsWith(`/keeper/vault-services?vault=${ROUNDS}`)));
  assert.deepEqual(await feed.vaultRefunds(ROUNDS), { ok: true, value: [{ did: "did:me:1", serviceId: "tab.demo.a", denom: "umec", seq: 2 }] });
  const down = new HttpKeeperFeed("http://x", async () => {
    throw new Error("ECONNREFUSED");
  });
  const failed = await down.rounds();
  assert.equal(failed.ok ? "" : failed.error.code, "INDEXER_READ_FAILED");
  const status = new HttpKeeperFeed("http://x", async () => ({ status: 502, json: async () => ({}) }));
  assert.equal((await status.rounds()).ok, false);

  // A round's tree: the document as served (checked by the tick, not here), none on 404, a failure otherwise.
  const document = { v: "tab-on-me/merkle-tree/v1", round_id: 4 };
  const trees = new HttpKeeperFeed("http://127.0.0.1:44020", async (url) =>
    new URL(url).pathname === "/rounds/4/tree"
      ? { status: 200, json: async () => document }
      : { status: 404, json: async () => ({ error: { code: "TREE_NOT_FOUND" } }) },
  );
  assert.deepEqual(await trees.tree(4), { ok: true, value: document });
  assert.deepEqual(await trees.tree(5), { ok: true, value: null });
  assert.equal((await status.tree(4)).ok, false);
  assert.equal((await down.tree(4)).ok, false);
});

test("config: the key source is checked, broadcasting follows the key, and bad values name their variable", () => {
  const env = { TAB_BOOK_ADDRESS: BOOK, INDEXER_API_URL: "http://127.0.0.1:44020/" };
  const keyless = loadConfig(env);
  assert.equal(keyless.port, 44_030);
  assert.equal(keyless.hasKey, false);
  assert.equal(keyless.broadcast, false);
  assert.equal(keyless.indexerUrl, "http://127.0.0.1:44020");
  assert.equal(keyless.haltGapSecs, 600);
  assert.deepEqual([keyless.refreshMinGainBps, keyless.refreshHeadroomMarginBps, keyless.refreshMinIntervalSecs], [100, 1_000, 300]);
  assert.equal(keyless.claimRetrySecs, 1_800);
  assert.equal(loadConfig({ ...env, KEEPER_CLAIM_RETRY_SECS: "600" }).claimRetrySecs, 600);
  const tuned = loadConfig({ ...env, KEEPER_REFRESH_MIN_GAIN_BPS: "250", KEEPER_REFRESH_HEADROOM_MARGIN_BPS: "0", KEEPER_REFRESH_MIN_INTERVAL_SECS: "900" });
  assert.deepEqual([tuned.refreshMinGainBps, tuned.refreshHeadroomMarginBps, tuned.refreshMinIntervalSecs], [250, 0, 900]);
  const keyed = loadConfig({ ...env, KEEPER_PRIVATE_KEY: "11".repeat(32), TAB_ROUNDS_ADDRESS: ROUNDS });
  assert.equal(keyed.broadcast, true);
  assert.equal(keyed.rounds, ROUNDS);
  assert.deepEqual([keyless.vault, keyless.bond, keyless.vaultRetryIntervalSecs], [undefined, undefined, 600]);
  const vaulted = loadConfig({ ...env, TAB_VAULT_ADDRESS: ROUNDS, TAB_BOND_ADDRESS: BOOK, KEEPER_VAULT_RETRY_INTERVAL_SECS: "60" });
  assert.deepEqual([vaulted.vault, vaulted.bond, vaulted.vaultRetryIntervalSecs], [ROUNDS, BOOK, 60]);
  assert.equal(loadConfig({ ...env, KEEPER_PRIVATE_KEY: "11".repeat(32), KEEPER_BROADCAST: "0" }).broadcast, false);
  // Delegated settlement is off unless asked for, and needs the key that holds the grants.
  assert.deepEqual([keyed.delegatedSettle, keyed.delegatedSettleMarginSecs], [false, 120]);
  const delegated = loadConfig({ ...env, KEEPER_PRIVATE_KEY: "11".repeat(32), KEEPER_DELEGATED_SETTLE: "1", KEEPER_DELEGATED_SETTLE_MARGIN_SECS: "30" });
  assert.deepEqual([delegated.delegatedSettle, delegated.delegatedSettleMarginSecs], [true, 30]);
  const bad: [Record<string, string>, string][] = [
    [{ ...env, KEEPER_DELEGATED_SETTLE: "1" }, "KEEPER_DELEGATED_SETTLE"],
    [{ ...env, KEEPER_DELEGATED_SETTLE: "yes" }, "KEEPER_DELEGATED_SETTLE"],
    [{ INDEXER_API_URL: "http://x" }, "TAB_BOOK_ADDRESS"],
    [{ TAB_BOOK_ADDRESS: BOOK }, "INDEXER_API_URL"],
    [{ ...env, KEEPER_MNEMONIC: "a b c", KEEPER_PRIVATE_KEY: "11".repeat(32) }, "KEEPER_MNEMONIC_FILE"],
    [{ ...env, KEEPER_BROADCAST: "1" }, "KEEPER_BROADCAST"],
    [{ ...env, KEEPER_HALT_GAP_SECS: "5" }, "KEEPER_HALT_GAP_SECS"],
    [{ ...env, KEEPER_REFRESH_MIN_GAIN_BPS: "10001" }, "KEEPER_REFRESH_MIN_GAIN_BPS"],
    [{ ...env, KEEPER_REFRESH_HEADROOM_MARGIN_BPS: "-1" }, "KEEPER_REFRESH_HEADROOM_MARGIN_BPS"],
    [{ ...env, KEEPER_REFRESH_MIN_INTERVAL_SECS: "1d" }, "KEEPER_REFRESH_MIN_INTERVAL_SECS"],
    [{ ...env, KEEPER_CLAIM_RETRY_SECS: "5" }, "KEEPER_CLAIM_RETRY_SECS"],
    [{ ...env, TAB_ROUNDS_ADDRESS: "nope" }, "TAB_ROUNDS_ADDRESS"],
    [{ ...env, TAB_VAULT_ADDRESS: "nope" }, "TAB_VAULT_ADDRESS"],
    [{ ...env, KEEPER_VAULT_RETRY_INTERVAL_SECS: "x" }, "KEEPER_VAULT_RETRY_INTERVAL_SECS"],
  ];
  for (const [values, variable] of bad) {
    assert.throws(() => loadConfig(values), (error: unknown) => error instanceof ConfigError && error.variable === variable, variable);
  }
  // A key value never appears in an error.
  try {
    loadConfig({ ...env, KEEPER_MNEMONIC: "secret words here", KEEPER_PRIVATE_KEY: "22".repeat(32) });
  } catch (error) {
    assert.ok(!String(error).includes("secret words") && !String(error).includes("2222"));
  }
});

test("health and POST /tick: paused status, guarded ticks, and no overlapping ticks", async () => {
  const chain = new FakeChain();
  const feed = new FakeFeed();
  const port = new FakePort();
  let wall = chain.time * 1000;
  const keeper = new Keeper(
    { chain, feed, sender: new Sender(port, { holdSeconds: 60 }), halts: new HaltTracker({ gapSeconds: 600, lookbackSeconds: 600 }), book: BOOK, rounds: ROUNDS, now: () => wall, claims: newClaimMemory() },
    { broadcast: true, stallSecs: 60, maxSends: 5, maxRefreshes: 0, tickMs: 60_000, sharedSecret: "s3cret", chainId: "mechain_400-1" },
  );
  const app = createKeeperApp(keeper, { sharedSecret: "s3cret" });
  assert.equal(((await (await app.request("/healthz")).json()) as Record<string, unknown>)["status"], "starting");
  assert.equal(((await (await app.request("/health")).json()) as Record<string, unknown>)["status"], "starting");
  assert.equal((await app.request("/report")).status, 503);
  assert.equal((await app.request("/tick", { method: "POST" })).status, 403);
  assert.equal((await app.request("/tick", { method: "POST", headers: { authorization: "Bearer wrong!" } })).status, 403);
  const [a, b] = await Promise.all([keeper.tick(), keeper.tick()]);
  assert.equal(a, b);
  assert.equal(keeper.ticks, 1);
  const ticked = await app.request("/tick", { method: "POST", headers: { "x-keeper-secret": "s3cret" } });
  assert.equal(ticked.status, 200);
  const health = (await (await app.request("/healthz")).json()) as Record<string, any>;
  assert.equal(health["status"], "ok");
  assert.equal(health["chain"], "ok");
  assert.equal(health["signer"].address, port.address);
  assert.ok(!JSON.stringify(health).toLowerCase().includes("mnemonic"));

  wall += 300_000;
  await keeper.tick();
  const paused = (await (await app.request("/healthz")).json()) as Record<string, any>;
  assert.equal(paused["chain"], "ME Network paused");
  assert.equal(paused["status"], "degraded");
  assert.equal(paused["head"].ageSeconds, 300);

  const unguarded = createKeeperApp(keeper, { sharedSecret: undefined });
  assert.equal((await unguarded.request("/tick", { method: "POST", headers: { "x-keeper-secret": "" } })).status, 503);
  assert.equal(sameSecret("abc", "abc"), true);
  assert.equal(sameSecret("abc", "abd"), false);
  assert.equal(sameSecret("abc", "abcd"), false);

  keeper.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await keeper.stop();
});

test("sender: a timeout that reports no hash is held like any unknown broadcast, never sent again blindly", async () => {
  let now = 0;
  const port = new FakePort();
  const plain = port.send.bind(port);
  let hashless = 1;
  port.send = async (contract, msg, on) => {
    if (hashless > 0) {
      hashless -= 1;
      port.sent.push({ contract, msg: msg as Record<string, never>, sequence: port.sequenceNumber });
      return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "the broadcast did not answer", retryable: false } };
    }
    return plain(contract, msg, on);
  };
  const sender = new Sender(port, { holdSeconds: 60, now: () => now });
  const first = await sender.send(BOOK, { a: 1 }, "a");
  assert.equal(first.kind, "pending");
  assert.equal(first.kind === "pending" && first.pending.hash, null);
  assert.equal((await sender.send(BOOK, { b: 1 }, "b")).kind, "held", "every later send waits");
  assert.equal((await sender.resolvePending())?.outcome, "waiting", "no hash to look up, the sequence unchanged");
  port.sequenceNumber += 1;
  assert.equal((await sender.resolvePending())?.outcome, "superseded", "the slot was used by something");
  assert.equal(sender.pending, null);
  assert.equal(port.sent.filter((s) => s.msg["a"] !== undefined).length, 1, "the timed-out message was never re-sent");
  assert.equal((await sender.send(BOOK, { c: 1 }, "c")).kind, "sent");
});

test("chain: only a contract's own \"no such record\" reads as null; a node failure or another refusal stays an error", () => {
  const contractError = (contractMessage: string): TabError => ({ category: "CHAIN", code: "CONTRACT_ERROR", message: `the contract refused the query: ${contractMessage}`, retryable: false, details: { contractMessage } });
  assert.equal(isNotFoundAnswer(contractError("Generic error: no tab for did:me:1 with tab.demo.a in umec")), true);
  assert.equal(isNotFoundAnswer(contractError("Generic error: no dispute on delivery 3")), true);
  assert.equal(isNotFoundAnswer(contractError("round 7 does not exist")), true, "tab-rounds' own wording");
  assert.equal(isNotFoundAnswer(contractError("Generic error: Error parsing into type tab_book::msg::QueryMsg: unknown variant")), false, "a query-shape mismatch is not an empty record");
  assert.equal(isNotFoundAnswer({ category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true }), false);
});
