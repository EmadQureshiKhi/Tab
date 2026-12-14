/**
 * Merkle payout trees for tab-rounds' Merkle mode, byte for byte as
 * the `tab-merkle` crate builds them; `contracts/packages/tab-merkle/golden/merkle.json`
 * holds the vectors both sides check.
 *
 * - Leaf: SHA-256 of 153 bytes: `0x00`, the ASCII bytes `tab-on-me/merkle-leaf/v1`,
 *   round id (u64 big-endian), split version (u32 BE), leaf index (u32 BE),
 *   amount (u128 BE), SHA-256 of the address's UTF-8 bytes, SHA-256 of the
 *   DID's UTF-8 bytes, the 32-byte note hash.
 * - Inner node: SHA-256 of `0x01 || left || right`, children in index order.
 * - Padding: SHA-256 of `0x02 || "tab-on-me/merkle-empty/v1"`; each odd level
 *   is padded on the right with the empty subtree of that level.
 * - A proof is the `ceil(log2 lineCount)` siblings from the leaf up.
 * - Approvers approve the tree split hash: SHA-256 of the lines
 *   `tab-on-me/merkle-split/v1`, round id, split version, root hex, line
 *   count and total, joined by `\n` with no trailing newline.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

import { isMeAddress } from "./ids.js";
import { UINT128_MAX, UINT64_MAX } from "./hex.js";
import { err, ok, type Result } from "./result.js";

export const MERKLE_LEAF_DOMAIN = "tab-on-me/merkle-leaf/v1";
export const MERKLE_EMPTY_DOMAIN = "tab-on-me/merkle-empty/v1";
export const TREE_SPLIT_DOMAIN = "tab-on-me/merkle-split/v1";
/** The published tree document's `v`. */
export const TREE_DOCUMENT_VERSION = "tab-on-me/merkle-tree/v1";
/** Length of every leaf preimage. */
export const MERKLE_LEAF_BYTES = 153;
/** Most lines one Merkle-mode round holds. */
export const MAX_TREE_LINES = 65_536;
/** Most leaves one `claim` message takes. */
export const MAX_CLAIMS_PER_CALL = 50;
/** Longest DID a leaf may carry, in bytes. */
export const MAX_DID_BYTES = 128;
const UINT32_MAX = 4_294_967_295n;

/** One payout line of a tree, as the drafter keeps and publishes it. */
export interface MerkleLine {
  /** The payee's `me1` address. */
  readonly address: string;
  /** The payee's DID when the tree was drafted. */
  readonly did: string;
  /** Base units, decimal. */
  readonly amount: string;
  /** SHA-256 of the line's note, 64 lowercase hex digits. */
  readonly note_hash: string;
}

/** A built tree: every level from the leaves up, the root, the count and the total. */
export interface MerkleTree {
  readonly roundId: bigint;
  readonly splitVersion: bigint;
  readonly lines: readonly MerkleLine[];
  /** `levels[0]` are the leaf hashes; the last level holds only the root. */
  readonly levels: readonly (readonly Uint8Array[])[];
  readonly root: Uint8Array;
  readonly rootHex: string;
  readonly lineCount: number;
  readonly total: bigint;
  /** What approvers approve and `tab_tree_sealed` reports as `split_hash`. */
  readonly splitHashHex: string;
}

/** One leaf and its proof, exactly as `claim` takes it. */
export interface ClaimInput {
  readonly index: number;
  readonly address: string;
  readonly did: string;
  readonly amount: string;
  readonly note_hash: string;
  readonly proof: string[];
}

/** The tree as published for approvers, payees and keepers. */
export interface TreeDocument {
  readonly v: typeof TREE_DOCUMENT_VERSION;
  readonly round_id: number;
  readonly split_version: number;
  readonly root: string;
  readonly line_count: number;
  readonly total: string;
  readonly lines: readonly MerkleLine[];
}

const invalid = (message: string, details?: Record<string, string | number | boolean>): Result<never> =>
  err({ category: "VALIDATION", code: "MERKLE_INVALID", message, retryable: false, ...(details === undefined ? {} : { details }) });

const utf8 = (text: string): Uint8Array => utf8ToBytes(text);

/** Lowercase hex of `bytes`. */
export const bytesToHexLower = (bytes: Uint8Array): string => bytesToHex(bytes);

/** The bytes of exactly `length` bytes of hex (either case), or `undefined`. */
export function hexToBytes(text: string, length?: number): Uint8Array | undefined {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(text)) return undefined;
  if (length !== undefined && text.length !== length * 2) return undefined;
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bigEndian(value: bigint, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  let rest = value;
  for (let i = bytes - 1; i >= 0; i -= 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

const DECIMAL = /^(?:0|[1-9][0-9]*)$/;

function wholeNumber(value: bigint | number | string, max: bigint, field: string): Result<bigint> {
  let parsed: bigint;
  if (typeof value === "bigint") parsed = value;
  else if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return invalid(`${field} must be a whole number`);
    parsed = BigInt(value);
  } else {
    if (!DECIMAL.test(value)) return invalid(`${field} must be a whole number written in decimal`);
    parsed = BigInt(value);
  }
  if (parsed < 0n || parsed > max) return invalid(`${field} is out of range`);
  return ok(parsed);
}

/**
 * Whether `did` is 1 to 128 bytes of well-formed text without control
 * characters, not only spaces. A lone UTF-16 surrogate is refused: UTF-8 has
 * no bytes for it (the leaf would hash U+FFFD in its place, so distinct DIDs
 * would make one leaf), and the claim carrying it in JSON would not decode on
 * chain.
 */
export function isValidLeafDid(did: string): boolean {
  return did.trim().length > 0 && !/\p{Cs}/u.test(did) && utf8(did).length <= MAX_DID_BYTES && !/\p{Cc}/u.test(did);
}

/** Checks one line's fields as the contract will; the line's position names it in errors. */
export function checkMerkleLine(line: MerkleLine, index: number): Result<null> {
  if (!isMeAddress(line.address)) return invalid(`line ${index}: the address is not a valid me1 address`, { index });
  if (!isValidLeafDid(line.did)) return invalid(`line ${index}: the DID must be 1 to ${MAX_DID_BYTES} bytes of printable text`, { index });
  const amount = wholeNumber(line.amount, UINT128_MAX, `line ${index} amount`);
  if (!amount.ok) return amount;
  if (amount.value === 0n) return invalid(`line ${index}: the amount is zero`, { index });
  if (!/^[0-9a-f]{64}$/.test(line.note_hash)) return invalid(`line ${index}: the note hash must be 64 lowercase hex digits`, { index });
  return ok(null);
}

/** The 153 bytes leaf `index` hashes. The line must pass {@link checkMerkleLine}. */
export function merkleLeafBytes(roundId: bigint, splitVersion: bigint, index: number, line: MerkleLine): Result<Uint8Array> {
  const round = wholeNumber(roundId, UINT64_MAX, "round id");
  if (!round.ok) return round;
  const version = wholeNumber(splitVersion, UINT32_MAX, "split version");
  if (!version.ok) return version;
  const position = wholeNumber(index, UINT32_MAX, "index");
  if (!position.ok) return position;
  const checked = checkMerkleLine(line, index);
  if (!checked.ok) return checked;
  const out = new Uint8Array(MERKLE_LEAF_BYTES);
  let at = 0;
  const put = (bytes: Uint8Array): void => {
    out.set(bytes, at);
    at += bytes.length;
  };
  put(Uint8Array.of(0x00));
  put(utf8(MERKLE_LEAF_DOMAIN));
  put(bigEndian(round.value, 8));
  put(bigEndian(version.value, 4));
  put(bigEndian(position.value, 4));
  put(bigEndian(BigInt(line.amount), 16));
  put(sha256(utf8(line.address)));
  put(sha256(utf8(line.did)));
  put(hexToBytes(line.note_hash, 32) ?? new Uint8Array(32));
  return ok(out);
}

/** SHA-256 of {@link merkleLeafBytes}. */
export function merkleLeafHash(roundId: bigint, splitVersion: bigint, index: number, line: MerkleLine): Result<Uint8Array> {
  const bytes = merkleLeafBytes(roundId, splitVersion, index, line);
  return bytes.ok ? ok(sha256(bytes.value)) : bytes;
}

/** SHA-256 of `0x01 || left || right`. */
export function merkleNodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  const preimage = new Uint8Array(65);
  preimage[0] = 0x01;
  preimage.set(left, 1);
  preimage.set(right, 33);
  return sha256(preimage);
}

/** The padding hash: SHA-256 of `0x02 || "tab-on-me/merkle-empty/v1"`. */
export function merkleEmptyHash(): Uint8Array {
  const domain = utf8(MERKLE_EMPTY_DOMAIN);
  const preimage = new Uint8Array(1 + domain.length);
  preimage[0] = 0x02;
  preimage.set(domain, 1);
  return sha256(preimage);
}

/** `ceil(log2 lineCount)`, 0 for 0 or 1 line. */
export function merkleDepth(lineCount: number): number {
  let depth = 0;
  while (2 ** depth < lineCount) depth += 1;
  return depth;
}

/** Every level over `leaves`, each odd level padded with that level's empty subtree. */
export function merkleLevels(leaves: readonly Uint8Array[]): Uint8Array[][] {
  if (leaves.length === 0) return [];
  const levels: Uint8Array[][] = [[...leaves]];
  let empty = merkleEmptyHash();
  for (;;) {
    const level = levels[levels.length - 1] ?? [];
    if (level.length <= 1) break;
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as Uint8Array;
      next.push(merkleNodeHash(left, level[i + 1] ?? empty));
    }
    empty = merkleNodeHash(empty, empty);
    levels.push(next);
  }
  return levels;
}

/** The root a leaf at `index` reaches through `proof`. */
export function merkleRootFromProof(leaf: Uint8Array, index: number, proof: readonly Uint8Array[]): Uint8Array {
  let hash = leaf;
  proof.forEach((sibling, level) => {
    hash = Math.floor(index / 2 ** level) % 2 === 0 ? merkleNodeHash(hash, sibling) : merkleNodeHash(sibling, hash);
  });
  return hash;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Whether `proof` places `leaf` at `index` of the tree of `lineCount` lines with `root`, as the contract checks. */
export function verifyMerkleProof(root: Uint8Array, lineCount: number, leaf: Uint8Array, index: number, proof: readonly Uint8Array[]): boolean {
  return (
    Number.isSafeInteger(index) &&
    index >= 0 &&
    index < lineCount &&
    proof.length === merkleDepth(lineCount) &&
    proof.every((hash) => hash.length === 32) &&
    sameBytes(merkleRootFromProof(leaf, index, proof), root)
  );
}

/** The tree split bytes as text. */
export function treeSplitBytesText(roundId: bigint, splitVersion: bigint, rootHex: string, lineCount: number, total: bigint): string {
  return [TREE_SPLIT_DOMAIN, roundId.toString(), splitVersion.toString(), rootHex.toLowerCase(), String(lineCount), total.toString()].join("\n");
}

/** SHA-256 of {@link treeSplitBytesText}, lowercase hex: the `split_hash` of a sealed Merkle round. */
export function treeSplitHashHex(roundId: bigint, splitVersion: bigint, rootHex: string, lineCount: number, total: bigint): string {
  return bytesToHexLower(sha256(utf8(treeSplitBytesText(roundId, splitVersion, rootHex, lineCount, total))));
}

/**
 * Builds the tree of a round's split version over `lines`, refusing what the
 * contract would refuse to pay or what approvers must never approve: no lines
 * or more than 65,536, an invalid line, an address or a DID listed twice, or
 * a total past `u128`.
 */
export function buildMerkleTree(input: { roundId: bigint | number; splitVersion: bigint | number; lines: readonly MerkleLine[] }): Result<MerkleTree> {
  const round = wholeNumber(input.roundId, UINT64_MAX, "round id");
  if (!round.ok) return round;
  const version = wholeNumber(input.splitVersion, UINT32_MAX, "split version");
  if (!version.ok) return version;
  const count = input.lines.length;
  if (count === 0 || count > MAX_TREE_LINES) return invalid(`a tree holds 1 to ${MAX_TREE_LINES} lines, got ${count}`);
  const addresses = new Map<string, number>();
  const dids = new Map<string, number>();
  const leaves: Uint8Array[] = [];
  let total = 0n;
  for (const [index, line] of input.lines.entries()) {
    const leaf = merkleLeafHash(round.value, version.value, index, line);
    if (!leaf.ok) return leaf;
    const sameAddress = addresses.get(line.address);
    if (sameAddress !== undefined) return invalid(`line ${index}: ${line.address} already has line ${sameAddress}`, { index });
    // DIDs are compared byte for byte, as the leaf hashes them: no normalisation.
    const didBytes = bytesToHexLower(utf8(line.did));
    const samePerson = dids.get(didBytes);
    if (samePerson !== undefined) return invalid(`line ${index}: DID ${line.did} already has line ${samePerson}`, { index });
    addresses.set(line.address, index);
    dids.set(didBytes, index);
    total += BigInt(line.amount);
    if (total > UINT128_MAX) return invalid("the lines add up to more than a u128 holds");
    leaves.push(leaf.value);
  }
  const levels = merkleLevels(leaves);
  const root = (levels[levels.length - 1] ?? [])[0] as Uint8Array;
  const rootHex = bytesToHexLower(root);
  return ok({
    roundId: round.value,
    splitVersion: version.value,
    lines: input.lines,
    levels,
    root,
    rootHex,
    lineCount: count,
    total,
    splitHashHex: treeSplitHashHex(round.value, version.value, rootHex, count, total),
  });
}

/** The proof of leaf `index`, as lowercase hex, or `undefined` past the end. */
export function merkleProof(tree: MerkleTree, index: number): string[] | undefined {
  if (!Number.isSafeInteger(index) || index < 0 || index >= tree.lineCount) return undefined;
  const proof: string[] = [];
  let empty = merkleEmptyHash();
  let position = index;
  for (const level of tree.levels.slice(0, -1)) {
    proof.push(bytesToHexLower(level[position ^ 1] ?? empty));
    position = Math.floor(position / 2);
    empty = merkleNodeHash(empty, empty);
  }
  return proof;
}

/** The `claim` input of leaf `index`, or `undefined` past the end. */
export function claimInput(tree: MerkleTree, index: number): ClaimInput | undefined {
  const line = tree.lines[index];
  const proof = merkleProof(tree, index);
  if (line === undefined || proof === undefined) return undefined;
  return { index, address: line.address, did: line.did, amount: line.amount, note_hash: line.note_hash, proof };
}

/** The leaf indices of `address` in the tree (one, for a tree from {@link buildMerkleTree}). */
export function leafIndicesOf(tree: MerkleTree, address: string): number[] {
  return tree.lines.flatMap((line, index) => (line.address === address ? [index] : []));
}

/** `indices` as `claim` messages of at most `size` (default and most 50) leaves each, in order. */
export function claimBatches(tree: MerkleTree, indices: readonly number[], size = MAX_CLAIMS_PER_CALL): ClaimInput[][] {
  const per = Math.max(1, Math.min(size, MAX_CLAIMS_PER_CALL));
  const claims = indices.flatMap((index) => {
    const claim = claimInput(tree, index);
    return claim === undefined ? [] : [claim];
  });
  const batches: ClaimInput[][] = [];
  for (let start = 0; start < claims.length; start += per) batches.push(claims.slice(start, start + per));
  return batches;
}

/** The tree as published. */
export function treeDocument(tree: MerkleTree): TreeDocument {
  return {
    v: TREE_DOCUMENT_VERSION,
    round_id: Number(tree.roundId),
    split_version: Number(tree.splitVersion),
    root: tree.rootHex,
    line_count: tree.lineCount,
    total: tree.total.toString(),
    lines: tree.lines.map(({ address, did, amount, note_hash }) => ({ address, did, amount, note_hash })),
  };
}

/**
 * Reads a published tree document: rebuilds the tree from its lines and
 * refuses it unless the rebuilt root, count and total equal the ones it
 * states. Whoever serves it, a reader then checks those against the chain's
 * sealed round (root, line count, total, split version) before trusting it.
 */
export function readTreeDocument(value: unknown): Result<MerkleTree> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid("the tree document is not a JSON object");
  const doc = value as Record<string, unknown>;
  if (doc["v"] !== TREE_DOCUMENT_VERSION) return invalid(`the tree document is not ${TREE_DOCUMENT_VERSION}`);
  const rawLines = doc["lines"];
  if (!Array.isArray(rawLines)) return invalid("the tree document has no lines");
  const lines: MerkleLine[] = [];
  for (const [index, raw] of rawLines.entries()) {
    if (typeof raw !== "object" || raw === null) return invalid(`line ${index} is not an object`);
    const line = raw as Record<string, unknown>;
    const fields = ["address", "did", "amount", "note_hash"] as const;
    if (fields.some((field) => typeof line[field] !== "string")) return invalid(`line ${index} must carry address, did, amount and note_hash as text`);
    lines.push({ address: line["address"] as string, did: line["did"] as string, amount: line["amount"] as string, note_hash: line["note_hash"] as string });
  }
  if (typeof doc["round_id"] !== "number" || typeof doc["split_version"] !== "number") return invalid("the tree document needs a round id and a split version");
  const tree = buildMerkleTree({ roundId: doc["round_id"], splitVersion: doc["split_version"], lines });
  if (!tree.ok) return tree;
  if (doc["root"] !== tree.value.rootHex) return invalid("the tree document's root does not match its lines");
  if (doc["line_count"] !== tree.value.lineCount) return invalid("the tree document's line count does not match its lines");
  if (doc["total"] !== tree.value.total.toString()) return invalid("the tree document's total does not match its lines");
  return tree;
}

/** Whether a tree is the one a round sealed: same round, split version, root, line count and total. */
export function treeMatchesRound(
  tree: MerkleTree,
  round: { readonly id: number | bigint; readonly split_version: number | bigint; readonly root: string | null | undefined; readonly line_count: number; readonly total: string },
): boolean {
  return (
    tree.roundId === BigInt(round.id) &&
    tree.splitVersion === BigInt(round.split_version) &&
    typeof round.root === "string" &&
    round.root.toLowerCase() === tree.rootHex &&
    round.line_count === tree.lineCount &&
    round.total === tree.total.toString()
  );
}
