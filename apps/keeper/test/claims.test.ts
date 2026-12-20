import assert from "node:assert/strict";
import test from "node:test";

import type { TabRoundsContractTypes } from "@tabai/chain/node";
import { buildMerkleTree, claimBatches, toBech32, treeDocument, verifyClaimForRound, verifyMerkleProof, merkleLeafHash, hexToBytes, type MerkleTree } from "@tabai/shared";

import { claimable, describeLeaves, newClaimMemory } from "../src/claims.js";
import { HaltTracker } from "../src/halts.js";
import { Sender } from "../src/sender.js";
import { payable, runTick, type TickDeps, type TickOptions } from "../src/tick.js";
import { FakeChain, FakeFeed, FakePort, ROUNDS, roundInfo, BOOK } from "./fakes.js";

const options: TickOptions = { broadcast: true, stallSecs: 60, maxSends: 20, maxRefreshes: 0, claimRetrySecs: 1_800 };
const ROUND = 11;

/** A distinct payee per index. */
const payee = (index: number): string => toBech32("me", Uint8Array.from({ length: 20 }, (_, i) => (i < 2 ? (index >> (8 * i)) & 0xff : 200 - i)));

function merkleTree(count: number, splitVersion = 1, version: 1 | 2 = 1): MerkleTree {
  const built = buildMerkleTree({
    version,
    roundId: ROUND,
    splitVersion,
    lines: Array.from({ length: count }, (_, index) => ({
      address: payee(index),
      did: `did:me:payee${index}`,
      amount: String(10 + index),
      note_hash: index.toString(16).padStart(64, "0"),
    })),
  });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}

type Outcome = "paid" | TabRoundsContractTypes.SkipReason;

/**
 * A Merkle round sealed with `tree` and approved, its document at the
 * indexer, and a contract stand-in for `claim`: each leaf is paid or skipped
 * as `outcomeOf` says (paid leaves passed over), processed and amounts kept as
 * the contract keeps them, and a message whose claims are all paid refused.
 */
function setup(tree: MerkleTree, outcomeOf: (index: number) => Outcome = () => "paid") {
  const chain = new FakeChain();
  const feed = new FakeFeed();
  const port = new FakePort();
  let wall = chain.time * 1000 + 5_000;
  const sender = new Sender(port, { holdSeconds: 600, now: () => wall });
  const halts = new HaltTracker({ gapSeconds: 600, lookbackSeconds: 3_600 });
  const memory = newClaimMemory();
  const deps: TickDeps = { chain, feed, sender, halts, book: BOOK, rounds: ROUNDS, now: () => wall, claims: memory };
  chain.rounds.set(
    ROUND,
    roundInfo(ROUND, {
      mode: "merkle",
      split_version: Number(tree.splitVersion),
      root: tree.rootHex,
      split_hash: tree.splitHashHex,
      line_count: tree.lineCount,
      total: tree.total.toString(),
      pool: tree.total.toString(),
      // A version 1 round reads as tab-rounds 0.3.0 serves it: no tree_version at all.
      ...(tree.version === 2 ? { tree_version: 2 } : {}),
    }),
  );
  chain.leafStates.set(ROUND, new Map());
  feed.roundIds = [ROUND];
  feed.trees.set(ROUND, treeDocument(tree));
  const outcomes = { of: outcomeOf };
  port.effect = (msg) => {
    if (msg["close_round"] !== undefined) {
      chain.rounds.set(ROUND, { ...(chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo), status: "closed" });
      return;
    }
    const claims = msg["claim"]?.claims as TabRoundsContractTypes.ClaimInput[] | undefined;
    if (claims === undefined) return;
    const states = chain.leafStates.get(ROUND) as Map<number, TabRoundsContractTypes.LineState>;
    let round = chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo;
    for (const claim of claims) {
      const before = states.get(claim.index);
      if (before === "paid") continue;
      const outcome = outcomes.of(claim.index);
      const wasSkipped = before !== undefined;
      const amount = BigInt(claim.amount);
      if (outcome === "paid") {
        states.set(claim.index, "paid");
        round = {
          ...round,
          paid: (BigInt(round.paid) + amount).toString(),
          skipped: wasSkipped ? (BigInt(round.skipped) - amount).toString() : round.skipped,
          processed: wasSkipped ? round.processed : round.processed + 1,
        };
      } else {
        states.set(claim.index, { skipped: { reason: outcome } });
        if (!wasSkipped) round = { ...round, skipped: (BigInt(round.skipped) + amount).toString(), processed: round.processed + 1 };
      }
    }
    chain.rounds.set(ROUND, round);
  };
  return {
    chain,
    feed,
    port,
    memory,
    deps,
    outcomes,
    tick: (overrides: Partial<TickOptions> = {}) => runTick(deps, { ...options, ...overrides }),
    advance: (seconds: number) => {
      chain.height += Math.ceil(seconds / 5);
      chain.time += seconds;
      wall += seconds * 1000;
    },
  };
}

const claimed = (port: FakePort): number[][] =>
  port.sent.filter((s) => s.msg["claim"] !== undefined).map((s) => (s.msg["claim"].claims as TabRoundsContractTypes.ClaimInput[]).map((c) => c.index));

test("claim: pending leaves are claimed in batches of 50 from a tree that matches the chain round, then the round closes", async () => {
  const tree = merkleTree(120);
  const k = setup(tree);
  const report = await k.tick();
  assert.deepEqual(report.errors, []);
  const sent = k.port.sent.map((s) => s.msg);
  assert.equal(sent.length, 4);
  // Exactly the library's batches, every proof leading to the sealed root.
  const all = Array.from({ length: 120 }, (_, i) => i);
  assert.deepEqual(sent.slice(0, 3), claimBatches(tree, all).map((claims) => ({ claim: { round_id: ROUND, claims } })));
  for (const claim of sent.slice(0, 3).flatMap((m) => m["claim"].claims as TabRoundsContractTypes.ClaimInput[])) {
    const leaf = merkleLeafHash(BigInt(ROUND), 1n, claim.index, claim);
    assert.ok(leaf.ok && verifyMerkleProof(tree.root, 120, leaf.value, claim.index, claim.proof.map((p) => hexToBytes(p, 32) as Uint8Array)));
  }
  assert.deepEqual(claimed(k.port).map((b) => b.length), [50, 50, 20]);
  // Every leaf paid, none skipped: close_round before pay_by.
  assert.deepEqual(sent[3], { close_round: { round_id: ROUND } });
  assert.equal(k.chain.rounds.get(ROUND)?.status, "closed");
  assert.equal(k.chain.rounds.get(ROUND)?.paid, tree.total.toString());
  // A Merkle round is never sent `pay` or `pay_lines`.
  assert.ok(!report.actions.some((a) => a.kind === "pay" || a.kind === "pay_lines"));
});

test("claim: a version 2 round is claimed with version 2 proofs, and a version 1 tree is never used for it", async () => {
  const tree = merkleTree(70, 1, 2);
  const k = setup(tree);
  const report = await k.tick();
  assert.deepEqual(report.errors, []);
  const sent = k.port.sent.map((s) => s.msg);
  assert.deepEqual(claimed(k.port).map((b) => b.length), [50, 20]);
  const round = { id: ROUND, split_version: 1, root: tree.rootHex, line_count: 70, total: tree.total.toString(), tree_version: 2 };
  for (const claim of sent.slice(0, 2).flatMap((m) => m["claim"].claims as TabRoundsContractTypes.ClaimInput[])) {
    assert.ok(verifyClaimForRound(claim, round), `leaf ${claim.index}`);
    assert.equal(claim.proof[0]?.length, 96);
  }
  assert.deepEqual(sent[2], { close_round: { round_id: ROUND } });
  // The same lines as a version 1 tree do not match a version 2 round, nor the other way round.
  for (const [chainTree, served] of [
    [tree, merkleTree(8, 1, 1)],
    [merkleTree(8, 1, 1), merkleTree(8, 1, 2)],
  ] as const) {
    const m = setup(chainTree);
    m.feed.trees.set(ROUND, treeDocument(served));
    const refused = await m.tick();
    assert.equal(m.port.simulated.length, 0);
    assert.match(refused.actions.find((a) => a.kind === "claim")?.reason ?? "", /does not match the chain round/);
  }
});

test("claim: a refused batch is split down to the bad leaf, every other leaf is paid, and the bad leaf waits for the retry cadence", async () => {
  const tree = merkleTree(60);
  const k = setup(tree);
  const reason = "Generic error: DID did:me:payee37 already has line 3 in this split";
  k.port.refuseSimulation = (msg) =>
    (msg["claim"]?.claims as TabRoundsContractTypes.ClaimInput[] | undefined)?.some((c) => c.index === 37) === true ? reason : null;
  const report = await k.tick();
  const paid = [...(k.chain.leafStates.get(ROUND) ?? new Map()).entries()].filter(([, s]) => s === "paid").map(([i]) => i);
  assert.deepEqual(paid.sort((a, b) => a - b), Array.from({ length: 60 }, (_, i) => i).filter((i) => i !== 37));
  // 0..49 refused, split: 0..24 sent; 25..49 refused, split down to 37 alone; 50..59 sent.
  const refusedSizes = report.actions.filter((a) => a.kind === "claim" && a.outcome === "refused").map((a) => a.target);
  assert.ok(refusedSizes.includes(`round ${ROUND} leaf 37`), JSON.stringify(refusedSizes));
  const stuck = report.actions.find((a) => a.kind === "claim" && a.outcome === "skipped" && a.target === `round ${ROUND} leaf 37`);
  assert.match(stuck?.reason ?? "", /refused on its own \(.*already has line 3.*\); the other leaves are claimed around it/);
  assert.equal(k.memory.refused.get(`${ROUND}/1/37`)?.reason, reason);
  // Leaf 37 still pending: not closed before pay_by.
  assert.ok(!k.port.sent.some((s) => s.msg["close_round"] !== undefined));

  // Next tick: nothing is simulated for leaf 37 until the cadence has passed.
  k.port.simulated = [];
  k.advance(60);
  const quiet = await k.tick();
  assert.equal(k.port.simulated.length, 0);
  assert.match(quiet.actions.find((a) => a.kind === "claim")?.reason ?? "", /1 leaf refused on its own earlier waits for the next retry \(every 1800 s/);

  // After the cadence it is tried again; the payee's other leaf no longer blocks it, so it lands and the round closes.
  k.port.refuseSimulation = () => null;
  k.advance(1_800);
  await k.tick();
  assert.deepEqual(claimed(k.port).at(-1), [37]);
  assert.equal(k.memory.refused.size, 0);
  assert.deepEqual(k.port.sent.at(-1)?.msg, { close_round: { round_id: ROUND } });
});

test("claim: a skipped leaf is claimed again at the retry cadence, never in a tight loop, and the round closes once it is paid", async () => {
  const tree = merkleTree(5);
  let eligible = false;
  const k = setup(tree, (index) => (index === 2 && !eligible ? "no_id" : "paid"));
  await k.tick();
  assert.deepEqual(claimed(k.port), [[0, 1, 2, 3, 4]]);
  const round = k.chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo;
  assert.deepEqual([round.processed, round.skipped], [5, "12"]);
  // A skipped leaf keeps its chance until pay_by: no early close.
  assert.ok(!k.port.sent.some((s) => s.msg["close_round"] !== undefined));
  assert.ok(claimable(round, k.chain.time));

  // Ticks within the cadence send nothing, and after one read of the claims they read nothing until a retry is due.
  const reads = k.chain.claimsReads;
  for (const step of [30, 600, 1_000]) {
    k.advance(step);
    const report = await k.tick();
    assert.equal(k.port.sent.length, 1, `after ${step} s`);
    assert.match(report.actions.find((a) => a.kind === "claim")?.reason ?? "", /1 skipped leaf waits for the next retry/);
  }
  assert.equal(k.chain.claimsReads, reads + 1);
  // Past the cadence: claimed again, still skipped (the payee has no ID yet).
  k.advance(200);
  await k.tick();
  assert.deepEqual(claimed(k.port), [[0, 1, 2, 3, 4], [2]]);
  // The payee gets an ID; the next retry pays the leaf, and the round closes early.
  eligible = true;
  k.advance(1_800);
  await k.tick();
  assert.deepEqual(claimed(k.port), [[0, 1, 2, 3, 4], [2], [2]]);
  assert.deepEqual(k.port.sent.at(-1)?.msg, { close_round: { round_id: ROUND } });
});

test("claim: a skipped leaf left at pay_by is not claimed, and close_round returns it", async () => {
  const tree = merkleTree(3);
  const k = setup(tree, (index) => (index === 1 ? "kyc" : "paid"));
  await k.tick();
  k.chain.rounds.set(ROUND, { ...(k.chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo), pay_by: k.chain.time + 10 });
  k.advance(1_800);
  await k.tick();
  assert.deepEqual(claimed(k.port), [[0, 1, 2]], "past pay_by nothing is claimed");
  assert.deepEqual(k.port.sent.at(-1)?.msg, { close_round: { round_id: ROUND } });
});

test("claim: the indexer's tree is used only when it matches the chain round", async () => {
  const tree = merkleTree(8);
  const cases: [string, (k: ReturnType<typeof setup>) => void, RegExp][] = [
    ["no tree", (k) => k.feed.trees.delete(ROUND), /the indexer holds no tree for the sealed root yet/],
    ["another split version's tree", (k) => k.feed.trees.set(ROUND, treeDocument(merkleTree(8, 2))), /does not match the chain round's sealed root/],
    ["a tree of other lines", (k) => k.feed.trees.set(ROUND, treeDocument(merkleTree(9))), /does not match the chain round's sealed root/],
    [
      "a tampered line under the sealed root",
      (k) => {
        const doc = treeDocument(tree);
        k.feed.trees.set(ROUND, { ...doc, lines: doc.lines.map((line, i) => (i === 3 ? { ...line, address: payee(900) } : line)) });
      },
      /the indexer's tree was refused: the tree document's root does not match its lines/,
    ],
    ["not a document", (k) => k.feed.trees.set(ROUND, { hello: "world" }), /the indexer's tree was refused/],
  ];
  for (const [name, arrange, reason] of cases) {
    const k = setup(tree);
    arrange(k);
    const report = await k.tick();
    assert.equal(k.port.simulated.length, 0, name);
    assert.match(report.actions.find((a) => a.kind === "claim")?.reason ?? "", reason, name);
    assert.equal(k.memory.trees.size, 0, name);
  }
  // An indexer that cannot be read is an error of the stage; nothing is sent.
  const down = setup(tree);
  down.feed.failing = "tree";
  const report = await down.tick();
  assert.deepEqual(report.errors.map((e) => [e.stage, e.code]), [[`round ${ROUND} tree`, "INDEXER_READ_FAILED"]]);
  assert.equal(down.port.simulated.length, 0);
});

test("claim: an accepted tree is kept between ticks only while it matches the chain round", async () => {
  const tree = merkleTree(4);
  const k = setup(tree, (index) => (index === 0 ? "region" : "paid"));
  await k.tick();
  assert.equal(k.feed.treeReads, 1);
  k.advance(1_800);
  await k.tick();
  assert.equal(k.feed.treeReads, 1, "the remembered tree still matches the round");
  // A new split version is sealed with another tree: the remembered one no longer matches and is fetched again.
  const next = merkleTree(4, 2);
  k.chain.rounds.set(ROUND, {
    ...(k.chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo),
    split_version: 2,
    root: next.rootHex,
    total: next.total.toString(),
    processed: 0,
    paid: "0",
    skipped: "0",
  });
  k.chain.leafStates.set(ROUND, new Map());
  k.feed.trees.set(ROUND, treeDocument(next));
  k.advance(10);
  await k.tick();
  assert.equal(k.feed.treeReads, 2);
  assert.equal(k.memory.trees.get(ROUND)?.rootHex, next.rootHex);
  // The rounds feed stops listing the round: its memory is dropped.
  k.feed.roundIds = [];
  await k.tick();
  assert.deepEqual([k.memory.trees.size, k.memory.tried.size, k.memory.refused.size, k.memory.quiet.size], [0, 0, 0, 0]);
});

test("claim: the claims query is paged and only leaves the contract has not processed are claimed", async () => {
  const tree = merkleTree(260);
  const k = setup(tree);
  // 230 leaves already paid by someone else; 30 pending spread across the pages.
  const states = k.chain.leafStates.get(ROUND) as Map<number, TabRoundsContractTypes.LineState>;
  const pending = new Set(Array.from({ length: 30 }, (_, i) => i * 8 + 3));
  for (let i = 0; i < 260; i += 1) if (!pending.has(i)) states.set(i, "paid");
  k.chain.rounds.set(ROUND, { ...(k.chain.rounds.get(ROUND) as TabRoundsContractTypes.RoundInfo), processed: 230 });
  await k.tick();
  assert.ok(k.chain.claimsReads >= 3, `${k.chain.claimsReads} pages`);
  assert.deepEqual(claimed(k.port), [[...pending].sort((a, b) => a - b)]);
  assert.deepEqual(k.port.sent.at(-1)?.msg, { close_round: { round_id: ROUND } });
});

test("claim: a spent send budget, a dry run or a node error stops the round's claims and marks no leaf refused", async () => {
  const tree = merkleTree(120);
  const budget = setup(tree);
  const report = await budget.tick({ maxSends: 1 });
  assert.deepEqual(claimed(budget.port).map((b) => b.length), [50]);
  assert.deepEqual(
    report.actions.filter((a) => a.kind === "claim").map((a) => a.outcome),
    ["sent", "skipped"],
  );
  assert.equal(budget.memory.refused.size, 0);

  const dry = setup(tree);
  const dryReport = await dry.tick({ broadcast: false });
  assert.equal(dry.port.simulated.length, 1);
  assert.deepEqual(dryReport.actions.filter((a) => a.kind === "claim").map((a) => a.outcome), ["would-send"]);

  // A refusal that is not the contract's (the node failed the simulation) is not split.
  const flaky = setup(tree);
  flaky.port.refusalCode = "READ_FAILED";
  flaky.port.refuseSimulation = () => "rpc timed out";
  await flaky.tick();
  assert.equal(flaky.port.simulated.length, 1);
  assert.equal(flaky.memory.refused.size, 0);

  // Out of gas is split like the contract's refusal: smaller batches get through.
  const heavy = setup(tree);
  heavy.port.refusalCode = "OUT_OF_GAS";
  heavy.port.refuseSimulation = (msg) => ((msg["claim"]?.claims.length ?? 0) > 25 ? "out of gas" : null);
  await heavy.tick();
  assert.deepEqual(claimed(heavy.port).map((b) => b.length), [25, 25, 25, 25, 20]);
  assert.equal(heavy.memory.refused.size, 0);
});

test("claim: a leaf someone else paid meanwhile is not recorded as refused", async () => {
  const tree = merkleTree(2);
  const k = setup(tree);
  // Another claimant pays leaf 1 after the keeper read the claims; the first batch fails for another reason,
  // and leaf 1 alone is then refused as already processed.
  k.port.refuseSimulation = (msg) => {
    const claims = msg["claim"]?.claims as TabRoundsContractTypes.ClaimInput[] | undefined;
    if (claims === undefined || !claims.some((c) => c.index === 1)) return null;
    const states = k.chain.leafStates.get(ROUND);
    if (states?.get(1) !== "paid") {
      states?.set(1, "paid");
      return "the ME ID of a payee could not be read";
    }
    return claims.every((c) => states.get(c.index) === "paid") ? "every line is already processed; close the round" : null;
  };
  const report = await k.tick();
  assert.deepEqual(claimed(k.port), [[0]]);
  assert.deepEqual(
    report.actions.filter((a) => a.kind === "claim").map((a) => [a.target, a.outcome]),
    [[`round ${ROUND} leaves 0, 1`, "refused"], [`round ${ROUND} leaf 0`, "sent"], [`round ${ROUND} leaf 1`, "refused"]],
  );
  assert.equal(k.memory.refused.size, 0);
});

test("claim helpers: claimable needs an approved Merkle round before pay_by with a leaf not yet paid; payable never takes a Merkle round", () => {
  const now = 1_800_000_000;
  const base = roundInfo(1, { mode: "merkle", line_count: 4, processed: 0, root: "aa".repeat(32) });
  assert.equal(claimable(base, now), true);
  assert.equal(payable(base, now), false);
  assert.equal(claimable({ ...base, processed: 4 }, now), false);
  assert.equal(claimable({ ...base, processed: 4, skipped: "5" }, now), true);
  assert.equal(claimable({ ...base, status: "sealed" }, now), false);
  assert.equal(claimable({ ...base, pay_by: now }, now), false);
  assert.equal(claimable({ ...base, mode: "lines" }, now), false);
  // A round stored before 0.3.0 carries no mode: lines.
  const { mode: _mode, ...old } = roundInfo(2, { line_count: 4 });
  assert.equal(payable(old as TabRoundsContractTypes.RoundInfo, now), true);
  assert.equal(claimable(old as TabRoundsContractTypes.RoundInfo, now), false);
  assert.equal(describeLeaves([3]), "leaf 3");
  assert.equal(describeLeaves([1, 2, 5]), "leaves 1, 2, 5");
  assert.equal(describeLeaves(Array.from({ length: 50 }, (_, i) => i + 10)), "50 leaves from 10 to 59");
});
