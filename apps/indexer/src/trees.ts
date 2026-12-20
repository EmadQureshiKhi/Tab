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
 * Stored per tree: the canonical document (served as is), every node in one
 * byte string (a proof is read as slices without rebuilding the tree: 32-byte
 * hashes for a version 1 tree, 48-byte values, hash then sum, for version 2)
 * and one row per leaf (to find an address's leaf). A tree is stored and
 * served only in the version its round sealed (`tree_version`, 1 for every
 * seal before tab-rounds 0.4.0).
 *
 * These rows are not projections: the raw log does not carry the leaves, so a
 * refold keeps them, and a tree is served only while the round's projected
 * split version and root still name it.
 */

import {
  bytesToHexLower,
  merkleDepth,
  merkleEmptyHash,
  merkleEmptyV2,
  merkleNodeHash,
  merkleNodeV2,
  merkleValueBytes,
  MERKLE_VALUE_BYTES,
  treeDocument,
  verifyClaimForRound,
  type ClaimInput,
  type MerkleTree,
  type MerkleValue,
  type TreeVersion,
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
  /** The sealed tree's version: 1 for every seal before tab-rounds 0.4.0. */
  readonly tree_version: number;
}

export async function projectedRound(sql: Db, roundId: number): Promise<ProjectedRound | undefined> {
  const rows = await sql<ProjectedRound[]>`SELECT round_id, mode, status, split_version, root, line_count, total::text, tree_version
    FROM indexer.round WHERE round_id = ${roundId}`;
  return rows[0];
}

/** The bytes one stored node takes in a tree of `version`. */
export const nodeWidth = (version: number): number => (version === 2 ? MERKLE_VALUE_BYTES : 32);

/** A Merkle round whose current split version is sealed: its root is set (a new split version clears it). */
export const isSealedMerkle = (round: ProjectedRound): round is ProjectedRound & { root: string } => round.mode === "merkle" && round.root !== null;

/** The length of each level, leaves first, root last. */
export function levelLengths(lineCount: number): number[] {
  const lengths = [lineCount];
  while ((lengths[lengths.length - 1] as number) > 1) lengths.push(Math.ceil((lengths[lengths.length - 1] as number) / 2));
  return lengths;
}

/** Every node of the tree, level by level from the leaves up: hashes in version 1, values in version 2. */
export function nodeBytes(tree: MerkleTree): Buffer {
  if (tree.version === 1) return Buffer.concat(tree.levels.flatMap((level) => level.map((hash) => Buffer.from(hash))));
  return Buffer.concat(
    tree.levels.flatMap((level, depth) => level.map((hash, i) => Buffer.from(merkleValueBytes({ hash, sum: tree.sums[depth]?.[i] ?? 0n })))),
  );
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

/** The padding at each level, leaves first, as a proof carries it: hashes in version 1, values in version 2. */
function emptyNodes(depth: number, version: TreeVersion): Uint8Array[] {
  if (version === 1) {
    const out = [merkleEmptyHash()];
    while (out.length < depth) {
      const last = out[out.length - 1] as Uint8Array;
      out.push(merkleNodeHash(last, last));
    }
    return out;
  }
  const values: MerkleValue[] = [merkleEmptyV2()];
  while (values.length < depth) {
    const last = values[values.length - 1] as MerkleValue;
    values.push(merkleNodeV2(last, last) as MerkleValue);
  }
  return values.map(merkleValueBytes);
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
    const inserted = await tx`INSERT INTO indexer.round_tree (round_id, split_version, root, line_count, total, document, nodes, tree_version)
      VALUES (${roundId}, ${splitVersion}, ${root}, ${tree.lineCount}, ${tree.total.toString()}, ${documentText(tree)}, ${nodeBytes(tree)},
        ${tree.version})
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

/**
 * One leaf of a stored tree with its proof, checked against the round's root
 * (and, for version 2, its total) in the round's tree version before it is returned.
 */
export async function storedClaim(
  sql: Db,
  round: {
    readonly round_id: number;
    readonly split_version: number;
    readonly root: string;
    readonly line_count: number;
    readonly total: string;
    readonly tree_version: number;
  },
  address: string,
): Promise<ClaimInput | undefined> {
  const leaves = await sql<{ leaf_index: number; address: string; did: string; amount: string; note_hash: string }[]>`
    SELECT leaf_index, address, did, amount::text, note_hash FROM indexer.round_tree_leaf
    WHERE round_id = ${round.round_id} AND split_version = ${round.split_version} AND root = ${round.root} AND address = ${address}`;
  const leaf = leaves[0];
  if (leaf === undefined) return undefined;
  const version: TreeVersion = round.tree_version === 2 ? 2 : 1;
  const width = nodeWidth(version);
  const slots = proofSlots(round.line_count, leaf.leaf_index);
  const offsets = slots.flatMap((slot) => (slot === null ? [] : [slot * width]));
  const read = await sql<{ n: number; node: Buffer }[]>`
    SELECT u.n::int AS n, substring(t.nodes FROM u.o + 1 FOR ${width}) AS node
    FROM indexer.round_tree t CROSS JOIN unnest(${offsets}::int[]) WITH ORDINALITY AS u(o, n)
    WHERE t.round_id = ${round.round_id} AND t.split_version = ${round.split_version} AND t.root = ${round.root}
      AND t.tree_version = ${version}
    ORDER BY u.n`;
  if (read.length !== offsets.length) throw new Error(`the stored tree of round ${round.round_id} is missing nodes`);
  const empties = emptyNodes(slots.length, version);
  let next = 0;
  const proof = slots.map((slot, level) => {
    if (slot === null) return empties[level] as Uint8Array;
    const node = read[next]?.node;
    next += 1;
    if (node === undefined || node.length !== width) throw new Error(`the stored tree of round ${round.round_id} holds a short node`);
    return new Uint8Array(node);
  });
  const line = { address: leaf.address, did: leaf.did, amount: leaf.amount, note_hash: leaf.note_hash };
  const claim: ClaimInput = { index: leaf.leaf_index, ...line, proof: proof.map(bytesToHexLower) };
  const sealed = {
    id: round.round_id,
    split_version: round.split_version,
    root: round.root,
    line_count: round.line_count,
    total: round.total,
    tree_version: version,
  };
  if (!verifyClaimForRound(claim, sealed)) {
    throw new Error(`the stored tree of round ${round.round_id} gives leaf ${leaf.leaf_index} a proof that does not reach the root`);
  }
  return claim;
}
