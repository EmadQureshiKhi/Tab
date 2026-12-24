import assert from "node:assert/strict";
import test from "node:test";

import { TAB_EVENTS } from "@tabai/chain";

import { EVENT_NAMES } from "../src/decode.js";
import { migrate, migrations, schemaVersion, type Sql } from "../src/db.js";
import { runTick, readBatch, TickFailed } from "../src/ingest.js";
import { rescanFrom } from "../src/rescan.js";
import { applyBatch, readCursor, rebuild, rewindCursor } from "../src/store.js";
import { CONTRACTS, FakeChain, FORGER, tabEvent } from "./fake-chain.js";
import { dumpProjections, freshDatabase, postgresSkip } from "./pg.js";
import { A, ACTORS, B, call, DID, MERKLE_ROUND, MERKLE_V2_ROUND, merkleStoryTree, merkleV2StoryTree, playStory } from "./story.js";

const skip = await postgresSkip();
if (skip !== false) console.log(`# indexer database tests skipped: ${skip}`);

const START = 101;
const options = { startHeight: START, chunkHeights: 3, confirmations: 1 };

async function indexAll(sql: Sql, chain: FakeChain, chunk = options.chunkHeights): Promise<number> {
  let ticks = 0;
  for (;;) {
    const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { ...options, chunkHeights: chunk });
    ticks += 1;
    if (report.caughtUp) return ticks;
  }
}

const one = async <T>(sql: Sql, query: Promise<T[]>): Promise<T> => {
  const rows = await query;
  assert.equal(rows.length, 1, "expected exactly one row");
  return rows[0] as T;
};

test("migrations run up from an empty database once, and again changes nothing", { skip }, async () => {
  const sql = await freshDatabase();
  try {
    assert.equal(await schemaVersion(sql), (await migrations()).length);
    assert.deepEqual(await migrate(sql), []);
    await sql`DROP SCHEMA indexer CASCADE`;
    assert.equal(await schemaVersion(sql), 0);
    assert.deepEqual(await migrate(sql), (await migrations()).map((migration) => migration.version));
    const tables = await sql<{ n: number }[]>`SELECT count(*)::bigint AS n FROM information_schema.tables WHERE table_schema = 'indexer'`;
    assert.ok((tables[0]?.n ?? 0) >= 28);
  } finally {
    await sql.end();
  }
});

test("every event kind is ingested into its projection", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const at = playStory(chain);
  chain.idle(2);
  try {
    await indexAll(sql, chain);
    assert.equal(await readCursor(sql), chain.height - 1);

    const seen = new Set((await sql<{ name: string }[]>`SELECT DISTINCT name FROM indexer.raw_event`).map((row) => row.name));
    for (const name of Object.keys(TAB_EVENTS)) assert.ok(seen.has(name), `the story never emitted tab_${name}`);
    assert.equal(EVENT_NAMES.length, Object.keys(TAB_EVENTS).length);
    assert.equal((await sql`SELECT * FROM indexer.raw_event WHERE problem IS NOT NULL`).length, 0);

    // Registry: registration with prices read at its height, the applied price change, the tier, the cancelled change.
    const a = await one(sql, sql`SELECT * FROM indexer.service WHERE service_id = ${A}`);
    assert.equal(a["operator"], ACTORS.operator);
    assert.deepEqual(a["collections"], [{ denom: "umec", address: ACTORS.collection }]);
    assert.equal(a["tier"], "permissionless");
    assert.equal(a["settlement_window_secs"], 300);
    const prices = await sql`SELECT tool, unit_price::text FROM indexer.price WHERE service_id = ${A} ORDER BY tool`;
    assert.deepEqual(prices.map((p) => [p["tool"], p["unit_price"]]), [["quote.generate", "120"], ["quote.summary", "30"]]);
    assert.equal((await one(sql, sql`SELECT tier FROM indexer.service WHERE service_id = ${B}`))["tier"], "curated");
    const changes = await sql`SELECT change_id, status, body IS NOT NULL AS has_body, drop_reason, superseded_by FROM indexer.pending_change ORDER BY change_id`;
    assert.deepEqual(
      changes.map((c) => [c["change_id"], c["status"], c["has_body"], c["drop_reason"], c["superseded_by"]]),
      [
        [1, "applied", true, null, null],
        [2, "applied", true, null, null],
        [3, "cancelled", true, null, null],
        [5, "dropped", true, "superseded", 6],
        [6, "applied", true, null, null],
        [7, "applied", true, null, null],
        [8, "dropped", true, "expired", null],
        [9, "applied", true, null, null],
        [10, "applied", true, null, null],
      ],
    );
    const renounced = await one(sql, sql`SELECT value, change_id FROM indexer.registry_config WHERE key = 'upgrades_renounced'`);
    assert.deepEqual(renounced, { value: true, change_id: 10 });
    // Legacy credit on tab B, then paid back by the service.
    const tabB = await one(sql, sql`SELECT settled_seq, prepaid::text FROM indexer.tab WHERE service_id = ${B}`);
    assert.deepEqual(tabB, { settled_seq: 1, prepaid: "0" });
    assert.equal((await one(sql, sql`SELECT expires_at FROM indexer.pending_change WHERE change_id = 5`))["expires_at"], 2_000_604_800);
    assert.equal((await one(sql, sql`SELECT paused FROM indexer.service WHERE service_id = ${B}`))["paused"], true);
    assert.equal(a["paused"], false);
    assert.equal(a["operator"], ACTORS.operator, "the expired operator change never applied");
    const config = await one(sql, sql`SELECT value, change_id FROM indexer.registry_config WHERE key = 'tab_contracts'`);
    assert.deepEqual(config, { value: [CONTRACTS.book, CONTRACTS.rounds], change_id: 9 });
    assert.ok(chain.stateReads.some((read) => read.what === "pendingChange" && read.height === at["queued"]));

    // Bond.
    const bondA = await one(sql, sql`SELECT staked::text, withdrawn::text, pending::text, free::text, notice_ends FROM indexer.bond WHERE service_id = ${A}`);
    assert.deepEqual(bondA, { staked: "1000", withdrawn: "100", pending: "0", free: "900", notice_ends: null });
    const bondB = await one(sql, sql`SELECT taken::text, free::text, pending::text, notice_ends FROM indexer.bond WHERE service_id = ${B}`);
    assert.deepEqual(bondB, { taken: "4050", free: "0", pending: "950", notice_ends: 1_900_000_000 });
    assert.equal((await sql`SELECT * FROM indexer.vault_link`).length, 2);
    const proposal = await one(sql, sql`SELECT contract, vault, status FROM indexer.vault_proposal`);
    assert.deepEqual(proposal, { contract: CONTRACTS.bond, vault: ACTORS.vault, status: "accepted" });

    // Owner, agent, delegate, authorisations, counterparties.
    const owner = await one(sql, sql`SELECT main, guardian, frozen, delinquent_tabs FROM indexer.owner WHERE did = ${DID}`);
    assert.deepEqual(owner, { main: ACTORS.owner, guardian: ACTORS.guardian, frozen: false, delinquent_tabs: 0 });
    const agent = await one(sql, sql`SELECT label, expiry, caps, revoked, services FROM indexer.agent WHERE agent = ${ACTORS.agent}`);
    assert.deepEqual(agent, { label: null, expiry: 2_100_000_000, caps: [{ denom: "umec", maxSpend: "9000" }, { denom: "uusdt", maxSpend: "10" }], revoked: true, services: [A, B] });
    assert.equal((await one(sql, sql`SELECT active FROM indexer.delegate`))["active"], false);
    const auths = await sql`SELECT service_id, spent::text, active FROM indexer.authorisation ORDER BY service_id`;
    // The split's refunded half (60) comes off the agent's spending, not off its authorisation's.
    assert.deepEqual(auths.map((r) => [r["service_id"], r["spent"], r["active"]]), [[A, "920", true], [B, "250", false]]);
    assert.equal((await one(sql, sql`SELECT spent::text FROM indexer.agent_spent`))["spent"], "1110");
    const counterparties = await sql`SELECT service_id, ordinal FROM indexer.counterparty WHERE did = ${DID} ORDER BY ordinal`;
    assert.deepEqual(counterparties.map((r) => r["service_id"]), [A, B]);

    // Deliveries, disputes, settlement, history, delinquency.
    const deliveries = await sql`SELECT seq, state, settled, settle_by - at AS window, cum_total::text FROM indexer.delivery WHERE service_id = ${A} ORDER BY seq`;
    assert.deepEqual(
      deliveries.map((d) => [d["seq"], d["state"], d["settled"], d["window"], d["cum_total"]]),
      [[1, "open", true, 300, "100"], [2, "upheld", true, 300, "300"], [3, "open", true, 300, "600"], [4, "open", true, 300, "700"], [5, "refunded", true, 300, "800"], [6, "split", false, 300, "920"]],
    );
    assert.equal((await one(sql, sql`SELECT state FROM indexer.delivery WHERE service_id = ${B}`))["state"], "refunded");
    // Only the delivery whose claim was bound to its request carries the hash.
    const bound = await sql`SELECT seq, request_hash FROM indexer.delivery WHERE service_id = ${A} AND request_hash IS NOT NULL`;
    assert.deepEqual(bound.map((d) => [d["seq"], d["request_hash"]]), [[3, (90).toString(16).padStart(64, "0")]]);
    const tab = await one(sql, sql`SELECT last_seq, settled_seq, open::text, prepaid::text, delinquent_seq, financed_seq, covered::text FROM indexer.tab WHERE service_id = ${A}`);
    assert.deepEqual(tab, { last_seq: 6, settled_seq: 5, open: "0", prepaid: "0", delinquent_seq: null, financed_seq: 3, covered: "20" });
    assert.deepEqual(await one(sql, sql`SELECT denom, amount::text FROM indexer.cover_pool`), { denom: "umec", amount: "480" });
    const rejection = await one(sql, sql`SELECT item_index, code, reason FROM indexer.rejection`);
    assert.deepEqual(rejection, { item_index: 2, code: 10, reason: "price_changed_mid_call" });
    const disputes = await sql`SELECT service_id, seq, status, resolved_by, paid_to FROM indexer.dispute ORDER BY service_id, seq`;
    assert.deepEqual(
      disputes.map((d) => [d["service_id"], d["seq"], d["status"], d["resolved_by"], d["paid_to"]]),
      [[A, 2, "upheld", "curation", ACTORS.collection], [A, 5, "refunded", "deadline", ACTORS.owner], [A, 6, "split", "deadline", ACTORS.collection], [B, 1, "refunded", "service", ACTORS.owner]],
    );
    const history = await sql`SELECT ring_index, amount::text, curated, bonded, on_time, first_delivery_at FROM indexer.history ORDER BY ordinal`;
    assert.equal(history.length, 2);
    // The first record is derived (no tab_history_recorded, as before tab-book 0.5.0); the second takes the book's own flags.
    assert.deepEqual(history.map((h) => [h["ring_index"], h["amount"], h["curated"], h["bonded"], h["on_time"]]), [[0, "400", false, true, true], [1, "50", true, false, false]]);
    assert.equal(history[0]?.["first_delivery_at"], chain.timeAt(at["deliveries"] as number));
    const delinquency = await sql`SELECT kind, seq FROM indexer.delinquency ORDER BY height`;
    assert.deepEqual(delinquency.map((d) => [d["kind"], d["seq"]]), [["marked", 4], ["cleared", 4]]);
    assert.equal((await one(sql, sql`SELECT value::text FROM indexer.limit_cache`))["value"], "20000000");
    assert.equal((await one(sql, sql`SELECT ref FROM indexer.prepayment`))["ref"], "x402:abc");

    // Payments, for "paid before".
    const payments = await sql`SELECT kind, from_address, to_address, amount::text FROM indexer.payment ORDER BY height, tx_index, line`;
    assert.deepEqual(payments.map((p) => p["kind"]), ["dispute_release", "settlement", "prepayment", "settlement", "round_payout", "round_payout", "round_payout", "financing", "round_payout", "round_payout", "round_payout", "round_payout", "round_payout", "dispute_release"]);
    // The split's release is the service's lower half.
    assert.equal(payments.at(-1)?.["amount"], "60");
    assert.equal(payments[0]?.["from_address"], ACTORS.owner);

    // Rounds.
    const round = await one(
      sql,
      sql`SELECT status, pool::text, cursor, processed, paid::text, skipped::text, refunded::text, returned::text, approvals, title, refund_to
        FROM indexer.round WHERE round_id = 1`,
    );
    // Line 3 was skipped and then paid by pay_lines; line 1 was skipped twice and counted once.
    assert.deepEqual(round, {
      status: "closed",
      pool: "10000",
      cursor: 4,
      processed: 4,
      paid: "8000",
      skipped: "2000",
      refunded: "0",
      returned: "2000",
      approvals: 2,
      title: "Volunteer thank-you",
      refund_to: ACTORS.refundTo,
    });
    const lines = await sql`SELECT line_index, state, skip_reason, skip_count FROM indexer.round_line WHERE round_id = 1 ORDER BY line_index`;
    assert.deepEqual(
      lines.map((l) => [l["line_index"], l["state"], l["skip_reason"], l["skip_count"]]),
      [[0, "paid", null, 0], [1, "skipped", "kyc", 2], [2, "paid", null, 0], [3, "paid", null, 1]],
    );
    assert.deepEqual((await sql`SELECT line_index FROM indexer.payout WHERE round_id = 1 ORDER BY line_index`).map((r) => r["line_index"]), [0, 2, 3]);
    const approvals = await sql`SELECT approver, revoked, dropped_reason FROM indexer.approval WHERE round_id = 1 ORDER BY approver`;
    assert.equal(approvals.length, 3);
    assert.deepEqual(approvals.filter((a) => a["revoked"]).map((a) => [a["approver"], a["dropped_reason"]]), [[ACTORS.approver1, "inactive"]]);
    const cancelled = await one(sql, sql`SELECT status, returned::text, skipped::text, refunded::text FROM indexer.round WHERE round_id = 2`);
    assert.deepEqual(cancelled, { status: "cancelled", returned: "5000", skipped: "0", refunded: "5000" });

    // Modes: round 1 predates tab_round_mode (lines), round 2 names lines, rounds 3 and 4 are Merkle rounds.
    const modes = await sql`SELECT round_id, mode, root, done, tree_version, return_rule, funders FROM indexer.round ORDER BY round_id`;
    const tree = merkleStoryTree(2);
    const v2Tree = merkleV2StoryTree();
    assert.deepEqual(
      modes.map((r) => [r["round_id"], r["mode"], r["root"], r["done"], r["tree_version"], r["return_rule"], r["funders"]]),
      [
        [1, "lines", null, true, 1, "refund_to", 0],
        [2, "lines", null, false, 1, "refund_to", 0],
        [MERKLE_ROUND, "merkle", tree.rootHex, false, 1, "refund_to", 0],
        [MERKLE_V2_ROUND, "merkle", v2Tree.rootHex, true, 2, "pro_rata", 2],
      ],
    );
    // Round 4 (tab-rounds 0.4.0): its version 2 tree's top hash, and each contribution with what it got back.
    const v2Round = await one(sql, sql`SELECT status, top_hash, split_hash, returned::text, refunded::text FROM indexer.round WHERE round_id = ${MERKLE_V2_ROUND}`);
    assert.deepEqual(v2Round, { status: "closed", top_hash: v2Tree.topHex, split_hash: v2Tree.splitHashHex, returned: "1000", refunded: "1000" });
    const contributions = await sql`SELECT funder, amount::text, returned::text, returned_to FROM indexer.round_contribution
      WHERE round_id = ${MERKLE_V2_ROUND} ORDER BY amount DESC`;
    assert.deepEqual(
      contributions.map((c) => [c["funder"], c["amount"], c["returned"], c["returned_to"]]),
      [
        [ACTORS.creator, "5000", "625", ACTORS.refundTo],
        [ACTORS.payer, "3000", "375", ACTORS.payer],
      ],
    );
    // Split version 2's tree replaced version 1's; two claims: leaf 0 paid, leaf 1 skipped twice (counted once), leaf 2 paid, leaf 3 pending.
    const merkle = await one(
      sql,
      sql`SELECT status, split_version, split_hash, line_count, total::text, cursor, processed, paid::text, skipped::text, approvals
        FROM indexer.round WHERE round_id = ${MERKLE_ROUND}`,
    );
    assert.deepEqual(merkle, {
      status: "approved",
      split_version: 2,
      split_hash: tree.splitHashHex,
      line_count: 4,
      total: "1000",
      cursor: 0,
      processed: 3,
      paid: "400",
      skipped: "200",
      approvals: 2,
    });
    const leaves = await sql`SELECT split_version, line_index, address, did, note_hash, state, skip_reason, skip_count FROM indexer.round_line
      WHERE round_id = ${MERKLE_ROUND} ORDER BY line_index`;
    assert.deepEqual(
      leaves.map((l) => [l["split_version"], l["line_index"], l["address"], l["did"], l["note_hash"], l["state"], l["skip_reason"], l["skip_count"]]),
      [
        [2, 0, tree.lines[0]?.address, null, "unknown", "paid", null, 0],
        [2, 1, tree.lines[1]?.address, null, "unknown", "skipped", "kyc", 2],
        [2, 2, tree.lines[2]?.address, null, "unknown", "paid", null, 0],
      ],
    );
    const merklePayouts = await sql`SELECT split_version, line_index, address, amount::text FROM indexer.payout WHERE round_id = ${MERKLE_ROUND} ORDER BY line_index`;
    assert.deepEqual(
      merklePayouts.map((p) => [p["split_version"], p["line_index"], p["address"], p["amount"]]),
      [[2, 0, tree.lines[0]?.address, "100"], [2, 2, tree.lines[2]?.address, "300"]],
    );

    // Tab Vault: the financing vault on the tab, the held hook delivered, the
    // replaced vault released, the pool, the parameters and every activity.
    assert.equal((await one(sql, sql`SELECT financed_by FROM indexer.tab WHERE service_id = ${B}`))["financed_by"], CONTRACTS.vault);
    const hook = await one(sql, sql`SELECT hook_id, status, vault, amount::text FROM indexer.vault_hook`);
    assert.deepEqual(hook, { hook_id: 1, status: "delivered", vault: CONTRACTS.vault, amount: "1000" });
    // The replaced vault released and the one removed after it are both no longer held.
    const replaced = await sql`SELECT contract, vault, released_height IS NOT NULL AS released FROM indexer.replaced_vault ORDER BY replaced_height`;
    assert.deepEqual(
      replaced.map((r) => ({ ...r })),
      [
        { contract: CONTRACTS.bond, vault: ACTORS.vault, released: true },
        { contract: CONTRACTS.bond, vault: ACTORS.payer, released: true },
      ],
    );
    const pool = await one(
      sql,
      sql`SELECT total_assets::text, total_shares::text, queued_shares::text, idle::text, income::text, losses::text FROM indexer.vault_pool`,
    );
    assert.deepEqual(pool, { total_assets: "100000", total_shares: "100000", queued_shares: "0", idle: "50007", income: "14", losses: "92" });
    const vaultParams = await one(sql, sql`SELECT params, pending FROM indexer.vault_params`);
    assert.equal((vaultParams["params"] as Record<string, number>)["min_hold_secs"], 300);
    assert.equal(vaultParams["pending"], null);
    const activity = await sql`SELECT kind FROM indexer.vault_activity ORDER BY height, tx_index, event_index`;
    assert.deepEqual(
      activity.map((a) => a["kind"]),
      [
        "vault_deposited",
        "vault_advanced",
        "vault_collected",
        "vault_redeem_requested",
        "vault_queue_filled",
        "vault_withdrawn",
        "vault_loss",
        "vault_recovery_claimed",
        "vault_service_paid",
      ],
    );
  } finally {
    await sql.end();
  }
});

test("a restart resumes from the cursor and writes nothing twice; the incremental fold equals a fresh one", { skip }, async () => {
  const chain = new FakeChain(100);
  playStory(chain);
  chain.idle(2);

  const once = await freshDatabase();
  let reference: Record<string, string[]>;
  try {
    await indexAll(once, chain, 1000);
    reference = await dumpProjections(once);
  } finally {
    await once.end();
  }

  const sql = await freshDatabase();
  try {
    // A few ticks, then the process "dies" and a new one picks up from the cursor.
    for (let i = 0; i < 4; i += 1) await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, options);
    const midway = await readCursor(sql);
    assert.ok(midway !== null && midway < chain.height - 1);
    const rawBefore = (await sql`SELECT count(*)::int AS n FROM indexer.raw_event`)[0]?.["n"];

    // The same range again with the cursor where it was is refused rather than written twice.
    const { batch } = await readBatch({ source: chain, state: chain, contracts: CONTRACTS }, "tab", midway - 2, midway);
    await assert.rejects(() => applyBatch(sql, batch, midway - 3), /cursor is at/);
    assert.equal((await sql`SELECT count(*)::int AS n FROM indexer.raw_event`)[0]?.["n"], rawBefore);

    await indexAll(sql, chain);
    assert.deepEqual(await dumpProjections(sql), reference);
    const duplicates = await sql`SELECT tx_hash, event_index, count(*) FROM indexer.raw_event GROUP BY 1, 2 HAVING count(*) > 1`;
    assert.equal(duplicates.length, 0);

    // A full refold from the log is the same as the incremental one.
    await rebuild(sql);
    assert.deepEqual(await dumpProjections(sql), reference);
  } finally {
    await sql.end();
  }
});

test("a rescan that finds the same events changes nothing, and one that finds different events refolds the log", { skip }, async () => {
  const chain = new FakeChain(100);
  const at = playStory(chain);
  chain.idle(2);
  const sql = await freshDatabase();
  try {
    await indexAll(sql, chain, 1000);
    const reference = await dumpProjections(sql);
    await rewindCursor(sql, START);
    await indexAll(sql, chain, 1000);
    assert.deepEqual(await dumpProjections(sql), reference);

    // The chain now reports a different settlement at the same position.
    const settledHeight = at["settled"] as number;
    const tx = chain.txs.find((candidate) => candidate.height === settledHeight && candidate.index === 0);
    assert.ok(tx !== undefined);
    const events = tx.events.map((event) =>
      event.type === "wasm-tab_settled"
        ? { ...event, attributes: event.attributes.map((attribute) => (attribute.key === "to_prepaid" ? { ...attribute, value: "0" } : attribute)) }
        : event,
    );
    chain.txs[chain.txs.indexOf(tx)] = { ...tx, events };
    await rewindCursor(sql, settledHeight);
    const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { ...options, chunkHeights: 1000 });
    assert.equal(report.outcome?.rebuilt, true);
    const prepaid = await sql`SELECT to_prepaid::text FROM indexer.settlement WHERE height = ${settledHeight}`;
    assert.equal(prepaid[0]?.["to_prepaid"], "0");
    const fresh = await freshDatabase();
    try {
      await indexAll(fresh, chain, 1000);
      assert.deepEqual(await dumpProjections(sql), await dumpProjections(fresh));
    } finally {
      await fresh.end();
    }
  } finally {
    await sql.end();
  }
});

test("only trusted contracts are read, failed transactions are skipped, and a malformed event is kept but not applied", { skip }, async () => {
  const chain = new FakeChain(100);
  const sql = await freshDatabase();
  try {
    chain.block([
      // A forger emits Tab-shaped events from its own address inside a tx that also executes the book.
      [{ contract: CONTRACTS.book, events: [tabEvent("owner_registered", FORGER, { did: "did:me:forged", owner: ACTORS.owner, guardian: null })] }],
      // A failed transaction's events never count.
      [call(CONTRACTS.book, ["owner_registered", { did: "did:me:failed", owner: ACTORS.payer, guardian: null }])],
      // A trusted event whose sequence number is not a number.
      [call(CONTRACTS.book, ["delinquent_marked", { did: DID, service_id: A, denom: "umec", seq: "x1", by: ACTORS.payer }])],
      // An event name this build does not know (a later contract version).
      [{ contract: CONTRACTS.book, events: [{ type: "wasm-tab_round_renamed", attributes: [{ key: "_contract_address", value: CONTRACTS.book }, { key: "did", value: DID }] }] }],
      [call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])],
    ], { failed: [1] });
    chain.idle(1);
    await indexAll(sql, chain);
    const owners = await sql`SELECT did FROM indexer.owner`;
    assert.deepEqual(owners.map((o) => o["did"]), [DID]);
    const raw = await sql`SELECT name, problem FROM indexer.raw_event ORDER BY tx_index`;
    assert.deepEqual(
      raw.map((r) => [r["name"], r["problem"] === null ? null : String(r["problem"]).slice(0, 12)]),
      [["delinquent_marked", "seq is not a"], ["round_renamed", "not an event"], ["owner_registered", null]],
    );
    assert.equal((await sql`SELECT * FROM indexer.delinquency`).length, 0);
  } finally {
    await sql.end();
  }
});

test("state reads fall back to the head when the node has pruned the event's height", { skip }, async () => {
  const chain = new FakeChain(100);
  const sql = await freshDatabase();
  try {
    chain.services.set(A, { service_id: A, collections: [{ denom: "umec", address: ACTORS.collection }] });
    chain.priceLists.set(A, [{ tool: "t", denom: "umec", unit_price: "5" }]);
    chain.block([
      [call(CONTRACTS.registry, ["service_registered", { service_id: A, owner: ACTORS.serviceOwner, owner_did: "did:me:s", operator: ACTORS.operator, denoms: "umec", prices: 1, settlement_window_secs: 60, dispute_window_secs: 30 }])],
    ]);
    chain.idle(1);
    chain.pruneBelow = chain.height + 1;
    await indexAll(sql, chain);
    const raw = await one(sql, sql`SELECT enrichment FROM indexer.raw_event`);
    assert.equal((raw["enrichment"] as { readAt: unknown }).readAt, null);
    assert.equal((await one(sql, sql`SELECT unit_price::text FROM indexer.price`))["unit_price"], "5");
  } finally {
    await sql.end();
  }
});

test("a tick stays behind the head by the confirmations and never advances past a transaction the search misses", { skip }, async () => {
  const chain = new FakeChain(100);
  const sql = await freshDatabase();
  try {
    const [hash] = chain.block([[call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])]]);
    const height = chain.height;
    chain.idle(1);
    chain.searchLagsAt.add(height);
    const expected = new Map([[height, new Set([hash as string])]]);
    await assert.rejects(
      () => runTick({ sql, source: chain, state: chain, contracts: CONTRACTS, expected }, options),
      (error: unknown) => error instanceof TickFailed && error.error.code === "INDEX_TRAILING",
    );
    assert.equal(await readCursor(sql), null);
    chain.searchLagsAt.clear();
    const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS, expected }, options);
    assert.equal(report.toHeight, chain.height - 1);
    assert.equal((await sql`SELECT * FROM indexer.owner`).length, 1);
    const idle = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, options);
    assert.equal(idle.idle, true);
  } finally {
    await sql.end();
  }
});

test("a rescan that finds events an earlier read missed folds them in chain order", { skip }, async () => {
  const chain = new FakeChain(100);
  const sql = await freshDatabase();
  try {
    chain.block([[call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])]]);
    chain.block([[call(CONTRACTS.book, ["guardian_set", { did: DID, guardian: ACTORS.payer }])]]);
    const missed = chain.height;
    chain.block([[call(CONTRACTS.book, ["guardian_set", { did: DID, guardian: ACTORS.guardian }])]]);
    chain.idle(1);
    // The node's search did not return the middle block when it was read.
    chain.searchLagsAt.add(missed);
    await indexAll(sql, chain);
    assert.equal((await one(sql, sql`SELECT guardian FROM indexer.owner`))["guardian"], ACTORS.guardian);
    assert.equal((await sql`SELECT * FROM indexer.raw_event`).length, 2);

    chain.searchLagsAt.clear();
    await rewindCursor(sql, missed);
    const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { ...options, chunkHeights: 1 });
    assert.equal(report.outcome?.rebuilt, true);
    await indexAll(sql, chain);
    // Applied after the later guardian_set, the missed one would have won; folded in order, the later one stands.
    assert.equal((await one(sql, sql`SELECT guardian FROM indexer.owner`))["guardian"], ACTORS.guardian);
    const fresh = await freshDatabase();
    try {
      await indexAll(fresh, chain);
      assert.deepEqual(await dumpProjections(sql), await dumpProjections(fresh));
    } finally {
      await fresh.end();
    }
  } finally {
    await sql.end();
  }
});

test("removing a counterparty closes the gap in the person's ordered list", { skip }, async () => {
  const chain = new FakeChain(100);
  const sql = await freshDatabase();
  try {
    const C = "tab.demo.c";
    const auth = (service: string): Parameters<typeof call>[1] => ["authorised", { did: DID, agent: ACTORS.agent, service_id: service, denom: "umec", max: "1000", expiry: "2100000000" }];
    chain.block([
      [call(CONTRACTS.book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])],
      [call(CONTRACTS.book, auth(A))],
      [call(CONTRACTS.book, auth(B))],
      [call(CONTRACTS.book, auth(C))],
      [call(CONTRACTS.book, ["counterparty_removed", { did: DID, service_id: B, denom: "umec" }])],
    ]);
    chain.idle(1);
    await indexAll(sql, chain);
    const rows = await sql`SELECT service_id, ordinal FROM indexer.counterparty WHERE did = ${DID} AND denom = 'umec' ORDER BY ordinal`;
    assert.deepEqual(rows.map((r) => [r["service_id"], r["ordinal"]]), [[A, 0], [C, 1]]);
    const raw = await sql`SELECT problem FROM indexer.raw_event WHERE name = 'counterparty_removed'`;
    assert.deepEqual(raw.map((r) => r["problem"]), [null]);
  } finally {
    await sql.end();
  }
});

test("the rescan job reads a contract added to the configuration after its events were passed", { skip }, async () => {
  const chain = new FakeChain(100);
  playStory(chain);
  chain.idle(2);
  const sql = await freshDatabase();
  try {
    assert.deepEqual(await rescanFrom(sql, START), { kind: "never-ran" });
    // The indexer first runs without the vault in its configuration, past every vault event.
    const withoutVault = { registry: CONTRACTS.registry, bond: CONTRACTS.bond, book: CONTRACTS.book, rounds: CONTRACTS.rounds };
    for (;;) {
      const report = await runTick({ sql, source: chain, state: chain, contracts: withoutVault }, { ...options, chunkHeights: 1000 });
      if (report.caughtUp) break;
    }
    const passed = await readCursor(sql);
    assert.ok(passed !== null);
    const vaultRows = async (): Promise<number> => Number((await sql`SELECT count(*)::int AS n FROM indexer.vault_activity`)[0]?.["n"]);
    assert.equal(await vaultRows(), 0);

    // A height above the cursor changes nothing; a lower one moves it back, never forward.
    assert.deepEqual(await rescanFrom(sql, passed + 5), { kind: "unchanged", cursor: passed });
    assert.equal(await readCursor(sql), passed);
    assert.deepEqual(await rescanFrom(sql, START), { kind: "rewound", before: passed, after: START - 1 });
    assert.equal(await readCursor(sql), START - 1);

    // With the vault configured, the next ticks fold its events, as a fresh index would.
    await indexAll(sql, chain, 1000);
    assert.ok((await vaultRows()) > 0);
    const fresh = await freshDatabase();
    try {
      await indexAll(fresh, chain, 1000);
      assert.deepEqual(await dumpProjections(sql), await dumpProjections(fresh));
    } finally {
      await fresh.end();
    }
  } finally {
    await sql.end();
  }
});
