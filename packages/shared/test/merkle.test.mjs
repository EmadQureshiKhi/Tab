import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildMerkleTree,
  bytesToHexLower,
  claimBatches,
  claimInput,
  hexToBytes,
  leafIndicesOf,
  MAX_TREE_LINES,
  merkleDepth,
  merkleEmptyHash,
  merkleLeafBytes,
  merkleLeafHash,
  merkleNodeHash,
  merkleProof,
  readTreeDocument,
  toBech32,
  treeDocument,
  treeMatchesRound,
  treeSplitBytesText,
  treeSplitHashHex,
  verifyMerkleProof,
} from "../dist/index.js";

const golden = JSON.parse(
  readFileSync(new URL("../../../contracts/packages/tab-merkle/golden/merkle.json", import.meta.url), "utf8"),
);

const bytes = (hex) => hexToBytes(hex);
const unwrap = (result) => {
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  return result.value;
};

test("the padding and node hashes match the Rust vectors", () => {
  assert.equal(bytesToHexLower(merkleEmptyHash()), golden.empty_hash_hex);
  const { left_hex, right_hex, node_hash_hex } = golden.node_example;
  assert.equal(bytesToHexLower(merkleNodeHash(bytes(left_hex), bytes(right_hex))), node_hash_hex);
});

test("every leaf vector has the same 153 bytes and hash", () => {
  for (const leaf of golden.leaves) {
    const args = [BigInt(leaf.round_id), BigInt(leaf.split_version), Number(leaf.index), leaf.line];
    const raw = unwrap(merkleLeafBytes(...args));
    assert.equal(raw.length, 153, leaf.name);
    assert.equal(bytesToHexLower(raw), leaf.leaf_bytes_hex, leaf.name);
    assert.equal(bytesToHexLower(unwrap(merkleLeafHash(...args))), leaf.leaf_hash_hex, leaf.name);
  }
});

test("every tree vector has the same leaves, root, proofs and split hash", () => {
  for (const vector of golden.trees) {
    const tree = unwrap(
      buildMerkleTree({ roundId: BigInt(vector.round_id), splitVersion: BigInt(vector.split_version), lines: vector.lines }),
    );
    const count = Number(vector.line_count);
    assert.equal(tree.lineCount, count);
    assert.equal(merkleDepth(count), Number(vector.depth));
    assert.deepEqual(tree.levels[0].map(bytesToHexLower), vector.leaf_hashes_hex);
    assert.equal(tree.rootHex, vector.root_hex);
    assert.equal(tree.total.toString(), vector.total);
    for (let index = 0; index < count; index += 1) {
      assert.deepEqual(merkleProof(tree, index), vector.proofs_hex[index], `${count}/${index}`);
    }
    assert.equal(
      treeSplitBytesText(tree.roundId, tree.splitVersion, tree.rootHex, count, tree.total),
      vector.tree_split_bytes_text,
    );
    assert.equal(tree.splitHashHex, vector.tree_split_hash_hex);
    assert.equal(treeSplitHashHex(tree.roundId, tree.splitVersion, tree.rootHex, count, tree.total), vector.tree_split_hash_hex);
  }
});

test("depth is the ceiling of log2", () => {
  for (const [count, depth] of [[0, 0], [1, 0], [2, 1], [3, 2], [4, 2], [5, 3], [5000, 13], [MAX_TREE_LINES, 16]]) {
    assert.equal(merkleDepth(count), depth, String(count));
  }
});

/** A seeded generator, so a failure reproduces. */
function lcg(seed) {
  let state = BigInt(seed);
  return (n) => {
    state = (state * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    return Number((state >> 33n) % BigInt(n));
  };
}

/** A distinct 20-byte account per `i`: its first four bytes are `i`, big-endian. */
const address = (i) => toBech32("me", Uint8Array.from({ length: 20 }, (_, k) => (k < 4 ? (i >>> (8 * (3 - k))) & 0xff : k * 7)));
const note = (i) => (i % 251).toString(16).padStart(2, "0").repeat(32);

function randomLines(count, below) {
  return Array.from({ length: count }, (_, i) => ({
    address: address(i),
    did: `2612${String(i).padStart(8, "0")}`,
    amount: String(1 + below(1_000_000)),
    note_hash: note(i),
  }));
}

test("random trees of 1 to 5,000 leaves verify every honest proof and no tampered one", () => {
  const below = lcg(2026);
  const sizes = [1, 2, 3, 7, 8, 9, 256, 257, 4096, 4097, 5000, ...Array.from({ length: 8 }, () => 1 + below(5000))];
  for (const count of sizes) {
    const lines = randomLines(count, below);
    const tree = unwrap(buildMerkleTree({ roundId: 9n, splitVersion: 1n, lines }));
    for (let k = 0; k < 30; k += 1) {
      const index = below(count);
      const leaf = tree.levels[0][index];
      const proof = merkleProof(tree, index).map((hex) => bytes(hex));
      assert.ok(verifyMerkleProof(tree.root, count, leaf, index, proof), `${count}/${index}`);
      if (proof.length > 0) {
        const tampered = proof.map((h) => Uint8Array.from(h));
        tampered[below(proof.length)][below(32)] ^= 1 << below(8);
        assert.ok(!verifyMerkleProof(tree.root, count, leaf, index, tampered));
        assert.ok(!verifyMerkleProof(tree.root, count, leaf, (index + 1 + below(count - 1)) % count, proof));
        assert.ok(!verifyMerkleProof(tree.root, count, leaf, index, proof.slice(1)));
      }
      assert.ok(!verifyMerkleProof(tree.root, count, leaf, count, proof));
      const forged = unwrap(merkleLeafHash(9n, 1n, index, { ...lines[index], amount: String(BigInt(lines[index].amount) + 1n) }));
      assert.ok(!verifyMerkleProof(tree.root, count, forged, index, proof));
    }
  }
});

test("the builder refuses what the contract or approvers must refuse", () => {
  const lines = randomLines(3, lcg(1));
  const build = (changed) => buildMerkleTree({ roundId: 1n, splitVersion: 1n, lines: changed });
  assert.equal(build([]).ok, false);
  assert.equal(build([...lines, { ...lines[0], did: "other" }]).ok, false, "address twice");
  assert.equal(build([...lines, { ...lines[0], address: address(99) }]).ok, false, "DID twice");
  assert.equal(build([{ ...lines[0], amount: "0" }]).ok, false, "zero");
  assert.equal(build([{ ...lines[0], amount: "1.5" }]).ok, false, "fraction");
  assert.equal(build([{ ...lines[0], amount: (2n ** 128n).toString() }]).ok, false, "past u128");
  assert.equal(build([{ ...lines[0], note_hash: "AB".repeat(32) }]).ok, false, "upper-case note");
  assert.equal(build([{ ...lines[0], did: " " }]).ok, false, "blank DID");
  assert.equal(build([{ ...lines[0], did: "x".repeat(129) }]).ok, false, "long DID");
  assert.equal(build([{ ...lines[0], address: "cosmos1abc" }]).ok, false, "not me1");
  assert.equal(
    build([
      { ...lines[0], amount: (2n ** 127n).toString() },
      { ...lines[1], amount: (2n ** 127n).toString() },
    ]).ok,
    false,
    "total past u128",
  );
});

test("documents round-trip and refuse a mismatch; claims batch by fifty", () => {
  const lines = randomLines(120, lcg(7));
  const tree = unwrap(buildMerkleTree({ roundId: 4, splitVersion: 2, lines }));
  const doc = treeDocument(tree);
  const read = unwrap(readTreeDocument(JSON.parse(JSON.stringify(doc))));
  assert.equal(read.rootHex, tree.rootHex);
  assert.equal(readTreeDocument({ ...doc, total: "1" }).ok, false);
  assert.equal(readTreeDocument({ ...doc, root: "00".repeat(32) }).ok, false);
  assert.equal(readTreeDocument({ ...doc, line_count: 119 }).ok, false);
  assert.equal(readTreeDocument({ ...doc, lines: doc.lines.slice(1) }).ok, false);
  const round = { id: 4, split_version: 2, root: tree.rootHex, line_count: 120, total: tree.total.toString() };
  assert.ok(treeMatchesRound(tree, round));
  assert.ok(!treeMatchesRound(tree, { ...round, split_version: 3 }));
  assert.ok(!treeMatchesRound(tree, { ...round, root: null }));

  const claim = claimInput(tree, 7);
  assert.equal(claim.proof.length, merkleDepth(120));
  assert.deepEqual(leafIndicesOf(tree, lines[7].address), [7]);
  assert.equal(claimInput(tree, 120), undefined);
  const batches = claimBatches(tree, Array.from({ length: 120 }, (_, i) => i));
  assert.deepEqual(batches.map((b) => b.length), [50, 50, 20]);
  assert.deepEqual(claimBatches(tree, [1, 2, 3], 500).map((b) => b.length), [3]);
});
