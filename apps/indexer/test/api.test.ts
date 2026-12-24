import assert from "node:assert/strict";
import test from "node:test";

import { ME_TESTNET } from "@tabai/shared";

import { createApi } from "../src/api.js";
import { migrations } from "../src/db.js";
import { computeCredit, historyDifference } from "../src/credit.js";
import { runTick } from "../src/ingest.js";
import { CONTRACTS, FakeChain } from "./fake-chain.js";
import { freshDatabase, postgresSkip } from "./pg.js";
import { A, ACTORS, B, DID, MERKLE_ROUND, merkleStoryTree } from "./story.js";
import { indexed, status } from "./world.js";

const skip = await postgresSkip();
if (skip !== false) console.log(`# indexer database tests skipped: ${skip}`);

const CONFIG = {
  credit: [{ denom: "umec", tier_two: { baseline: "200", ceiling: "2000" }, min_counterparty_contribution: null }],
  growth_factor_bps: 5000,
  ramp_secs: 1800,
};

const record = (serviceId: string, settledAt: number, amount = "1000") => ({
  service_id: serviceId,
  denom: "umec",
  amount,
  settled_at: settledAt,
  first_delivery_at: settledAt - 100,
  curated: true,
  bonded: true,
  on_time: true,
});

const limit = (computed: string, effective: string, delinquent = false) => ({ did: DID, denom: "umec", tier: "credit", computed, effective, delinquent, cached: null });

test("the credit limit is served when the port and the book agree at the same height", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const height = chain.height - 1;
    const old = chain.timeAt(height) - 10_000;
    // Three qualifying counterparties at 500 of growth each, but tab.demo.c is
    // not one of the person's counterparties, so its Bond is not read and it
    // adds nothing: 4 * 200 / 2 = 400 with two at the concentration cap.
    chain.credit = {
      config: CONFIG,
      limit: limit("400", "400"),
      history: [A, B, "tab.demo.c"].map((id, index) => ({ index, record: record(id, old) })),
      free: new Map([[A, "900"], [B, "4950"]]),
    };
    const view = await computeCredit(sql, chain, DID, "umec");
    assert.equal(view.unavailable, null, JSON.stringify(view.unavailable));
    assert.equal(view.limit, "400");
    assert.equal(view.height, height);
    assert.equal(view.bondCap, String(((900n + 4950n) * 9500n) / 10000n));
    assert.deepEqual(view.counterparties, [{ serviceId: A, freeBond: "900" }, { serviceId: B, freeBond: "4950" }]);
    assert.equal(view.indexHistory?.agrees, false);
    assert.match(view.indexHistory?.difference ?? "", /index holds 2 records and the book 3/);

    // The baseline alone, with the index's own records as the book's: everything agrees.
    const mine = await sql`SELECT ring_index, service_id, amount::text, settled_at, first_delivery_at, curated, bonded, on_time FROM indexer.history ORDER BY ring_index`;
    chain.credit.history = mine.map((row) => ({
      index: row["ring_index"],
      record: { service_id: row["service_id"], denom: "umec", amount: row["amount"], settled_at: row["settled_at"], first_delivery_at: row["first_delivery_at"], curated: row["curated"], bonded: row["bonded"], on_time: row["on_time"] },
    }));
    chain.credit.limit = limit("200", "200");
    const baseline = await computeCredit(sql, chain, DID, "umec");
    assert.equal(baseline.limit, "200");
    assert.deepEqual(baseline.indexHistory, { agrees: true, difference: null });
  } finally {
    await sql.end();
  }
});

test("from tab-book 0.6.0 the cross-check counts owners, and old records take theirs from the index", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const old = chain.timeAt(chain.height - 1) - 10_000;
    // The same history as above: three services, but tab.demo.a and tab.demo.b
    // share one owner and tab.demo.c is not a service the index knows, so under
    // the owner rule there is one counterparty and the limit is the baseline.
    chain.credit = {
      config: CONFIG,
      limit: limit("200", "200"),
      history: [A, B, "tab.demo.c"].map((id, index) => ({ index, record: record(id, old) })),
      free: new Map([[A, "900"], [B, "4950"]]),
      bookVersion: "0.6.0",
    };
    const view = await computeCredit(sql, chain, DID, "umec");
    assert.equal(view.unavailable, null, JSON.stringify(view.unavailable));
    assert.equal(view.limit, "200");
    // Read as a book before 0.6.0, the same answer disagrees with the service rule's 400.
    chain.credit.bookVersion = "0.5.0";
    const older = await computeCredit(sql, chain, DID, "umec");
    assert.equal(older.unavailable?.code, "CROSS_CHECK_DISAGREED");
    assert.equal(older.unavailable?.recomputed, "400");
    chain.credit.fail = "version";
    assert.equal((await computeCredit(sql, chain, DID, "umec")).unavailable?.code, "CHAIN_READ_FAILED");
  } finally {
    await sql.end();
  }
});

test("a Bond under notice counts toward the limit until its credit grace ends, as the book reads it", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const old = chain.timeAt(chain.height - 1) - 10_000;
    chain.credit = {
      config: CONFIG,
      limit: limit("400", "400"),
      history: [A, B, "tab.demo.c"].map((id, index) => ({ index, record: record(id, old) })),
      // Both services asked for their whole Bond back a moment ago: nothing is free, all of it still counts.
      free: new Map([[A, "0"], [B, "0"]]),
      counted: new Map([[A, "900"], [B, "4950"]]),
    };
    const during = await computeCredit(sql, chain, DID, "umec");
    assert.equal(during.unavailable, null, JSON.stringify(during.unavailable));
    assert.equal(during.limit, "400");
    assert.equal(during.bondCap, String(((900n + 4950n) * 9500n) / 10000n));
    assert.deepEqual(during.counterparties, [{ serviceId: A, freeBond: "0" }, { serviceId: B, freeBond: "0" }]);

    // The grace is over: the book answers nothing, and so does the recomputation.
    chain.credit.counted = new Map([[A, "0"], [B, "0"]]);
    chain.credit.limit = limit("0", "0");
    const after = await computeCredit(sql, chain, DID, "umec");
    assert.equal(after.unavailable, null, JSON.stringify(after.unavailable));
    assert.equal(after.limit, "0");
  } finally {
    await sql.end();
  }
});

test("the credit limit is withheld, with both figures, when the book disagrees", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const old = chain.timeAt(chain.height - 1) - 10_000;
    chain.credit = { config: CONFIG, limit: limit("401", "401"), history: [A, B, "tab.demo.c"].map((id, index) => ({ index, record: record(id, old) })), free: new Map([[A, "900"], [B, "4950"]]) };
    const computed = await computeCredit(sql, chain, DID, "umec");
    assert.equal(computed.limit, null);
    assert.equal(computed.unavailable?.code, "CROSS_CHECK_DISAGREED");
    assert.equal(computed.unavailable?.recomputed, "400");
    assert.equal(computed.unavailable?.onChain, "401");

    chain.credit.limit = limit("400", "300");
    const effective = await computeCredit(sql, chain, DID, "umec");
    assert.equal(effective.unavailable?.code, "CROSS_CHECK_DISAGREED");
    assert.match(effective.unavailable?.message ?? "", /effective/);

    // The book says delinquent, the index does not.
    chain.credit.limit = limit("400", "0", true);
    const delinquent = await computeCredit(sql, chain, DID, "umec");
    assert.equal(delinquent.unavailable?.code, "CROSS_CHECK_DISAGREED");
    assert.match(delinquent.unavailable?.message ?? "", /delinquent/);
  } finally {
    await sql.end();
  }
});

test("the credit limit is withheld when the contract's clock could sit either side of a ramp step, or a read fails", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const height = chain.height - 1;
    const recent = chain.timeAt(height) - 30;
    // Small settlements, so the limit (224 or 226) sits under the cap tab.demo.c's missing Bond sets, and moves with the ramp step.
    chain.credit = { config: CONFIG, limit: limit("800", "800"), history: [A, B, "tab.demo.c"].map((id, index) => ({ index, record: record(id, recent, "100") })), free: new Map([[A, "900"], [B, "4950"]]) };
    chain.idle(30);
    const ambiguous = await computeCredit(sql, chain, DID, "umec");
    assert.equal(ambiguous.unavailable?.code, "EVALUATION_TIME_AMBIGUOUS");
    assert.deepEqual(ambiguous.evaluatedBetween, [chain.timeAt(height), chain.timeAt(chain.height)]);

    chain.credit.fail = "history";
    const failed = await computeCredit(sql, chain, DID, "umec");
    assert.equal(failed.unavailable?.code, "CHAIN_READ_FAILED");
    assert.match(failed.unavailable?.message ?? "", /history/);

    const unwired = await computeCredit(sql, undefined, DID, "umec");
    assert.equal(unwired.unavailable?.code, "CHAIN_READER_UNCONFIGURED");
  } finally {
    await sql.end();
  }
  const empty = await freshDatabase();
  try {
    const view = await computeCredit(empty, new FakeChain(), DID, "umec");
    assert.equal(view.unavailable?.code, "INDEX_NOT_PRIMED");
  } finally {
    await empty.end();
  }
});

test("historyDifference names the first differing field", () => {
  const row = { ring_index: 0, service_id: A, amount: "5", settled_at: 10, first_delivery_at: 5, curated: true, bonded: true, on_time: true };
  const chainRecord = { index: 0, record: { service_id: A, amount: "5", settled_at: 10, first_delivery_at: 5, curated: true, bonded: false, on_time: true } };
  assert.match(historyDifference([row], [chainRecord]) ?? "", /bonded/);
  assert.equal(historyDifference([row], [{ ...chainRecord, record: { ...chainRecord.record, bonded: true } }]), null);
  assert.match(historyDifference([row], [{ ...chainRecord, index: 3 }]) ?? "", /ring index 3/);
});

test("the read API serves every view with provenance, in the shapes the SDK reads", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), now: () => 1_900_000_000 });
    const get = async (path: string, expected = 200): Promise<Record<string, any>> => {
      const response = await app.request(path);
      const body = (await response.json()) as Record<string, any>;
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(body).slice(0, 300)}`);
      return body;
    };

    const health = await get("/healthz");
    assert.equal(health["status"], "ok");
    assert.equal(health["index"].lastHeight, chain.height - 1);
    assert.equal(health["index"].lagBlocks, 1);
    assert.equal(health["schemaVersion"], (await migrations()).length);
    assert.equal((await get("/health"))["index"].lastHeight, health["index"].lastHeight);
    assert.equal((await get("/readyz"))["ready"], true);

    const services = await get("/services?limit=1");
    assert.equal(services["services"].length, 1);
    assert.equal(services["services"][0].serviceId, A);
    assert.equal(services["services"][0].bonds[0].deposited, "1000");
    assert.equal(services["services"][0].prices[0].unitPrice, "120");
    // Service A's disputes: delivery 2 upheld, 5 refunded and 6 split (tab-book 0.6.0).
    assert.deepEqual(services["services"][0].disputes, { open: 0, refunded: 1, upheld: 1, split: 1 });
    const next = await get(`/services?limit=1&cursor=${services["nextCursor"]}`);
    assert.equal(next["services"][0].serviceId, B);
    assert.equal(next["nextCursor"], null);
    const service = await get(`/services/${A}`);
    assert.match(service["service"].provenance.explorer, /^https:\/\//);
    assert.deepEqual(service["service"].pendingChanges, []);
    assert.equal((await get("/services/tab.none", 404))["error"].code, "SERVICE_NOT_FOUND");
    assert.equal((await get("/services/NOT%20AN%20ID", 400))["error"].category, "VALIDATION");
    assert.equal((await get("/changes?status=applied"))["changes"].length, 6);
    const dropped = (await get("/changes?status=dropped"))["changes"];
    assert.deepEqual(dropped.map((c: any) => [c.changeId, c.dropReason, c.supersededBy]), [[8, "expired", null], [5, "superseded", 6]]);
    assert.equal((await get(`/services/${B}`))["service"].paused, true);
    const config = await get("/config");
    assert.deepEqual(config["registry"]["tab_contracts"].value, [CONTRACTS.book, CONTRACTS.rounds]);
    assert.equal(config["registry"]["upgrades_renounced"].value, true);
    assert.deepEqual(config["vaultProposals"].map((p: any) => [p.contract, p.status]), [[CONTRACTS.bond, "accepted"]]);
    assert.equal(config["vaults"].length, 2);

    assert.equal((await get(`/owners/${DID}`))["owner"].main, ACTORS.owner);
    assert.equal((await get(`/owners/by-address/${ACTORS.owner}`))["owner"].did, DID);
    assert.equal((await get(`/owners/by-address/${ACTORS.payer}`, 404))["error"].code, "OWNER_NOT_FOUND");
    const agents = await get(`/owners/${DID}/agents`);
    assert.equal(agents["agents"][0].caps[0].spent, "1110");
    const agent = await get(`/agents/${ACTORS.agent}`);
    assert.equal(agent["agent"].authorisations.length, 2);
    assert.equal(agent["agent"].delegates.length, 1);
    // tab-book 0.6.0: the services the owner listed for it.
    assert.deepEqual(agent["agent"].services, [A, B]);
    assert.deepEqual(agents["agents"][0].services, [A, B]);

    const tabs = await get(`/owners/${DID}/tabs`);
    assert.deepEqual(tabs["tabs"].map((t: any) => [t.serviceId, t.openAmount, t.lastSeq, t.settledSeq, t.delinquent]), [[A, "0", 6, 5, null], [B, "0", 1, 1, null]]);
    assert.equal(tabs["index"].lastHeight, chain.height - 1);
    assert.equal((await get(`/tabs/${DID}/${A}/umec`))["tab"].financedSeq, 3);
    // What the cover pool paid on tab A and has not had back (60 paid, 40 refilled).
    assert.deepEqual(tabs["tabs"].map((t: any) => [t.serviceId, t.covered]), [[A, "20"], [B, "0"]]);
    // A service's tabs, overdue or not: the mark on tab A was cleared, so none is overdue now.
    assert.deepEqual((await get(`/tabs?serviceId=${A}`))["tabs"].map((t: any) => [t.did, t.serviceId, t.denom, t.covered]), [[DID, A, "umec", "20"]]);
    assert.deepEqual((await get(`/tabs?serviceId=${A}&delinquent=true&limit=100`))["tabs"], []);
    assert.equal((await get(`/tabs?serviceId=${A}&delinquent=false`))["tabs"].length, 1);
    assert.equal((await get(`/tabs?did=${DID}`))["tabs"].length, 2);
    assert.equal((await get(`/tabs?delinquent=true`, 400))["error"].code, "SERVICEID_INVALID");
    assert.equal((await get(`/tabs?serviceId=${A}&delinquent=yes`, 400))["error"].code, "DELINQUENT_INVALID");
    // The cover pool as its last event left it (500 in, 60 out, 40 back), and what covered tabs still owe it.
    assert.deepEqual((await get("/cover"))["pools"].map((p: any) => [p.denom, p.atLastEvent, p.coveredTabs, p.owedBack]), [["umec", "480", 1, "20"]]);
    assert.equal((await get(`/owners/${DID}/history/umec`))["records"].length, 2);

    const page1 = await get(`/deliveries?did=${DID}&limit=2`);
    assert.equal(page1["deliveries"].length, 2);
    assert.equal(page1["deliveries"][0].did, DID);
    assert.equal(page1["deliveries"][0].seq, 6);
    const page2 = await get(`/deliveries?did=${DID}&limit=10&cursor=${page1["nextCursor"]}`);
    assert.deepEqual(page2["deliveries"].map((d: any) => [d.serviceId, d.seq]), [[A, 4], [B, 1], [A, 3], [A, 2], [A, 1]]);
    assert.equal(page2["nextCursor"], null);
    assert.equal((await get(`/deliveries?state=refunded`))["deliveries"].length, 2);
    assert.equal((await get(`/deliveries?cursor=bogus`, 400))["error"].code, "CURSOR_VERSION_UNKNOWN");
    assert.equal((await get(`/deliveries?limit=500`, 400))["error"].code, "LIMIT_OUT_OF_RANGE");

    const settlements = await get(`/settlements?did=${DID}`);
    assert.deepEqual(settlements["settlements"].map((s: any) => [s.amount, s.throughSeq, s.onTime]), [["0", 1, true], ["50", 5, false], ["400", 3, true]]);
    assert.match(settlements["settlements"][1].provenance.txHash, /^[0-9A-F]{64}$/);
    assert.equal((await get(`/prepayments?ref=x402:abc`))["prepayments"].length, 1);
    assert.equal((await get(`/rejections?serviceId=${A}`))["rejections"][0].reason, "price_changed_mid_call");
    assert.equal((await get(`/delinquency?did=${DID}`))["delinquency"].length, 2);
    assert.equal((await get(`/disputes?did=${DID}&status=upheld`))["disputes"].length, 1);

    const rounds = await get("/rounds");
    assert.deepEqual(rounds["rounds"].map((r: any) => [r.roundId, r.status]), [[4, "closed"], [3, "approved"], [2, "cancelled"], [1, "closed"]]);
    const round = (await get("/rounds/1"))["round"];
    assert.equal(round.approvalsList.length, 3);
    assert.equal(round.approvalsList.find((a: any) => a.approver === ACTORS.approver1).droppedReason, "inactive");
    assert.deepEqual([round.processed, round.paid, round.skipped, round.returned, round.refunded], [4, "8000", "2000", "2000", "0"]);
    const roundLines = (await get("/rounds/1/lines"))["lines"];
    assert.deepEqual([roundLines[1].state, roundLines[1].skipReason, roundLines[1].skipCount], ["skipped", "kyc", 2]);
    assert.equal((await get("/rounds/1/payouts"))["payouts"].length, 3);
    assert.equal((await get("/rounds/9", 404))["error"].code, "ROUND_NOT_FOUND");
    assert.deepEqual([round.mode, round.root], ["lines", null]);
    // A Merkle round: mode and root, its processed leaves as lines, its payouts.
    const merkle = (await get(`/rounds/${MERKLE_ROUND}`))["round"];
    assert.deepEqual([merkle.mode, merkle.root, merkle.lineCount, merkle.processed, merkle.done], ["merkle", merkleStoryTree(2).rootHex, 4, 3, false]);
    const leaves = await get(`/rounds/${MERKLE_ROUND}/lines`);
    assert.equal(leaves["mode"], "merkle");
    assert.deepEqual(leaves["lines"].map((l: any) => [l.index, l.state]), [[0, "paid"], [1, "skipped"], [2, "paid"]]);
    assert.deepEqual((await get(`/rounds/${MERKLE_ROUND}/payouts`))["payouts"].map((p: any) => [p.index, p.amount]), [[0, "100"], [2, "300"]]);
    assert.deepEqual((await get("/keeper/rounds"))["rounds"].map((r: any) => [r.roundId, r.mode]), [[MERKLE_ROUND, "merkle"]]);

    const paid = await get(`/payments?from=${ACTORS.payer}&to=${ACTORS.collection}`);
    assert.equal(paid["paidBefore"], true);
    assert.equal(paid["first"].txHash, paid["payments"][0].provenance.txHash);
    // Newest first, honouring limit; `first` stays the earliest; the AI service's reader asks with limit=1.
    const both = await get(`/payments?from=${ACTORS.owner}&to=${ACTORS.collection}`);
    // The newest is the released half of the split (tab-book 0.6.0).
    assert.deepEqual(both["payments"].map((p: any) => p.kind), ["dispute_release", "settlement", "dispute_release"]);
    const latest = await get(`/payments?from=${ACTORS.owner}&to=${ACTORS.collection}&limit=1`);
    assert.deepEqual(latest["payments"].map((p: any) => [p.kind, p.amount]), [["dispute_release", "60"]]);
    assert.equal(latest["paidBefore"], true);
    assert.equal(latest["first"].txHash, both["payments"][2].provenance.txHash);
    assert.deepEqual((await get(`/payments?from=${ACTORS.collection}&to=${ACTORS.owner}&limit=1`))["payments"], []);
    assert.equal((await get(`/payments?from=${ACTORS.owner}&to=${ACTORS.payer}`))["paidBefore"], false);
    assert.equal((await get(`/payments?from=${ACTORS.owner}`, 400))["error"].code, "TO_INVALID");

    const records = await get("/run-records?limit=3");
    assert.equal(records["records"].length, 3);
    const older = await get(`/run-records?limit=100&cursor=${records["nextCursor"]}`);
    // The story's latest transactions: a Merkle claim and the vault removal, newest first.
    const recent = [...records["records"], ...older["records"]];
    assert.ok(recent.some((r: any) => JSON.stringify(r.events) === JSON.stringify(["round_claimed", "line_skipped", "line_paid"])));
    assert.ok(recent.some((r: any) => r.events.includes("vault_removed")));
    assert.ok(recent.some((r: any) => r.events.includes("vault_removal_proposed")));
    assert.ok(older["records"].length > 10);
    assert.ok((await get("/run-records?kind=settled"))["records"].every((r: any) => r.events.includes("settled")));

    // Credit: withheld with the reason when no chain reader is wired.
    const credit = await get(`/owners/${DID}/credit/umec`);
    assert.equal(credit["credit"].limit, null);
    assert.equal(credit["credit"].unavailable.code, "CHAIN_READER_UNCONFIGURED");
  } finally {
    await sql.end();
  }
});

test("the keeper feeds name overdue deliveries, expired disputes, live rounds and people to refresh", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  try {
    const { call } = await import("./story.js");
    chain.services.set(A, { service_id: A, collections: [{ denom: "umec", address: ACTORS.collection }] });
    chain.block([
      [call(CONTRACTS.registry, ["service_registered", { service_id: A, owner: ACTORS.serviceOwner, owner_did: "did:me:s", operator: ACTORS.operator, denoms: "umec", prices: 0, settlement_window_secs: 60, dispute_window_secs: 30 }])],
      [call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])],
    ]);
    const delivery = (seq: number, index = 0) => [
      "delivery_recorded",
      { index, did: DID, agent: ACTORS.agent, service_id: A, denom: "umec", seq, tool: "t", units: 1, unit_price: 10, amount: 10, from_prepaid: 0, nonce: seq, claim_hash: "aa" },
    ] as const;
    chain.block([[call(CONTRACTS.book, [...delivery(1)], [...delivery(2, 1)])]]);
    const recordedAt = chain.timeAt(chain.height);
    chain.block([[call(CONTRACTS.book, ["dispute_opened", { did: DID, service_id: A, denom: "umec", seq: 2, amount: 10, reason_hash: "bb", deadline: recordedAt + 20 }])]]);
    chain.idle(1);
    for (;;) {
      const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
      if (report.caughtUp) break;
    }
    let now = recordedAt + 10;
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), now: () => now });
    const get = async (path: string) => (await (await app.request(path)).json()) as Record<string, any>;
    assert.deepEqual((await get("/keeper/overdue"))["overdue"], []);
    assert.deepEqual((await get("/keeper/disputes"))["disputes"], []);
    now = recordedAt + 61;
    const overdue = (await get("/keeper/overdue"))["overdue"];
    assert.deepEqual(overdue.map((o: any) => [o.did, o.serviceId, o.seq, o.settleBy]), [[DID, A, 1, recordedAt + 60]]);
    assert.equal((await get("/keeper/disputes"))["disputes"][0].seq, 2);
    assert.equal((await get(`/keeper/overdue?before=${recordedAt}`))["overdue"].length, 0);
    assert.deepEqual((await get("/keeper/rounds"))["rounds"], []);
    assert.deepEqual((await get("/keeper/limits"))["people"], []);
  } finally {
    await sql.end();
  }
});

test("the vault feeds name held hooks, the vault's services and won disputes on financed deliveries with no loss booked", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  try {
    const { call } = await import("./story.js");
    const vault = CONTRACTS.vault;
    const tab = { did: DID, service_id: A };
    chain.services.set(A, { service_id: A, collections: [{ denom: "umec", address: ACTORS.collection }] });
    chain.block([
      [call(CONTRACTS.registry, ["service_registered", { service_id: A, owner: ACTORS.serviceOwner, owner_did: "did:me:s", operator: ACTORS.operator, denoms: "umec", prices: 0, settlement_window_secs: 60, dispute_window_secs: 30 }])],
      [call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])],
    ]);
    const delivery = (seq: number, index = 0) => [
      "delivery_recorded",
      { index, did: DID, agent: ACTORS.agent, service_id: A, denom: "umec", seq, tool: "t", units: 1, unit_price: 10, amount: 10, from_prepaid: 0, nonce: seq, claim_hash: "aa" },
    ] as const;
    // Seq 1 is disputed and refunded before any advance; seqs 2 and 3 are financed, then 3 is disputed and refunded.
    chain.block([[call(CONTRACTS.book, [...delivery(1)], [...delivery(2, 1)], [...delivery(3, 2)])]]);
    chain.block([[call(CONTRACTS.book, ["dispute_opened", { ...tab, denom: "umec", seq: 1, amount: 10, reason_hash: "bb", deadline: chain.timeAt(chain.height) + 20 }])]]);
    chain.block([[call(CONTRACTS.book, ["dispute_accepted", { ...tab, denom: "umec", seq: 1, amount: 10 }])]]);
    chain.block([
      [
        call(vault, ["vault_advanced", { ...tab, from_seq: 2, through_seq: 3, face: 20, advance: 16, discount: 1, paid: 15, holdback: 4 }]),
        call(CONTRACTS.book, ["financed", { ...tab, denom: "umec", through_seq: 3, face: 20, paid: 15, to: ACTORS.collection }]),
      ],
    ]);
    chain.block([[call(CONTRACTS.book, ["dispute_opened", { ...tab, denom: "umec", seq: 3, amount: 10, reason_hash: "cc", deadline: chain.timeAt(chain.height) + 20 }])]]);
    chain.block([[call(CONTRACTS.book, ["dispute_accepted", { ...tab, denom: "umec", seq: 3, amount: 10 }])]]);
    chain.block([[call(CONTRACTS.book, ["vault_hook_held", { id: 4, ...tab, denom: "umec", source: "settlement", seq: 2, amount: 10, vault }])]]);
    chain.idle(1);
    const catchUp = async () => {
      for (;;) {
        const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
        if (report.caughtUp) break;
      }
    };
    await catchUp();
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height) });
    const get = async (path: string) => (await (await app.request(path)).json()) as Record<string, any>;
    assert.deepEqual((await get(`/keeper/vault-refunds?vault=${vault}`))["refunds"].map((r: any) => [r.did, r.serviceId, r.seq]), [[DID, A, 3]]);
    assert.deepEqual((await get(`/keeper/vault-services?vault=${vault}`))["services"].map((r: any) => r.serviceId), [A]);
    assert.deepEqual((await get("/keeper/vault-hooks"))["hooks"].map((h: any) => [h.contract, h.id, h.vault, h.amount]), [[CONTRACTS.book, 4, vault, "10"]]);
    assert.equal((await app.request("/keeper/vault-refunds")).status, 400, "the vault is required");

    // The vault books the loss and the hook is delivered: both feeds empty.
    chain.block([
      [call(vault, ["vault_loss", { ...tab, cause: "dispute", seq: 3, face: 10, loss: 7, from_holdback: 2, from_bond: 5, uncovered: 0, write_down_id: null }])],
      [call(CONTRACTS.book, ["vault_hook_delivered", { id: 4, vault, amount: 10 }])],
    ]);
    chain.idle(1);
    await catchUp();
    assert.deepEqual((await get(`/keeper/vault-refunds?vault=${vault}`))["refunds"], []);
    assert.deepEqual((await get("/keeper/vault-hooks"))["hooks"], []);
  } finally {
    await sql.end();
  }
});
