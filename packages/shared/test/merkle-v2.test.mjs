import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildMerkleTree,
  bytesToHexLower,
  claimBatches,
  claimInput,
  hexToBytes,
  merkleDepth,
  merkleEmptyV2,
  merkleLeafBytes,
  merkleLeafHash,
  merkleNodeV2,
  merkleProof,
  merkleRootV2,
  merkleValueBytes,
  preferredTreeVersion,
  readMerkleValue,
  readTreeDocument,
  roundTreeVersion,
  sealTreeMessage,
  supportedTreeVersions,
  toBech32,
  treeDocument,
  treeMatchesRound,
  treeSplitBytesText,
  treeSplitHashHex,
  verifyClaimForRound,
  verifyMerkleProofV2,
} from "../dist/index.js";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const golden = read("../../../contracts/packages/tab-merkle/golden/merkle-v2.json");
const independent = read("../../../contracts/packages/tab-merkle/tests/independent_vectors_v2.json");

const bytes = (hex) => hexToBytes(hex);
const unwrap = (result) => {
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  return result.value;
};
const value = (json) => ({ hash: bytes(json.hash_hex), sum: BigInt(json.sum) });

test("the padding value, a node and the overflow case match the Rust vectors", () => {
  const empty = merkleEmptyV2();
  assert.equal(bytesToHexLower(empty.hash), golden.empty.hash_hex);
  assert.equal(bytesToHexLower(merkleValueBytes(empty)), golden.empty.value_hex);
  const { left, right, node } = golden.node_example;
  const built = merkleNodeV2(value(left), value(right));
  assert.equal(bytesToHexLower(built.hash), node.hash_hex);
  assert.equal(built.sum.toString(), node.sum);
  assert.deepEqual(readMerkleValue(bytes(node.value_hex)), { hash: bytes(node.hash_hex), sum: BigInt(node.sum) });
  assert.equal(readMerkleValue(bytes(node.hash_hex)), undefined, "32 bytes are not a value");
  assert.equal(merkleNodeV2(value(golden.overflow_example.left), value(golden.overflow_example.right)), undefined);
});

test("every version 2 leaf vector has the same 153 bytes and hash", () => {
  for (const leaf of golden.leaves) {
    const args = [BigInt(leaf.round_id), BigInt(leaf.split_version), Number(leaf.index), leaf.line, 2];
    const raw = unwrap(merkleLeafBytes(...args));
    assert.equal(raw.length, 153, leaf.name);
    assert.equal(bytesToHexLower(raw), leaf.leaf_bytes_hex, leaf.name);
    assert.equal(bytesToHexLower(unwrap(merkleLeafHash(...args))), leaf.leaf.hash_hex, leaf.name);
    assert.notEqual(bytesToHexLower(unwrap(merkleLeafHash(...args.slice(0, 4)))), leaf.leaf.hash_hex, "version 1 differs");
  }
});

test("every version 2 tree vector has the same top, root, proofs and split hash", () => {
  for (const vector of golden.trees) {
    const tree = unwrap(
      buildMerkleTree({ roundId: BigInt(vector.round_id), splitVersion: BigInt(vector.split_version), lines: vector.lines, version: 2 }),
    );
    const count = Number(vector.line_count);
    assert.equal(tree.version, 2);
    assert.equal(merkleDepth(count), Number(vector.depth));
    assert.deepEqual(
      tree.levels[0].map((hash, i) => bytesToHexLower(merkleValueBytes({ hash, sum: tree.sums[0][i] }))),
      vector.leaf_values_hex,
    );
    assert.equal(tree.topHex, vector.top.hash_hex);
    assert.equal(tree.total.toString(), vector.total);
    assert.equal(tree.rootHex, vector.root_hex);
    assert.equal(bytesToHexLower(merkleRootV2(bytes(vector.top.hash_hex), BigInt(vector.total))), vector.root_hex);
    for (let index = 0; index < count; index += 1) {
      assert.deepEqual(merkleProof(tree, index), vector.proofs_hex[index], `${count}/${index}`);
    }
    assert.equal(treeSplitBytesText(tree.roundId, tree.splitVersion, tree.rootHex, count, tree.total, 2), vector.tree_split_bytes_text);
    assert.equal(tree.splitHashHex, vector.tree_split_hash_hex);
    assert.equal(treeSplitHashHex(tree.roundId, tree.splitVersion, tree.rootHex, count, tree.total, 2), vector.tree_split_hash_hex);
  }
});

test("the independent version 2 vectors match", () => {
  assert.equal(bytesToHexLower(merkleValueBytes(merkleEmptyV2())), independent.empty);
  const asLine = (v) => ({ address: v.address, did: v.did, amount: v.amount, note_hash: v.note });
  for (const v of independent.leaves) {
    const args = [BigInt(v.round_id), BigInt(v.split_version), Number(v.index), asLine(v), 2];
    assert.equal(bytesToHexLower(unwrap(merkleLeafBytes(...args))), v.bytes, v.name);
    assert.equal(bytesToHexLower(unwrap(merkleLeafHash(...args))), v.hash, v.name);
  }
  for (const v of independent.trees) {
    const tree = unwrap(
      buildMerkleTree({ roundId: BigInt(v.round_id), splitVersion: BigInt(v.split_version), lines: v.lines.map(asLine), version: 2 }),
    );
    const count = Number(v.count);
    assert.equal(tree.topHex, v.top, `${count}`);
    assert.equal(tree.rootHex, v.root, `${count}`);
    assert.equal(tree.splitHashHex, v.split_hash, `${count}`);
    assert.deepEqual(merkleProof(tree, count - 1), v.last_proof, `${count}`);
  }
});

/** A distinct 20-byte account per `i`. */
const address = (i) => toBech32("me", Uint8Array.from({ length: 20 }, (_, k) => (k < 4 ? (i >>> (8 * (3 - k))) & 0xff : k * 7)));
const lines = (count, amount = (i) => String(1_000 + i)) =>
  Array.from({ length: count }, (_, i) => ({
    address: address(i),
    did: `2612${String(i).padStart(8, "0")}`,
    amount: amount(i),
    note_hash: (i % 251).toString(16).padStart(2, "0").repeat(32),
  }));

test("version 2 proofs verify against the root and total, and a forged sum never does", () => {
  for (const count of [1, 2, 3, 7, 33, 257]) {
    const tree = unwrap(buildMerkleTree({ roundId: 9n, splitVersion: 1n, lines: lines(count), version: 2 }));
    for (const index of [0, Math.floor(count / 2), count - 1]) {
      const leaf = { hash: tree.levels[0][index], sum: BigInt(tree.lines[index].amount) };
      const proof = merkleProof(tree, index).map((hex) => readMerkleValue(bytes(hex)));
      assert.ok(verifyMerkleProofV2(tree.root, tree.total, count, leaf, index, proof), `${count}/${index}`);
      assert.ok(!verifyMerkleProofV2(tree.root, tree.total + 1n, count, leaf, index, proof));
      assert.ok(!verifyMerkleProofV2(tree.root, tree.total, count, { ...leaf, sum: leaf.sum + 1n }, index, proof));
      assert.ok(!verifyMerkleProofV2(tree.root, tree.total, count, leaf, count, proof));
      if (proof.length > 0) {
        assert.ok(!verifyMerkleProofV2(tree.root, tree.total, count, leaf, index, proof.slice(1)));
      }
      // Move the sibling's amount onto this leaf (padding has none to move).
      if (proof.length > 0 && proof[0].sum > 0n) {
        const shifted = proof.map((p, k) => (k === 0 ? { ...p, sum: 0n } : p));
        assert.ok(!verifyMerkleProofV2(tree.root, tree.total, count, { ...leaf, sum: leaf.sum + proof[0].sum }, index, shifted));
      }
    }
  }
});

test("a version 2 document round-trips, names its version and matches only its own round", () => {
  const tree = unwrap(buildMerkleTree({ roundId: 4, splitVersion: 2, lines: lines(40), version: 2 }));
  const doc = treeDocument(tree);
  assert.equal(doc.v, "tab-on-me/merkle-tree/v2");
  const back = unwrap(readTreeDocument(JSON.parse(JSON.stringify(doc))));
  assert.equal(back.version, 2);
  assert.equal(back.rootHex, tree.rootHex);
  assert.equal(back.topHex, tree.topHex);
  // The same lines read as version 1 make another root: the document's own `v` decides.
  assert.equal(readTreeDocument({ ...doc, v: "tab-on-me/merkle-tree/v1" }).ok, false);
  assert.equal(readTreeDocument({ ...doc, v: "tab-on-me/merkle-tree/v3" }).ok, false);
  assert.equal(readTreeDocument({ ...doc, total: (tree.total + 1n).toString() }).ok, false);
  const round = { id: 4, split_version: 2, root: tree.rootHex, line_count: 40, total: tree.total.toString(), tree_version: 2 };
  assert.ok(treeMatchesRound(tree, round));
  assert.ok(!treeMatchesRound(tree, { ...round, tree_version: 1 }), "a version 1 round");
  assert.ok(!treeMatchesRound(tree, { ...round, tree_version: undefined }), "a round sealed before 0.4.0 is version 1");
  assert.ok(!treeMatchesRound(tree, { ...round, tree_version: 3 }), "an unknown version");
  const v1 = unwrap(buildMerkleTree({ roundId: 4, splitVersion: 2, lines: lines(40) }));
  const { tree_version: _, ...before } = round;
  assert.ok(treeMatchesRound(v1, { ...before, root: v1.rootHex }), "absent tree_version is 1");
  assert.ok(treeMatchesRound(v1, { ...round, root: v1.rootHex, tree_version: null }));
  assert.ok(!treeMatchesRound(v1, { ...round, root: v1.rootHex, tree_version: 2 }));
});

test("claims verify against their round's own version and never across", () => {
  const two = unwrap(buildMerkleTree({ roundId: 5, splitVersion: 1, lines: lines(9), version: 2 }));
  const one = unwrap(buildMerkleTree({ roundId: 5, splitVersion: 1, lines: lines(9) }));
  const round2 = { id: 5, split_version: 1, root: two.rootHex, line_count: 9, total: two.total.toString(), tree_version: 2 };
  const round1 = { id: 5, split_version: 1, root: one.rootHex, line_count: 9, total: one.total.toString() };
  for (let index = 0; index < 9; index += 1) {
    assert.ok(verifyClaimForRound(claimInput(two, index), round2), `v2 ${index}`);
    assert.ok(verifyClaimForRound(claimInput(one, index), round1), `v1 ${index}`);
    assert.ok(!verifyClaimForRound(claimInput(one, index), round2), "a version 1 claim on a version 2 round");
    assert.ok(!verifyClaimForRound(claimInput(two, index), round1), "a version 2 claim on a version 1 round");
    assert.ok(!verifyClaimForRound({ ...claimInput(two, index), amount: "1" }, round2));
  }
  assert.ok(!verifyClaimForRound(claimInput(two, 0), { ...round2, total: "1" }));
  assert.ok(!verifyClaimForRound(claimInput(two, 0), { ...round2, tree_version: 7 }));
  assert.deepEqual(claimBatches(two, [0, 1, 2]).map((batch) => batch.length), [3]);
  assert.equal(claimInput(two, 0).proof[0].length, 96, "48-byte values");
  assert.equal(claimInput(one, 0).proof[0].length, 64, "32-byte hashes");
});

test("seal messages, the config's versions and a round's version", () => {
  const two = unwrap(buildMerkleTree({ roundId: 6, splitVersion: 3, lines: lines(3), version: 2 }));
  const one = unwrap(buildMerkleTree({ roundId: 6, splitVersion: 3, lines: lines(3) }));
  assert.deepEqual(sealTreeMessage(one), { seal_tree: { round_id: 6, root: one.rootHex, line_count: 3, total: "3003" } });
  assert.deepEqual(sealTreeMessage(two), {
    seal_tree: { round_id: 6, root: two.rootHex, line_count: 3, total: "3003", tree_version: 2, top_hash: two.topHex },
  });
  assert.deepEqual(supportedTreeVersions({ max_chunk: 100 }), [1], "tab-rounds 0.3.0");
  assert.deepEqual(supportedTreeVersions({ max_chunk: 100, max_funders: null }), [1], "max_funders never decides it");
  assert.deepEqual(supportedTreeVersions({ max_chunk: 100, tree_versions: [1, 2], max_funders: 50 }), [1, 2]);
  assert.deepEqual(supportedTreeVersions({ tree_versions: [2, 9, 1, 2] }), [1, 2]);
  assert.deepEqual(supportedTreeVersions(null), [1]);
  assert.equal(preferredTreeVersion({ max_chunk: 100 }), 1);
  assert.equal(preferredTreeVersion({ tree_versions: [1, 2] }), 2);
  assert.equal(roundTreeVersion({}), 1);
  assert.equal(roundTreeVersion({ tree_version: null }), 1);
  assert.equal(roundTreeVersion({ tree_version: 2 }), 2);
  assert.equal(roundTreeVersion({ tree_version: 3 }), undefined);
  assert.equal(buildMerkleTree({ roundId: 1, splitVersion: 1, lines: lines(1), version: 3 }).ok, false);
});

test("a one-line version 2 tree has its leaf as top and an empty proof", () => {
  const tree = unwrap(buildMerkleTree({ roundId: 2, splitVersion: 1, lines: lines(1), version: 2 }));
  assert.equal(tree.topHex, bytesToHexLower(tree.levels[0][0]));
  assert.deepEqual(merkleProof(tree, 0), []);
  const round = { id: 2, split_version: 1, root: tree.rootHex, line_count: 1, total: "1000", tree_version: 2 };
  assert.ok(verifyClaimForRound(claimInput(tree, 0), round));
});

test("the mainnet round 1 tree, published with the app, still rebuilds to its sealed root and split hash", () => {
  const doc = read("../../../apps/app/public/trees/mainnet/rounds/1/tree");
  const tree = unwrap(readTreeDocument(doc));
  assert.equal(tree.version, 1);
  assert.equal(tree.rootHex, "a4f626a3561c3ce6bb3fa58b977a7950b226dfe34f745913bc5582e2a2e7bf30");
  // As the round stood on chain (deploy/records/snapshots/mainnet-2026-12-15.json), with no tree_version.
  const round = {
    id: 1,
    split_version: 1,
    root: "a4f626a3561c3ce6bb3fa58b977a7950b226dfe34f745913bc5582e2a2e7bf30",
    line_count: 2,
    total: "200000",
    split_hash: "24ae7ab852051b69eb66119133b3b1a936539857dadec6efb5e797f5ffd8e3cb",
  };
  assert.ok(treeMatchesRound(tree, round));
  assert.equal(tree.splitHashHex, round.split_hash);
  assert.deepEqual(JSON.parse(JSON.stringify(treeDocument(tree))), doc, "it publishes back byte for byte");
  for (let index = 0; index < 2; index += 1) assert.ok(verifyClaimForRound(claimInput(tree, index), round));
});
