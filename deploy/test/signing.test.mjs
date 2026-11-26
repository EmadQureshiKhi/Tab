// The launch scripts' off-chain signing and hashing against the contracts'
// golden vectors.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toBase64, toHex } from "@cosmjs/encoding";
import { REPO_DIR } from "../lib/networks.mjs";
import { addressOf, claimDigest, consentDigest, merkleLeafBytes, merkleTree, signDigest, treeSplitHash } from "../lib/signing.mjs";

const claims = JSON.parse(readFileSync(`${REPO_DIR}/contracts/packages/tab-types/golden/claims.json`, "utf8"));
const merkle = JSON.parse(readFileSync(`${REPO_DIR}/contracts/packages/tab-merkle/golden/merkle.json`, "utf8"));

test("agent consent digests and signatures match the golden vectors", async () => {
  const key = fromHex(claims.keys.agent.private_key_hex);
  for (const v of claims.add_agent) {
    const digest = consentDigest({ chainId: v.chain_id, book: v.book, ownerDid: v.owner_did });
    assert.equal(toHex(digest), v.digest_hex, v.name);
    if (v.signer_seed === claims.keys.agent.seed) assert.equal(toBase64(await signDigest(digest, key)), v.signature_base64, v.name);
  }
});

test("claim digests and signatures match the golden vectors", async () => {
  const keys = Object.values(claims.keys);
  for (const v of claims.claims) {
    const c = v.claim;
    const digest = claimDigest({
      chainId: c.chain_id,
      book: c.book,
      serviceId: c.service_id,
      agent: c.agent,
      denom: c.denom,
      tool: c.tool,
      units: c.units,
      unitPrice: c.unit_price,
      issuedAt: c.issued_at,
      nonce: c.nonce,
    });
    assert.equal(toHex(digest), v.digest_hex, v.name);
    const key = keys.find((k) => k.seed === v.signer_seed);
    assert.ok(key, `a key for ${v.name}`);
    assert.equal(toBase64(await signDigest(digest, fromHex(key.private_key_hex))), v.signature_base64, v.name);
  }
});

test("addresses are bech32 of RIPEMD-160(SHA-256(compressed key))", () => {
  for (const v of claims.addresses) assert.equal(addressOf(fromHex(v.public_key_hex)), v.address);
});

test("Merkle leaves, roots, proofs and split hashes match the golden vectors", () => {
  for (const v of merkle.leaves) {
    assert.equal(toHex(merkleLeafBytes(v.round_id, v.split_version, Number(v.index), v.line)), v.leaf_bytes_hex, v.name);
  }
  for (const t of merkle.trees) {
    const tree = merkleTree(t.round_id, t.split_version, t.lines);
    assert.equal(toHex(tree.root), t.root_hex, `root of ${t.line_count}`);
    assert.deepEqual(tree.proofs.map((p) => p.map(toHex)), t.proofs_hex, `proofs of ${t.line_count}`);
    assert.equal(tree.total.toString(), t.total);
    const split = treeSplitHash({ roundId: t.round_id, splitVersion: t.split_version, rootHex: t.root_hex, lineCount: t.line_count, total: t.total });
    assert.equal(toHex(split), t.tree_split_hash_hex);
  }
});
