import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  buildMerkleTree,
  bytesToHexLower,
  checkMerkleLine,
  isValidLeafDid,
  merkleEmptyHash,
  merkleLeafBytes,
  merkleLeafHash,
  merkleProof,
  verifyMerkleProof,
  hexToBytes,
} from "../dist/index.js";

// Vectors from a second implementation of the format (Python's hashlib, written
// from contracts/INTERFACES.md alone); the tab-merkle crate checks the same file.
const vectors = JSON.parse(
  readFileSync(new URL("../../../contracts/packages/tab-merkle/tests/independent_vectors.json", import.meta.url), "utf8"),
);

const unwrap = (result) => {
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  return result.value;
};

const asLine = (v) => ({ address: v.address, did: v.did, amount: v.amount, note_hash: v.note });

test("the padding hash matches the independent vectors", () => {
  assert.equal(bytesToHexLower(merkleEmptyHash()), vectors.empty);
});

test("leaves at the integer and length limits match the independent vectors", () => {
  for (const v of vectors.leaves) {
    const args = [BigInt(v.round_id), BigInt(v.split_version), Number(v.index), asLine(v)];
    assert.equal(bytesToHexLower(unwrap(merkleLeafBytes(...args))), v.bytes, v.name);
    assert.equal(bytesToHexLower(unwrap(merkleLeafHash(...args))), v.hash, v.name);
  }
});

test("roots, split hashes and last proofs match the independent vectors", () => {
  for (const v of vectors.trees) {
    const tree = unwrap(buildMerkleTree({ roundId: BigInt(v.round_id), splitVersion: BigInt(v.split_version), lines: v.lines.map(asLine) }));
    const count = Number(v.count);
    assert.equal(tree.rootHex, v.root, `${count}`);
    assert.equal(tree.total.toString(), v.total, `${count}`);
    assert.equal(tree.splitHashHex, v.split_hash, `${count}`);
    const proof = merkleProof(tree, count - 1);
    assert.deepEqual(proof, v.last_proof, `${count}`);
    const leaf = unwrap(merkleLeafHash(tree.roundId, tree.splitVersion, count - 1, tree.lines[count - 1]));
    assert.equal(verifyMerkleProof(tree.root, count, leaf, count - 1, proof.map((h) => hexToBytes(h, 32))), true);
  }
});

test("DIDs the builder takes are DIDs the contract takes", () => {
  // The contract: `did.trim()` not empty, at most 128 bytes, no control characters.
  assert.equal(isValidLeafDid("€".repeat(42) + "ab"), true, "128 bytes");
  assert.equal(isValidLeafDid("€".repeat(43)), false, "129 bytes");
  assert.equal(isValidLeafDid(" "), false, "only a no-break space");
  assert.equal(isValidLeafDid("1\n"), false, "a line break");
  // Stricter than the contract, which is safe: the contract takes a lone BOM, the builder refuses it.
  assert.equal(isValidLeafDid("﻿"), false);
});

// A lone UTF-16 surrogate has no UTF-8 bytes; encoding hashes U+FFFD in its
// place, so distinct DIDs ("26\ud800", "26\udfff", "26\ufffd") would make one
// leaf, and a claim carrying "\ud800" in JSON does not decode on chain. The
// builder refuses such DIDs and compares DIDs by their bytes.
test("a DID with a lone surrogate is refused by the builder", () => {
  const address = (n) => ["me1g920yuxdmqtfxg4w8a0j9sgaazfryr2c4uqhkr", "me1zul6md8facf85ajr6ggnnz5kcuzpn8ex53lk96"][n];
  const line = (did, n = 0) => ({ address: address(n), did, amount: "1", note_hash: "00".repeat(32) });
  for (const did of ["\ud800", "\udfff", "26\ud800", "26\udfff", "\udc00\ud800", "a\ud83d"]) {
    assert.equal(isValidLeafDid(did), false, JSON.stringify(did));
    assert.equal(checkMerkleLine(line(did), 0).ok, false, JSON.stringify(did));
    assert.equal(merkleLeafHash(1n, 1n, 0, line(did)).ok, false, JSON.stringify(did));
  }
  // A well-formed pair is one code point, not a surrogate: still taken.
  assert.equal(isValidLeafDid("26\ud83d\ude00"), true);
  assert.equal(isValidLeafDid("26\ufffd"), true);
  const built = buildMerkleTree({ roundId: 1n, splitVersion: 1n, lines: [line("26\ud800"), line("26\ufffd", 1)] });
  assert.equal(built.ok, false);
  assert.equal(unwrap(buildMerkleTree({ roundId: 1n, splitVersion: 1n, lines: [line("26\ud83d\ude00"), line("26\ufffd", 1)] })).lineCount, 2);
});
