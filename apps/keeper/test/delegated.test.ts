/**
 * The keeper's delegated settlement: off by default; when on, it settles a
 * granting person's own tabs as their oldest delivery nears settle_by, within
 * the grant's budget, as MsgExec on the person's behalf.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { ContractExecutionGrant, DelegatedSettlePlan } from "@tabai/chain/node";

import { newClaimMemory } from "../src/claims.js";
import { HaltTracker } from "../src/halts.js";
import { Sender } from "../src/sender.js";
import { runTick, type TickDeps, type TickOptions } from "../src/tick.js";
import { address, BOOK, delivery, FakeChain, FakeFeed, FakePort, KEEPER, ROUNDS, tabInfo } from "./fakes.js";

const OWNER = address(9);
const DID = "2612129581092";
const options: TickOptions = { broadcast: true, stallSecs: 60, maxSends: 20, maxRefreshes: 0, delegatedSettle: true, delegatedSettleMarginSecs: 120 };

const grant = (contract = BOOK): ContractExecutionGrant => ({
  granter: OWNER,
  grantee: KEEPER,
  expiration: null,
  grants: [{ contract, limit: { kind: "max_funds", amounts: [{ denom: "umec", amount: 1_000n }] }, filter: { kind: "keys", keys: ["settle_own", "settle_batch_own"] } }],
});

const plan = (items: DelegatedSettlePlan["items"], extra: Partial<DelegatedSettlePlan> = {}): DelegatedSettlePlan => ({
  owner: OWNER,
  did: DID,
  denom: "umec",
  items,
  total: items.reduce((sum, item) => sum + item.due, 0n),
  key: items.length > 1 ? "settle_batch_own" : "settle_own",
  allowance: { covered: true, remaining: 1_000n, callsRemaining: null, expiration: null, reason: null },
  leftOut: [],
  reason: null,
  ...extra,
});

function setup() {
  const chain = new FakeChain();
  const port = new FakePort();
  const wall = chain.time * 1000 + 5_000;
  const sender = new Sender(port, { holdSeconds: 600, now: () => wall });
  const deps: TickDeps = { chain, feed: new FakeFeed(), sender, halts: new HaltTracker({ gapSeconds: 600, lookbackSeconds: 3_600 }), book: BOOK, rounds: ROUNDS, now: () => wall, claims: newClaimMemory() };
  return { chain, port, deps };
}

test("delegated settlement is off by default and never touches a grant", async () => {
  const k = setup();
  k.chain.grants = [grant()];
  const { delegatedSettle: _off, ...defaults } = options;
  const report = await runTick(k.deps, defaults);
  assert.equal(report.actions.length, 0);
  assert.equal(k.port.simulated.length, 0);
});

test("a granted tab near its settle_by is settled on the person's behalf; one far from it waits", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.grants = [grant(), grant("me1other")];
  for (const [service, settledSeq] of [["tab.demo.a", 0], ["tab.demo.b", 0]] as const) {
    k.chain.tabs.set(`${DID}/${service}/umec`, tabInfo(DID, service, settledSeq));
  }
  // tab.demo.a's oldest delivery is due in 60 s (inside the 120 s margin); tab.demo.b's in 600 s.
  k.chain.deliveryLists.set(`${DID}/tab.demo.a/umec`, [delivery(1, now - 240, 300)]);
  k.chain.deliveryLists.set(`${DID}/tab.demo.b/umec`, [delivery(1, now, 600)]);
  k.chain.plans.set(`${OWNER}/umec`, plan([{ serviceId: "tab.demo.a", throughSeq: 3, due: 300n }, { serviceId: "tab.demo.b", throughSeq: 3, due: 200n }]));
  const report = await runTick(k.deps, options);
  assert.deepEqual(k.port.sent.map((s) => s.msg), [{ settle_own: { did: DID, service_id: "tab.demo.a", denom: "umec", through_seq: 3 } }]);
  assert.deepEqual(k.port.sent[0]?.on, { owner: OWNER, funds: [{ denom: "umec", amount: "300" }] });
  const kinds = report.actions.map((a) => [a.kind, a.outcome]);
  assert.deepEqual(kinds, [
    ["delegated_settle", "skipped"],
    ["delegated_settle", "sent"],
  ]);
  assert.match(report.actions[0]?.reason ?? "", /not due within 120 s/);
});

test("several urgent tabs go out as one settle_batch_own with the total; what does not fit is left to the owner", async () => {
  const k = setup();
  const now = k.chain.time;
  k.chain.grants = [grant()];
  for (const service of ["tab.demo.a", "tab.demo.b"]) {
    k.chain.tabs.set(`${DID}/${service}/umec`, tabInfo(DID, service));
    k.chain.deliveryLists.set(`${DID}/${service}/umec`, [delivery(1, now - 400, 300)]);
  }
  k.chain.plans.set(
    `${OWNER}/umec`,
    plan([{ serviceId: "tab.demo.a", throughSeq: 3, due: 300n }, { serviceId: "tab.demo.b", throughSeq: 3, due: 200n }], { leftOut: [{ serviceId: "tab.demo.c", throughSeq: 2, due: 900n }] }),
  );
  const report = await runTick(k.deps, options);
  assert.deepEqual(k.port.sent[0]?.msg, {
    settle_batch_own: {
      items: [
        { did: DID, service_id: "tab.demo.a", denom: "umec", through_seq: 3 },
        { did: DID, service_id: "tab.demo.b", denom: "umec", through_seq: 3 },
      ],
    },
  });
  assert.deepEqual(k.port.sent[0]?.on?.funds, [{ denom: "umec", amount: "500" }]);
  assert.match(report.actions.find((a) => a.outcome === "skipped")?.reason ?? "", /900 due does not fit/);
});

test("a plan with nothing to send is quiet when nothing is due and says why otherwise; a failed read is an error", async () => {
  const k = setup();
  k.chain.grants = [grant(), { ...grant(), granter: address(10) }];
  k.chain.plans.set(`${OWNER}/umec`, plan([], { reason: `nothing is due on ${DID}'s tabs in umec` }));
  const report = await runTick(k.deps, options);
  assert.equal(report.actions.length, 0);
  assert.deepEqual(report.errors.map((e) => e.stage), [`delegated ${address(10)}/umec`]);
  k.chain.plans.set(`${OWNER}/umec`, plan([], { reason: "the grant expired at 2027-01-01T00:00:00.000Z" }));
  const expired = await runTick(k.deps, options);
  assert.match(expired.actions[0]?.reason ?? "", /expired/);
  assert.equal(k.port.sent.length, 0);
});
