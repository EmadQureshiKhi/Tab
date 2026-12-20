import assert from "node:assert/strict";
import test from "node:test";

import { buildMerkleTree, claimInput, merkleProof, ME_TESTNET, toBech32, treeDocument, verifyClaimForRound, type ClaimInput, type MerkleTree } from "@tabai/shared";

import { createApi, MAX_TREE_BYTES } from "../src/api.js";
import { runTick } from "../src/ingest.js";
import type { IndexerStatus } from "../src/service.js";
import { rebuild } from "../src/store.js";
import { levelLengths, nodeBytes, nodeWidth, proofSlots } from "../src/trees.js";
import { CONTRACTS, FakeChain } from "./fake-chain.js";
import { freshDatabase, postgresSkip } from "./pg.js";
import { ACTORS, MERKLE_ROUND, MERKLE_V2_ROUND, merkleStoryTree, merkleV2StoryTree, playStory } from "./story.js";

const skip = await postgresSkip();
if (skip !== false) console.log(`# indexer database tests skipped: ${skip}`);

const status = (head: number): IndexerStatus => ({
  running: true,
  primed: true,
  lastHeight: null,
  head,
  headTime: null,
  lagBlocks: null,
  headAgeSeconds: 0,
  chain: "ok",
  caughtUp: true,
  ticks: 1,
  eventsInserted: 0,
  rebuilds: 0,
  consecutiveFailures: 0,
  lastError: null,
  lastTickAt: null,
  live: { state: "off", reconnects: 0, lastBlock: null, lastTx: null },
});

const hex = (n: number): string => n.toString(16).padStart(64, "0");
/** A distinct address per index. */
const payee = (index: number): string => toBech32("me", Uint8Array.from({ length: 20 }, (_, i) => (i < 2 ? (index >> (8 * i)) & 0xff : i)));

function tree(lineCount: number): MerkleTree {
  const built = buildMerkleTree({
    roundId: 5,
    splitVersion: 1,
    lines: Array.from({ length: lineCount }, (_, index) => ({ address: payee(index), did: `did:me:p${index}`, amount: String(index + 1), note_hash: hex(index) })),
  });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}

test("proofs read from the stored node bytes equal the library's proofs, for every leaf of trees of 1 to 40 lines and one of 1,000", () => {
  for (const count of [...Array.from({ length: 40 }, (_, i) => i + 1), 1_000]) {
    const t = tree(count);
    const nodes = nodeBytes(t);
    assert.equal(nodes.length, levelLengths(count).reduce((sum, length) => sum + length, 0) * 32, `${count} lines`);
    for (let index = 0; index < count; index += 1) {
      const expected = merkleProof(t, index) ?? [];
      const slots = proofSlots(count, index);
      assert.equal(slots.length, expected.length);
      slots.forEach((slot, level) => {
        // A missing sibling is the level's padding; the library's proof carries that padding hash.
        if (slot === null) return;
        assert.equal(nodes.subarray(slot * 32, slot * 32 + 32).toString("hex"), expected[level], `${count} lines, leaf ${index}, level ${level}`);
      });
    }
  }
});

test("version 2 proofs read from the stored 48-byte values equal the library's, for every leaf of trees of 1 to 40 lines", () => {
  for (const count of Array.from({ length: 40 }, (_, i) => i + 1)) {
    const t = unwrap2(count);
    const nodes = nodeBytes(t);
    assert.equal(nodes.length, levelLengths(count).reduce((sum, length) => sum + length, 0) * nodeWidth(2), `${count} lines`);
    for (let index = 0; index < count; index += 1) {
      const expected = merkleProof(t, index) ?? [];
      proofSlots(count, index).forEach((slot, level) => {
        if (slot === null) return;
        assert.equal(nodes.subarray(slot * 48, slot * 48 + 48).toString("hex"), expected[level], `${count} lines, leaf ${index}, level ${level}`);
      });
    }
  }
});

function unwrap2(lineCount: number): MerkleTree {
  const built = buildMerkleTree({
    version: 2,
    roundId: 5,
    splitVersion: 1,
    lines: Array.from({ length: lineCount }, (_, index) => ({ address: payee(index), did: `did:me:p${index}`, amount: String(index + 1), note_hash: hex(index) })),
  });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}

test("a version 2 round stores only its version 2 tree and serves claims whose proofs carry the sums", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  playStory(chain);
  chain.idle(2);
  try {
    for (;;) {
      const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
      if (report.caughtUp) break;
    }
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height) });
    const path = `/rounds/${MERKLE_V2_ROUND}/tree`;
    const post = async (body: unknown, expected: number): Promise<Record<string, any>> => {
      const response = await app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
      const answer = (await response.json()) as Record<string, any>;
      assert.equal(response.status, expected, JSON.stringify(answer).slice(0, 300));
      return answer;
    };
    const v2Tree = merkleV2StoryTree();
    // The same lines as a version 1 tree: another root, and the wrong version for this round.
    const asV1 = buildMerkleTree({ roundId: MERKLE_V2_ROUND, splitVersion: 1, lines: v2Tree.lines });
    assert.ok(asV1.ok);
    if (!asV1.ok) return;
    const wrong = await post(treeDocument(asV1.value), 409);
    assert.equal(wrong["error"].code, "TREE_MISMATCH");
    // A version 1 document stating round 4's version 2 root: refused for its version before any rebuild.
    assert.match((await post({ ...treeDocument(asV1.value), root: v2Tree.rootHex }, 409))["error"].message, /merkle-tree\/v2, the version round 4 sealed/);
    assert.equal((await post(treeDocument(v2Tree), 201))["stored"], true);
    const stored = await sql`SELECT tree_version, length(nodes) AS bytes FROM indexer.round_tree WHERE round_id = ${MERKLE_V2_ROUND}`;
    assert.deepEqual(stored.map((row) => [row["tree_version"], row["bytes"]]), [[2, (3 + 2 + 1) * 48]]);
    const round = { id: MERKLE_V2_ROUND, split_version: 1, root: v2Tree.rootHex, line_count: 3, total: v2Tree.total.toString(), tree_version: 2 };
    for (const index of [0, 1, 2]) {
      const response = await app.request(`/rounds/${MERKLE_V2_ROUND}/claims/${v2Tree.lines[index]?.address}`);
      const answer = (await response.json()) as { claim: ClaimInput; state: string };
      assert.equal(response.status, 200);
      assert.deepEqual(answer.claim, claimInput(v2Tree, index));
      assert.ok(verifyClaimForRound(answer.claim, round));
      assert.equal(answer.state, "paid");
    }
    // The round as served: its tree version, top hash, rule and contributions.
    const view = (await (await app.request(`/rounds/${MERKLE_V2_ROUND}`)).json()) as { round: Record<string, any> };
    assert.equal(view.round["treeVersion"], 2);
    assert.equal(view.round["topHash"], v2Tree.topHex);
    assert.equal(view.round["returnRule"], "pro_rata");
    assert.deepEqual(
      (view.round["contributions"] as Record<string, unknown>[]).map((c) => [c["funder"], c["amount"], c["returned"], c["returnedTo"]]).sort(),
      [
        [ACTORS.creator, "5000", "625", ACTORS.refundTo],
        [ACTORS.payer, "3000", "375", ACTORS.payer],
      ].sort(),
    );
  } finally {
    await sql.end();
  }
});

test("a Merkle round's tree is stored only when it rebuilds to the sealed round, once, and served with each address's claim", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  const at = playStory(chain);
  chain.idle(2);
  try {
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height) });
    const send = async (path: string, body: string, expected: number, headers: Record<string, string> = {}): Promise<Record<string, any>> => {
      const response = await app.request(path, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
      const answer = (await response.json()) as Record<string, any>;
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(answer).slice(0, 300)}`);
      return answer;
    };
    const get = async (path: string, expected = 200): Promise<Record<string, any>> => {
      const response = await app.request(path);
      const answer = (await response.json()) as Record<string, any>;
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(answer).slice(0, 300)}`);
      return answer;
    };
    const path = `/rounds/${MERKLE_ROUND}/tree`;
    const sealed = merkleStoryTree(2);
    const good = JSON.stringify(treeDocument(sealed));

    // Indexed up to the second propose_split: version 1's root is cleared and version 2 is not sealed yet.
    const upTo = (height: number) => runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: height - 100, confirmations: 1 });
    await upTo(at["merkleSealedOnce"] as number);
    assert.equal((await get(`/rounds/${MERKLE_ROUND}`))["round"].root, merkleStoryTree(1).rootHex);
    assert.equal((await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1, confirmations: 1 })).toHeight, at["merkleReproposed"]);
    assert.equal((await get(`/rounds/${MERKLE_ROUND}`))["round"].root, null);
    assert.equal((await send(path, good, 409))["error"].code, "ROUND_NOT_SEALED");
    assert.equal((await send(path, JSON.stringify(treeDocument(merkleStoryTree(1))), 409))["error"].code, "ROUND_NOT_SEALED");
    assert.equal((await get(path, 404))["error"].code, "TREE_NOT_FOUND");

    for (;;) {
      const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
      if (report.caughtUp) break;
    }
    // Not a Merkle round, no such round.
    assert.equal((await send("/rounds/1/tree", good, 409))["error"].code, "ROUND_NOT_MERKLE");
    assert.equal((await send("/rounds/9/tree", good, 404))["error"].code, "ROUND_NOT_FOUND");
    // Too large: by the declared size, and by the bytes of a body that declares none.
    assert.equal((await send(path, good, 413, { "content-length": String(MAX_TREE_BYTES + 1) }))["error"].code, "TREE_TOO_LARGE");
    assert.equal((await send(path, " ".repeat(MAX_TREE_BYTES + 1), 413))["error"].code, "TREE_TOO_LARGE");
    // Not a document.
    assert.equal((await send(path, "{", 400))["error"].code, "TREE_INVALID");
    assert.equal((await send(path, JSON.stringify({ ...treeDocument(sealed), v: "other" }), 400))["error"].code, "TREE_INVALID");
    // Another split version's tree, a wrong root, a wrong total.
    const earlier = await send(path, JSON.stringify(treeDocument(merkleStoryTree(1))), 409);
    assert.equal(earlier["error"].code, "TREE_MISMATCH");
    assert.match(earlier["error"].message, /split_version is 1; round 3 sealed 2/);
    assert.match((await send(path, JSON.stringify({ ...treeDocument(sealed), root: "ab".repeat(32) }), 409))["error"].message, /root/);
    assert.match((await send(path, JSON.stringify({ ...treeDocument(sealed), total: "999" }), 409))["error"].message, /total/);
    // A tampered line (same total, another payee) does not rebuild to the stated root.
    const tampered = treeDocument(sealed);
    const swapped = { ...tampered, lines: tampered.lines.map((line, index) => (index === 1 ? { ...line, address: ACTORS.owner } : line)) };
    assert.match((await send(path, JSON.stringify(swapped), 400))["error"].message, /root does not match its lines/);
    assert.equal((await get(path, 404))["error"].code, "TREE_NOT_FOUND");

    // The sealed tree is stored once.
    assert.deepEqual(await send(path, good, 201), { stored: true, round_id: MERKLE_ROUND, split_version: 2, root: sealed.rootHex, line_count: 4 });
    assert.deepEqual(await send(path, good, 200), { stored: false, round_id: MERKLE_ROUND, split_version: 2, root: sealed.rootHex, line_count: 4 });
    // A tampered repost is refused without a rebuild; extra fields leave the same tree, which is already stored.
    assert.match((await send(path, JSON.stringify(swapped), 400))["error"].message, /lines differ from the tree stored for this sealed root/);
    const extra = { ...treeDocument(sealed), comment: "x", lines: treeDocument(sealed).lines.map((line) => ({ ...line, label: "y" })) };
    assert.equal((await send(path, JSON.stringify(extra), 200))["stored"], false);
    assert.equal((await sql`SELECT count(*)::int AS n FROM indexer.round_tree`)[0]?.["n"], 1);
    assert.equal((await sql`SELECT count(*)::int AS n FROM indexer.round_tree_leaf`)[0]?.["n"], 4);

    // Served as the canonical document, extra fields never stored.
    assert.deepEqual(await get(path), treeDocument(sealed));
    // Claims: leaf 0 paid, leaf 1 skipped (kyc, after no_id), leaf 3 pending; each with the proof the contract checks.
    const claim = async (index: number) => get(`/rounds/${MERKLE_ROUND}/claims/${sealed.lines[index]?.address}`);
    const expected = (index: number, state: string, reason: string | null) => ({
      round_id: MERKLE_ROUND,
      split_version: 2,
      root: sealed.rootHex,
      line_count: 4,
      index,
      claim: claimInput(sealed, index),
      state,
      reason,
    });
    assert.deepEqual(await claim(0), expected(0, "paid", null));
    assert.deepEqual(await claim(1), expected(1, "skipped", "kyc"));
    assert.deepEqual(await claim(2), expected(2, "paid", null));
    assert.deepEqual(await claim(3), expected(3, "pending", null));
    assert.equal((await get(`/rounds/${MERKLE_ROUND}/claims/${ACTORS.owner}`, 404))["error"].code, "LEAF_NOT_FOUND");
    assert.equal((await get(`/rounds/${MERKLE_ROUND}/claims/not-an-address`, 400))["error"].code, "ADDRESS_INVALID");
    assert.equal((await get(`/rounds/1/claims/${ACTORS.owner}`, 404))["error"].code, "TREE_NOT_FOUND");
    assert.equal((await get("/rounds/1/tree", 404))["error"].code, "TREE_NOT_FOUND");

    // A refold from the log keeps the stored tree: it is not a projection.
    await rebuild(sql);
    assert.deepEqual(await get(path), treeDocument(sealed));
    assert.equal((await claim(3))["state"], "pending");
  } finally {
    await sql.end();
  }
});

test("receipts by payee list lines-mode lines and Merkle leaves across rounds: paid and skipped with their transactions, and waiting leaves of a stored tree", { skip }, async () => {
  const sql = await freshDatabase();
  const chain = new FakeChain(100);
  playStory(chain);
  chain.idle(2);
  try {
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height) });
    const get = async (path: string, expected = 200): Promise<Record<string, any>> => {
      const response = await app.request(path);
      const answer = (await response.json()) as Record<string, any>;
      assert.equal(response.status, expected, `${path}: ${JSON.stringify(answer).slice(0, 300)}`);
      return answer;
    };
    for (;;) {
      const report = await runTick({ sql, source: chain, state: chain, contracts: CONTRACTS }, { startHeight: 101, chunkHeights: 1000, confirmations: 1 });
      if (report.caughtUp) break;
    }
    const receipts = async (address: string, query = "") => (await get(`/payees/${address}/receipts${query}`))["receipts"] as Record<string, any>[];
    const brief = (r: Record<string, any>) => [r["roundId"], r["mode"], r["status"], r["index"], r["amount"], r["state"], r["skipReason"]];
    const [first, second, third] = ACTORS.payees as unknown as [string, string, string];
    const sealed = merkleStoryTree(2);

    // Newest round first: the Merkle round's processed leaves (from the claim events), then the lines-mode round's lines.
    assert.deepEqual((await receipts(first)).map(brief), [
      [MERKLE_ROUND, "merkle", "approved", 0, sealed.lines[0]?.amount, "paid", null],
      [1, "lines", "closed", 0, "1000", "paid", null],
    ]);
    assert.deepEqual((await receipts(second)).map(brief), [
      [MERKLE_ROUND, "merkle", "approved", 1, sealed.lines[1]?.amount, "skipped", "kyc"],
      [1, "lines", "closed", 1, "2000", "skipped", "kyc"],
    ]);
    // Every paid or skipped line names the transaction that paid it or last skipped it, with its explorer link.
    for (const receipt of [...(await receipts(first)), ...(await receipts(second)), ...(await receipts(third))]) {
      assert.match(receipt["provenance"]?.txHash ?? "", /^[0-9A-F]{64}$/i);
      assert.match(receipt["provenance"]?.explorer ?? "", /\/transactions\//);
      assert.equal(typeof receipt["payBy"], "number");
      assert.equal(receipt["denom"], "umec");
    }
    const payouts = (await get(`/rounds/${MERKLE_ROUND}/payouts`))["payouts"] as Record<string, any>[];
    assert.equal((await receipts(first))[0]?.["provenance"].txHash, payouts.find((p) => p["address"] === first)?.["provenance"].txHash);
    assert.equal((await receipts(second))[0]?.["skipCount"], 2);

    // The fourth payee's leaf is not processed: unknown until the tree is stored, then waiting, with no transaction.
    assert.deepEqual((await receipts(ACTORS.payee3)).map(brief), [[1, "lines", "closed", 3, "4000", "paid", null]]);
    const stored = await app.request(`/rounds/${MERKLE_ROUND}/tree`, { method: "POST", body: JSON.stringify(treeDocument(sealed)), headers: { "content-type": "application/json" } });
    assert.equal(stored.status, 201);
    const withTree = await receipts(ACTORS.payee3);
    assert.deepEqual(withTree.map(brief), [
      [MERKLE_ROUND, "merkle", "approved", 3, sealed.lines[3]?.amount, "pending", null],
      [1, "lines", "closed", 3, "4000", "paid", null],
    ]);
    assert.equal(withTree[0]?.["provenance"], null);
    // A processed leaf is listed once, from its outcome, even with the tree stored.
    assert.deepEqual((await receipts(first)).map((r) => r["state"]), ["paid", "paid"]);

    // Paging: one at a time, in the same order, and the cursor ends.
    const one = await get(`/payees/${ACTORS.payee3}/receipts?limit=1`);
    assert.equal(one["receipts"].length, 1);
    assert.equal(one["receipts"][0].roundId, MERKLE_ROUND);
    const two = await get(`/payees/${ACTORS.payee3}/receipts?limit=1&cursor=${one["nextCursor"]}`);
    assert.deepEqual(two["receipts"].map(brief), [[1, "lines", "closed", 3, "4000", "paid", null]]);
    assert.equal(two["nextCursor"], null);

    // Nobody named, a bad address, a bad cursor.
    assert.deepEqual(await receipts(ACTORS.owner), []);
    assert.equal((await get("/payees/not-an-address/receipts", 400))["error"].code, "ADDRESS_INVALID");
    assert.equal((await get(`/payees/${first}/receipts?cursor=${Buffer.from("v2|k|x", "utf8").toString("base64url")}`, 400))["error"].code, "CURSOR_INVALID");

    // A refold from the log keeps the same receipts.
    await rebuild(sql);
    assert.deepEqual((await receipts(ACTORS.payee3)).map(brief), withTree.map(brief));
  } finally {
    await sql.end();
  }
});
