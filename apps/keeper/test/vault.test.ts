import assert from "node:assert/strict";
import test from "node:test";

import { newClaimMemory } from "../src/claims.js";
import { HaltTracker } from "../src/halts.js";
import { Sender } from "../src/sender.js";
import { runTick, type TickDeps, type TickOptions } from "../src/tick.js";
import { queueFillable, writeDownFrom } from "../src/vault.js";
import { address, BOND, BOOK, delivery, FakeChain, FakeFeed, FakePort, pool, position, ROUNDS, tabInfo, VAULT } from "./fakes.js";

const DID = "did:me:alice";
const A = "tab.demo.a";
const B = "tab.demo.b";
const options: TickOptions = { broadcast: true, stallSecs: 60, maxSends: 20, maxRefreshes: 0 };

function setup(withVault = true) {
  const chain = new FakeChain();
  const feed = new FakeFeed();
  const port = new FakePort();
  let wall = chain.time * 1000 + 5_000;
  const sender = new Sender(port, { holdSeconds: 600, now: () => wall });
  const halts = new HaltTracker({ gapSeconds: 600, lookbackSeconds: 3_600 });
  const retried = new Map<string, number>();
  const deps: TickDeps = {
    chain,
    feed,
    sender,
    halts,
    book: BOOK,
    rounds: ROUNDS,
    now: () => wall,
    claims: newClaimMemory(),
    ...(withVault ? { vault: VAULT, bond: BOND, retried } : {}),
  };
  chain.pools.set(VAULT, pool());
  return {
    chain,
    feed,
    port,
    retried,
    tick: () => runTick(deps, options),
    advance: (seconds: number) => {
      chain.height += Math.ceil(seconds / 5);
      chain.time += seconds;
      wall += seconds * 1000;
    },
  };
}

const vaultActions = (report: Awaited<ReturnType<ReturnType<typeof setup>["tick"]>>) =>
  report.actions.filter((a) => ["retry_vault_hook", "process_queue", "pay_service", "recover_dispute", "write_down", "release_vaults"].includes(a.kind));

test("without a vault configured the stage reads nothing and sends nothing", async () => {
  const k = setup(false);
  k.feed.failing = "vault-hooks";
  const report = await k.tick();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(vaultActions(report), []);
});

test("an idle, empty vault sends nothing", async () => {
  const k = setup();
  const report = await k.tick();
  assert.deepEqual(report.errors, []);
  assert.deepEqual(vaultActions(report), []);
  assert.equal(k.port.simulated.length, 0);
});

test("process_queue: only while queued shares wait and idle cash buys at least one", async () => {
  assert.equal(queueFillable(pool({ queued_shares: "0", idle: "100", total_assets: "100", total_shares: "100" })), false);
  assert.equal(queueFillable(pool({ queued_shares: "50", idle: "0", total_assets: "100", total_shares: "100" })), false);
  // One share is worth 2 base units: 1 idle unit buys none.
  assert.equal(queueFillable(pool({ queued_shares: "50", idle: "1", total_assets: "200", total_shares: "100" })), false);
  assert.equal(queueFillable(pool({ queued_shares: "50", idle: "2", total_assets: "200", total_shares: "100" })), true);

  const k = setup();
  k.chain.pools.set(VAULT, pool({ queued_shares: "40", idle: "30", total_assets: "100", total_shares: "100" }));
  k.port.effect = (msg) => {
    if (msg["process_queue"] !== undefined) k.chain.pools.set(VAULT, pool({ queued_shares: "10", idle: "0", total_assets: "70", total_shares: "70" }));
  };
  const report = await k.tick();
  assert.deepEqual(vaultActions(report).map((a) => [a.kind, a.outcome]), [["process_queue", "sent"]]);
  assert.deepEqual(k.port.sent[0], { contract: VAULT, msg: { process_queue: { limit: null } }, sequence: 7 });
  // Nothing idle any more: the next tick waits for cash to come back.
  assert.deepEqual(vaultActions(await k.tick()), []);
});

test("pay_service: each service the vault owes, and none it does not", async () => {
  const k = setup();
  k.feed.serviceHints = [A, B];
  k.chain.exposures.set(A, { service_id: A, advanced: "0", holdback: "0", clawback: "0", payable: "40", required_bond: "0" });
  k.port.effect = (msg) => {
    if (msg["pay_service"] !== undefined) k.chain.exposures.set(A, { service_id: A, advanced: "0", holdback: "0", clawback: "0", payable: "0", required_bond: "0" });
  };
  const report = await k.tick();
  assert.deepEqual(vaultActions(report).map((a) => [a.kind, a.target, a.outcome]), [["pay_service", `${A} (40 owed)`, "sent"]]);
  assert.deepEqual(k.port.sent.map((s) => [s.contract, s.msg]), [[VAULT, { pay_service: { service_id: A } }]]);
  assert.deepEqual(vaultActions(await k.tick()), []);
});

test("retry_vault_hook: a hook the book still holds, at most once per interval; one already delivered is skipped", async () => {
  const k = setup();
  const hook = (id: number) => ({ id, did: DID, service_id: A, denom: "umec", source: "settlement" as const, seq: 2, amount: "100", vault: VAULT });
  k.chain.heldHooks = [hook(4)];
  k.feed.hookHints = [
    { contract: BOOK, id: 4 },
    { contract: BOOK, id: 5 },
    // Another contract's hooks are not this keeper's.
    { contract: address(9, 32), id: 6 },
  ];
  const first = await k.tick();
  assert.deepEqual(vaultActions(first).map((a) => [a.kind, a.target.split(" (")[0], a.outcome]), [
    ["retry_vault_hook", "hook 4", "sent"],
    ["retry_vault_hook", "hook 5", "skipped"],
  ]);
  assert.deepEqual(k.port.sent.map((s) => [s.contract, s.msg]), [[BOOK, { retry_vault_hook: { id: 4 } }]]);
  // The vault refused again (the book still holds it): no retry until the interval has passed.
  k.advance(300);
  const second = await k.tick();
  assert.equal(vaultActions(second).find((a) => a.target === "hook 4")?.outcome, "skipped");
  assert.equal(k.port.sent.length, 1);
  k.advance(301);
  const third = await k.tick();
  assert.equal(vaultActions(third).find((a) => a.target.startsWith("hook 4"))?.outcome, "sent");
});

test("recover_dispute: only for a dispute the chain reads refunded; the simulation is the last judge", async () => {
  const k = setup();
  const disputeInfo = (status: string) => ({ did: DID, service_id: A, denom: "umec", seq: 2, amount: "100", credit: "0", status, deadline: 1, opened_at: 1, reason_hash: "aa", contest_hash: null }) as never;
  k.feed.refundHints = [
    { did: DID, serviceId: A, denom: "umec", seq: 2 },
    { did: DID, serviceId: A, denom: "umec", seq: 3 },
    { did: DID, serviceId: B, denom: "umec", seq: 1 },
  ];
  k.chain.disputes.set(`${DID}/${A}/umec#2`, disputeInfo("refunded"));
  k.chain.disputes.set(`${DID}/${A}/umec#3`, disputeInfo("open"));
  k.chain.disputes.set(`${DID}/${B}/umec#1`, disputeInfo("refunded"));
  k.port.refuseSimulation = (msg) => (msg["recover_dispute"]?.service_id === B ? "loss for delivery 1 is already recorded" : null);
  const report = await k.tick();
  assert.deepEqual(vaultActions(report).map((a) => [a.kind, a.target, a.outcome]), [
    ["recover_dispute", `${DID}/${A}/umec#2`, "sent"],
    ["recover_dispute", `${DID}/${A}/umec#3`, "skipped"],
    ["recover_dispute", `${DID}/${B}/umec#1`, "refused"],
  ]);
  assert.deepEqual(k.port.sent.map((s) => s.msg), [{ recover_dispute: { did: DID, service_id: A, seq: 2 } }]);
});

test("write_down: from write_down_windows settlement windows after the oldest delivery owed in cash, never before", async () => {
  assert.equal(writeDownFrom({ at: 1000, settle_by: 1300 }, 3), 1900);
  // A window of zero still counts as one second, and never before settle_by + 1.
  assert.equal(writeDownFrom({ at: 1000, settle_by: 1000 }, 3), 1003);
  assert.equal(writeDownFrom({ at: 1000, settle_by: 1300 }, 1), 1301);

  const k = setup();
  const now = k.chain.time;
  const ref = `${DID}/${A}/umec`;
  k.chain.positions = [position(DID, A), position(DID, B, { written_down: { at: 1, owed_to_lenders: "0", write_down_id: null } }), position("did:me:bob", A, { principal: "0" })];
  k.chain.tabs.set(ref, { ...tabInfo(DID, A, 0), financed_seq: 3 });
  // Seq 1 was paid from credit in full; seq 2 is the oldest owed in cash, 700 s old with a 300 s window.
  const paidFromCredit = { ...delivery(1, now - 1000, 300), from_prepaid: "100" };
  k.chain.deliveryLists.set(ref, [paidFromCredit, delivery(2, now - 700, 300), delivery(3, now - 100, 300)]);
  k.port.effect = (msg) => {
    if (msg["write_down"] !== undefined) k.chain.positions = [position(DID, A, { written_down: { at: now, owed_to_lenders: "0", write_down_id: null } })];
  };
  assert.deepEqual(vaultActions(await k.tick()), [], "due only from 900 s after seq 2");
  k.advance(200);
  const report = await k.tick();
  assert.deepEqual(vaultActions(report).map((a) => [a.kind, a.outcome]), [["write_down", "sent"]]);
  assert.deepEqual(k.port.sent.map((s) => [s.contract, s.msg]), [[VAULT, { write_down: { did: DID, service_id: A, seq: 2 } }]]);
  assert.deepEqual(vaultActions(await k.tick()), [], "written down once");
});

test("write_down: a tab settled through its financed range, or with only disputed deliveries left, is left alone", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.positions = [position(DID, A), position(DID, B)];
  k.chain.tabs.set(`${DID}/${A}/umec`, { ...tabInfo(DID, A, 3), financed_seq: 3 });
  k.chain.tabs.set(`${DID}/${B}/umec`, { ...tabInfo(DID, B, 0), financed_seq: 1 });
  k.chain.deliveryLists.set(`${DID}/${B}/umec`, [delivery(1, now - 5000, 300, "disputed")]);
  assert.deepEqual(vaultActions(await k.tick()), []);
});

test("release_vaults: once a replaced vault reports nothing advanced and nothing owed back", async () => {
  const k = setup();
  const old = address(8, 32);
  k.chain.bondConfig = { vault: VAULT, retiring: [old] };
  k.chain.pools.set(old, pool({ advanced: "157", idle: "5000" }));
  assert.deepEqual(vaultActions(await k.tick()), []);
  k.chain.pools.set(old, pool({ advanced: "0", clawback: "0", idle: "5000" }));
  k.port.effect = (msg) => {
    if (msg["release_vaults"] !== undefined) k.chain.bondConfig = { vault: VAULT, retiring: [] };
  };
  const report = await k.tick();
  assert.deepEqual(vaultActions(report).map((a) => [a.kind, a.outcome]), [["release_vaults", "sent"]]);
  assert.deepEqual(k.port.sent.map((s) => [s.contract, s.msg]), [[BOND, { release_vaults: {} }]]);
  assert.deepEqual(vaultActions(await k.tick()), []);
});

test("a feed or read that fails is reported and the other vault tasks still run", async () => {
  const k = setup();
  k.feed.failing = "vault-services";
  k.chain.pools.set(VAULT, pool({ queued_shares: "40", idle: "30", total_assets: "100", total_shares: "100" }));
  const report = await k.tick();
  assert.deepEqual(report.errors.map((e) => e.stage), ["vault services"]);
  assert.deepEqual(vaultActions(report).map((a) => a.kind), ["process_queue"]);
});
