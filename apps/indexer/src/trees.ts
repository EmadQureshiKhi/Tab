/**
 * Published Merkle trees of Merkle-mode payout rounds.
 *
 * The chain holds only a round's root; the leaves travel as a tree document
 * (`TreeDocument` of `@tabai/shared`). The indexer keeps one copy of each
 * tree whose rebuilt root, line count, total and split version equal the
 * round's sealed ones, so the channel authenticates itself: a stored tree is
 * the only tree that round can pay. Readers (the app, the keeper) still check
 * it against the chain round with `treeMatchesRound` before trusting it.
 *
 * Stored per tree: the canonical document (served as is), every node hash in
 * one byte string (a proof is read as 32-byte slices, without rebuilding the
 * tree) and one row per leaf (to find an address's leaf).
 *
 * These rows are not projections: the raw log does not carry the leaves, so a
 * refold keeps them, and a tree is served only while the round's projected
 * split version and root still name it.
 */

import {
  bytesToHexLower,
  hexToBytes,
  merkleDepth,
  merkleEmptyHash,
  merkleLeafHash,
  merkleNodeHash,
  treeDocument,
  verifyMerkleProof,
  type ClaimInput,
  type MerkleTree,
} from "@tabai/shared";

import type { Db, Sql } from "./db.js";

/** The round as the projection holds it, for the tree routes. */
export interface ProjectedRound {
  readonly round_id: number;
  readonly mode: string;
  readonly status: string;
  readonly split_version: number;
  readonly root: string | null;
  readonly line_count: number;
  readonly total: string;
}

export async function projectedRound(sql: Db, roundId: number): Promise<ProjectedRound | undefined> {
  const rows = await sql<ProjectedRound[]>`SELECT round_id, mode, status, split_version, root, line_count, total::text FROM indexer.round
    WHERE round_id = ${roundId}`;
  return rows[0];
}

/** A Merkle round whose current split version is sealed: its root is set (a new split version clears it). */
export const isSealedMerkle = (round: ProjectedRound): round is ProjectedRound & { root: string } => round.mode === "merkle" && round.root !== null;

/** The length of each level, leaves first, root last. */
export function levelLengths(lineCount: number): number[] {
  const lengths = [lineCount];
  while ((lengths[lengths.length - 1] as number) > 1) lengths.push(Math.ceil((lengths[lengths.length - 1] as number) / 2));
  return lengths;
}

/** Every node hash of the tree, level by level from the leaves up. */
export function nodeBytes(tree: MerkleTree): Buffer {
  return Buffer.concat(tree.levels.flatMap((level) => level.map((hash) => Buffer.from(hash))));
}

/**
 * Where each proof hash of leaf `index` sits in {@link nodeBytes}, in node
 * units, or `null` where the sibling is that level's padding.
 */
export function proofSlots(lineCount: number, index: number): (number | null)[] {
  const lengths = levelLengths(lineCount);
  const slots: (number | null)[] = [];
  let start = 0;
  let position = index;
  for (let level = 0; level < merkleDepth(lineCount); level += 1) {
    const length = lengths[level] as number;
    const sibling = position ^ 1;
    slots.push(sibling < length ? start + sibling : null);
    start += length;
    position = Math.floor(position / 2);
  }
  return slots;
}

/** The padding hash at each level, leaves first. */
function emptyHashes(depth: number): Uint8Array[] {
  const out = [merkleEmptyHash()];
  while (out.length < depth) {
    const last = out[out.length - 1] as Uint8Array;
    out.push(merkleNodeHash(last, last));
  }
  return out;
}

const key = (tree: MerkleTree) => ({ roundId: Number(tree.roundId), splitVersion: Number(tree.splitVersion), root: tree.rootHex });

/** Whether this exact tree (round, split version, root) is stored. */
export async function treeStored(sql: Db, roundId: number, splitVersion: number, root: string): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM indexer.round_tree WHERE round_id = ${roundId} AND split_version = ${splitVersion} AND root = ${root}`;
  return rows.length > 0;
}

/** The stored document's JSON text, or `undefined`. */
export async function storedDocumentText(sql: Db, roundId: number, splitVersion: number, root: string): Promise<string | undefined> {
  const rows = await sql<{ document: string }[]>`SELECT document FROM indexer.round_tree
    WHERE round_id = ${roundId} AND split_version = ${splitVersion} AND root = ${root}`;
  return rows[0]?.document;
}

/** The tree's canonical document as stored and served. */
export const documentText = (tree: MerkleTree): string => JSON.stringify(treeDocument(tree));

/**
 * Stores a rebuilt tree, once. Returns `true` when this call stored it and
 * `false` when it was already there. The caller has checked it against the
 * round's sealed root, line count, total and split version.
 */
export async function storeTree(sql: Sql, tree: MerkleTree): Promise<boolean> {
  const { roundId, splitVersion, root } = key(tree);
  return sql.begin(async (tx) => {
    const inserted = await tx`INSERT INTO indexer.round_tree (round_id, split_version, root, line_count, total, document, nodes)
      VALUES (${roundId}, ${splitVersion}, ${root}, ${tree.lineCount}, ${tree.total.toString()}, ${documentText(tree)}, ${nodeBytes(tree)})
      ON CONFLICT DO NOTHING RETURNING 1`;
    if (inserted.length === 0) return false;
    await tx`INSERT INTO indexer.round_tree_leaf (round_id, split_version, root, leaf_index, address, did, amount, note_hash)
      SELECT ${roundId}, ${splitVersion}, ${root}, u.i, u.a, u.d, u.m::numeric, u.n
      FROM unnest(${tree.lines.map((_, index) => index)}::int[], ${tree.lines.map((line) => line.address)}::text[],
        ${tree.lines.map((line) => line.did)}::text[], ${tree.lines.map((line) => line.amount)}::text[],
        ${tree.lines.map((line) => line.note_hash)}::text[]) AS u(i, a, d, m, n)`;
    return true;
  });
}

/** One leaf of a stored tree with its proof, checked against the root before it is returned. */
export async function storedClaim(
  sql: Db,
  round: { readonly round_id: number; readonly split_version: number; readonly root: string; readonly line_count: number },
  address: string,
): Promise<ClaimInput | undefined> {
  const leaves = await sql<{ leaf_index: number; address: string; did: string; amount: string; note_hash: string }[]>`
    SELECT leaf_index, address, did, amount::text, note_hash FROM indexer.round_tree_leaf
    WHERE round_id = ${round.round_id} AND split_version = ${round.split_version} AND root = ${round.root} AND address = ${address}`;
  const leaf = leaves[0];
  if (leaf === undefined) return undefined;
  const slots = proofSlots(round.line_count, leaf.leaf_index);
  const offsets = slots.flatMap((slot) => (slot === null ? [] : [slot * 32]));
  const read = await sql<{ n: number; hash: Buffer }[]>`
    SELECT u.n::int AS n, substring(t.nodes FROM u.o + 1 FOR 32) AS hash
    FROM indexer.round_tree t CROSS JOIN unnest(${offsets}::int[]) WITH ORDINALITY AS u(o, n)
    WHERE t.round_id = ${round.round_id} AND t.split_version = ${round.split_version} AND t.root = ${round.root}
    ORDER BY u.n`;
  if (read.length !== offsets.length) throw new Error(`the stored tree of round ${round.round_id} is missing node hashes`);
  const empties = emptyHashes(slots.length);
  let next = 0;
  const proof = slots.map((slot, level) => {
    if (slot === null) return empties[level] as Uint8Array;
    const hash = read[next]?.hash;
    next += 1;
    if (hash === undefined || hash.length !== 32) throw new Error(`the stored tree of round ${round.round_id} holds a short node hash`);
    return new Uint8Array(hash);
  });
  const line = { address: leaf.address, did: leaf.did, amount: leaf.amount, note_hash: leaf.note_hash };
  const leafHash = merkleLeafHash(BigInt(round.round_id), BigInt(round.split_version), leaf.leaf_index, line);
  const root = hexToBytes(round.root, 32);
  if (!leafHash.ok || root === undefined || !verifyMerkleProof(root, round.line_count, leafHash.value, leaf.leaf_index, proof)) {
    throw new Error(`the stored tree of round ${round.round_id} gives leaf ${leaf.leaf_index} a proof that does not reach the root`);
  }
  return { index: leaf.leaf_index, ...line, proof: proof.map(bytesToHexLower) };
}
