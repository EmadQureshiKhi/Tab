/**
 * The published tree of a Merkle-mode round, as the app reads, checks,
 * publishes and pages it.
 *
 * The chain holds only the root. The lines behind it come from the indexer
 * (`GET /rounds/:id/tree`), from a tree file someone shares, or from the draft
 * the creator just reviewed; whichever it is, the app rebuilds it with
 * `readTreeDocument` and checks it against the round on chain (tree version,
 * round, split version, root, line count, total, and the split hash approvers
 * approve) before it shows a line or offers an approval. A payee's own leaf is
 * checked the same way: its proof must lead to the chain round's root.
 *
 * The tree version is the round's own (`tree_version`, absent on a round
 * sealed before tab-rounds 0.4.0, which is version 1), never the network's:
 * mainnet and testnet may run different versions of the contract.
 */

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import {
  err,
  formatBaseUnits,
  hexToBytes,
  MEC,
  USDT,
  checkMerkleLine,
  ok,
  readTreeDocument,
  roundTreeVersion,
  treeDocument,
  treeMatchesRound,
  treeSplitHashHex,
  verifyClaimForRound,
  type ClaimInput,
  type MerkleLine,
  type MerkleTree,
  type Result,
  type TreeDocument,
} from "@tabai/shared";

/** Where a tree on screen came from. */
export type TreeSource = "indexer" | "release" | "file" | "draft";

/**
 * Where a network's published trees are read: its indexer, or, on a network
 * whose deployment has none, the trees published with Tab's app itself
 * (`public/trees/<network>/rounds/<id>/tree`, the indexer's path). Either way
 * the page rebuilds the tree and checks it against the round on chain.
 */
export function treeSource(network: string, indexerConfigured: boolean): { readonly base: string; readonly source: TreeSource } {
  return indexerConfigured ? { base: `/api/indexer/${network}`, source: "indexer" } : { base: `/trees/${network}`, source: "release" };
}

/** The largest tree document the app publishes or reads: 65,536 lines with room for long DIDs. */
export const MAX_TREE_BYTES = 25 * 1024 * 1024;

const refused = (message: string): Result<never> => err({ category: "VALIDATION", code: "TREE_MISMATCH", message, retryable: false });

/** `3.01 MEC`: an amount in base units as a person reads it. */
const amountWords = (base: bigint, denom: string): string => {
  const asset = [MEC, USDT].find((candidate) => candidate.denom === denom);
  return asset === undefined ? `${base} ${denom}` : `${formatBaseUnits(base, asset.decimals)} ${asset.symbol}`;
};

const short = (hex: string): string => (hex.length > 20 ? `${hex.slice(0, 10)}…${hex.slice(-8)}` : hex);

/** `a`, `a and b`, `a, b and c`. */
function listWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
}

/**
 * Rebuilds `document` and checks it against the sealed round. The error is a
 * sentence a person reads: what does not match, in plain words.
 */
export function checkTreeForRound(document: unknown, round: Rounds.RoundInfo): Result<MerkleTree> {
  if (round.mode !== "merkle") return refused("This round keeps its lines on chain; it has no tree.");
  if (round.root === null || round.root === undefined || round.split_hash === null || round.split_hash === undefined) {
    return refused("This round has no sealed tree yet, so there is nothing to check a tree against.");
  }
  const version = roundTreeVersion(round);
  if (version === undefined) return refused(`This round's tree is version ${String(round.tree_version)}, which this app cannot check. Do not approve.`);
  const rebuilt = readTreeDocument(document);
  if (!rebuilt.ok) return refused(`The tree does not rebuild from its own lines: ${rebuilt.error.message}.`);
  const tree = rebuilt.value;
  const root = round.root.toLowerCase();
  const differences = [
    tree.version === version ? "" : `it is a version ${tree.version} tree, and the round sealed a version ${version} tree`,
    tree.roundId === BigInt(round.id) ? "" : `it is for round ${tree.roundId}, not round ${round.id}`,
    tree.splitVersion === BigInt(round.split_version) ? "" : `it is for split version ${tree.splitVersion}, and the round is at split version ${round.split_version}`,
    tree.rootHex === root ? "" : `its lines hash to root ${short(tree.rootHex)}, and the round sealed root ${short(root)}`,
    tree.lineCount === round.line_count ? "" : `it has ${tree.lineCount.toLocaleString("en-US")} lines, and the round sealed ${round.line_count.toLocaleString("en-US")}`,
    tree.total.toString() === round.total ? "" : `its lines add up to ${amountWords(tree.total, round.denom)}, and the round sealed ${amountWords(BigInt(round.total), round.denom)}`,
  ].filter((text) => text !== "");
  if (differences.length > 0) return refused(`The tree does not match this round: ${listWords(differences)}.`);
  // The hash approvers approve is the round's own: recomputed from what the chain holds, and the tree's.
  const sealed = treeSplitHashHex(BigInt(round.id), BigInt(round.split_version), root, round.line_count, BigInt(round.total), version);
  if (round.split_hash.toLowerCase() !== sealed) return refused("The round's split hash is not the hash of its own root, line count and total. Do not approve.");
  if (tree.splitHashHex !== round.split_hash.toLowerCase()) return refused(`The tree's split hash ${short(tree.splitHashHex)} is not the round's ${short(round.split_hash)}.`);
  if (!treeMatchesRound(tree, { ...round, root })) return refused("The tree does not match this round.");
  return ok(tree);
}

/**
 * Whether a tree this device already built (the drafted one) is the round's
 * sealed tree: no rebuild needed, its root was computed here from its lines.
 */
export function treeIsSealed(tree: MerkleTree, round: Rounds.RoundInfo): boolean {
  const root = round.root?.toLowerCase();
  return round.mode === "merkle" && root !== undefined && treeMatchesRound(tree, { ...round, root }) && tree.splitHashHex === round.split_hash?.toLowerCase();
}

/** Reads a tree file a person chose; the text must be one JSON document. */
export function parseTreeFile(text: string): Result<unknown> {
  if (text.length > MAX_TREE_BYTES) return refused(`The file is larger than ${MAX_TREE_BYTES / (1024 * 1024)} MB, more than any tree holds.`);
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return refused("The file is not JSON. A tree file is the JSON document the creator downloaded or the indexer serves.");
  }
}

/** The tree file's name: round, split version and the root's first characters. */
export function treeFileName(document: TreeDocument): string {
  return `tab-round-${document.round_id}-split-${document.split_version}-tree-${document.root.slice(0, 8)}.json`;
}

/** The tree as text for a download, in the shape the indexer stores and serves. */
export function treeFileText(tree: MerkleTree): string {
  return JSON.stringify(treeDocument(tree));
}

/* ------------------------------------------------------------------ search and pages */

export const LINES_PER_PAGE = 25;

/**
 * The leaf indices matching `query`: part of an address or a DID, or `#n`
 * (the line number). An empty query is every line. Runs over 65,536 lines in
 * a few milliseconds, so it can run on each keystroke.
 */
export function searchLines(lines: readonly Pick<MerkleLine, "address" | "did">[], query: string): number[] {
  const text = query.trim().toLowerCase();
  if (text === "") return lines.map((_, index) => index);
  const number = /^#?([0-9]+)$/.exec(text);
  const out: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (number !== null && Number(number[1]) === index + 1) out.push(index);
    else if (line.address.includes(text) || line.did.toLowerCase().includes(text)) out.push(index);
  }
  return out;
}

export interface Page<T> {
  readonly items: readonly T[];
  /** 0-based, clamped into range. */
  readonly page: number;
  readonly pages: number;
  /** 1-based positions of the first and last item shown, 0 when empty. */
  readonly from: number;
  readonly to: number;
  readonly total: number;
}

export function pageOf<T>(items: readonly T[], page: number, size = LINES_PER_PAGE): Page<T> {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const at = Math.min(Math.max(0, Math.floor(page)), pages - 1);
  const slice = items.slice(at * size, at * size + size);
  return { items: slice, page: at, pages, from: slice.length === 0 ? 0 : at * size + 1, to: at * size + slice.length, total: items.length };
}

/* ------------------------------------------------------------------ a payee's leaf */

/** A payee's leaf, proven against the chain round's root on this device. */
export interface VerifiedLeaf {
  readonly index: number;
  readonly claim: ClaimInput;
}

const leafRefused = (message: string): Result<never> => err({ category: "VALIDATION", code: "LEAF_UNPROVEN", message, retryable: false });

/**
 * Checks a leaf `address` was given (by the indexer's claims route, or from a
 * checked tree) against the round on chain: it names this address, sits below
 * the sealed line count, and its proof leads from the leaf this device hashes
 * to the sealed root under the round's id, split version and tree version (in
 * version 2 also adding up to the sealed total). Nothing in the answer about
 * the root or either version is trusted.
 */
export function verifyLeaf(answer: unknown, round: Rounds.RoundInfo, address: string): Result<VerifiedLeaf> {
  if (typeof answer !== "object" || answer === null) return leafRefused("The answer has no leaf.");
  const body = answer as { index?: unknown; split_version?: unknown; claim?: Partial<ClaimInput> };
  const claim = body.claim;
  if (typeof claim !== "object" || claim === null) return leafRefused("The answer has no claim.");
  if (body.split_version !== undefined && body.split_version !== round.split_version) {
    return leafRefused(`The leaf is from split version ${String(body.split_version)}; the round is at split version ${round.split_version}.`);
  }
  const index = claim.index;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index >= round.line_count || (body.index !== undefined && body.index !== index)) {
    return leafRefused("The leaf's index is not a line of this round.");
  }
  if (claim.address !== address) return leafRefused("The leaf names another address.");
  if (typeof claim.did !== "string" || typeof claim.amount !== "string" || typeof claim.note_hash !== "string" || !Array.isArray(claim.proof)) {
    return leafRefused("The leaf is missing a field.");
  }
  const root = round.root === null || round.root === undefined ? undefined : hexToBytes(round.root.toLowerCase(), 32);
  if (root === undefined) return leafRefused("The round has no sealed root to check the leaf against.");
  const version = roundTreeVersion(round);
  if (version === undefined) return leafRefused(`The round's tree is version ${String(round.tree_version)}, which this app cannot check.`);
  const line: MerkleLine = { address: claim.address, did: claim.did, amount: claim.amount, note_hash: claim.note_hash.toLowerCase() };
  const checked = checkMerkleLine(line, index);
  if (!checked.ok) return leafRefused(`The leaf is malformed: ${checked.error.message}.`);
  const width = version === 1 ? 32 : 48;
  if (!claim.proof.every((hash) => typeof hash === "string" && hexToBytes(hash.toLowerCase(), width) !== undefined)) {
    return leafRefused(`A proof element is not ${width} bytes of hex.`);
  }
  const proven: ClaimInput = { index, ...line, proof: claim.proof.map((hash) => String(hash).toLowerCase()) };
  if (!verifyClaimForRound(proven, round)) {
    return leafRefused("The proof does not lead from this leaf to the root sealed on chain.");
  }
  return ok({ index, claim: proven });
}

/** A claim state in plain words: what happened and what the payee can do. */
export function claimStateWords(state: Rounds.LineState): { title: string; detail: string; tone: "pending" | "settled" | "muted" } {
  if (state === "pending") return { title: "Not claimed yet", detail: "Claim it before the pay-by deadline; anyone may also claim it for you.", tone: "pending" };
  if (state === "paid") return { title: "Paid", detail: "This line has been paid to your address.", tone: "settled" };
  const detail: Record<Rounds.SkipReason, string> = {
    no_id: "When it was claimed, this address held no ME ID. Once it holds one, claim again before the pay-by deadline.",
    inactive: "When it was claimed, the ME ID of this address was inactive. Once it is active again, claim again before the pay-by deadline.",
    region: "When it was claimed, the ME ID of this address was outside the round's region. Only ME IDs of the round's region are paid.",
    kyc: "When it was claimed, the KYC level of this address was below the round's. Once it is high enough, claim again before the pay-by deadline.",
  };
  return { title: "Skipped", detail: detail[state.skipped.reason], tone: "muted" };
}

/* ------------------------------------------------------------------ the indexer, through this app */

export type TreeFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ readonly status: number; text(): Promise<string> }>;

const indexerError = (status: number, text: string): { code: string; message: string } => {
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    return { code: typeof body.error?.code === "string" ? body.error.code : `HTTP_${status}`, message: typeof body.error?.message === "string" ? body.error.message : `HTTP ${status}` };
  } catch {
    return { code: `HTTP_${status}`, message: `HTTP ${status}` };
  }
};

/** The round's published tree from the indexer: the document, `null` when none is published, or why it could not be read. */
export async function fetchTree(base: string, roundId: number, fetchImpl: TreeFetch): Promise<Result<unknown>> {
  let response: Awaited<ReturnType<TreeFetch>>;
  let text: string;
  try {
    response = await fetchImpl(`${base}/rounds/${roundId}/tree`, { headers: { accept: "application/json" } });
    text = await response.text();
  } catch (error) {
    return err({ category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: `the indexer could not be reached: ${error instanceof Error ? error.message : String(error)}`, retryable: true });
  }
  if (response.status === 404) return ok(null);
  if (response.status !== 200) {
    const failure = indexerError(response.status, text);
    return err({ category: "UPSTREAM", code: failure.code, message: `the indexer answered: ${failure.message}`, retryable: true });
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return err({ category: "UPSTREAM", code: "TREE_UNREADABLE", message: "the indexer's tree is not JSON", retryable: true });
  }
}

/** A payee's leaf from the indexer: the answer to check, or why there is none. */
export type LeafLookup = { readonly kind: "found"; readonly answer: unknown } | { readonly kind: "no-tree" } | { readonly kind: "no-leaf" };

export async function fetchLeaf(base: string, roundId: number, address: string, fetchImpl: TreeFetch): Promise<Result<LeafLookup>> {
  let response: Awaited<ReturnType<TreeFetch>>;
  let text: string;
  try {
    response = await fetchImpl(`${base}/rounds/${roundId}/claims/${encodeURIComponent(address)}`, { headers: { accept: "application/json" } });
    text = await response.text();
  } catch (error) {
    return err({ category: "UNAVAILABLE", code: "INDEXER_UNREACHABLE", message: `the indexer could not be reached: ${error instanceof Error ? error.message : String(error)}`, retryable: true });
  }
  if (response.status === 200) {
    try {
      return ok({ kind: "found", answer: JSON.parse(text) as unknown });
    } catch {
      return err({ category: "UPSTREAM", code: "LEAF_UNREADABLE", message: "the indexer's leaf is not JSON", retryable: true });
    }
  }
  const failure = indexerError(response.status, text);
  if (response.status === 404 && failure.code === "LEAF_NOT_FOUND") return ok({ kind: "no-leaf" });
  if (response.status === 404 && (failure.code === "TREE_NOT_FOUND" || failure.code === "ROUND_NOT_FOUND")) return ok({ kind: "no-tree" });
  return err({ category: "UPSTREAM", code: failure.code, message: `the indexer answered: ${failure.message}`, retryable: true });
}

/** What publishing a tree came to. */
export type PublishOutcome =
  | { readonly kind: "stored" }
  | { readonly kind: "already" }
  /** The indexer has not read the seal yet: try again shortly. */
  | { readonly kind: "waiting"; readonly message: string }
  /** The indexer refused this tree for this round: trying again will not help. */
  | { readonly kind: "refused"; readonly message: string }
  /** It could not be reached, or failed: trying again may help. */
  | { readonly kind: "failed"; readonly message: string }
  /** This deployment has no indexer for the network: the creator shares the tree file. */
  | { readonly kind: "no-indexer" };

/** `POST /rounds/:id/tree` through this app's own route (the indexer takes no cross-origin calls). */
export async function publishTree(base: string, tree: MerkleTree, fetchImpl: TreeFetch): Promise<PublishOutcome> {
  let response: Awaited<ReturnType<TreeFetch>>;
  let text: string;
  try {
    response = await fetchImpl(`${base}/rounds/${tree.roundId}/tree`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: treeFileText(tree) });
    text = await response.text();
  } catch (error) {
    return { kind: "failed", message: `The indexer could not be reached: ${error instanceof Error ? error.message : String(error)}.` };
  }
  if (response.status === 201) return { kind: "stored" };
  if (response.status === 200) return { kind: "already" };
  const failure = indexerError(response.status, text);
  if (response.status === 409 && failure.code === "ROUND_NOT_SEALED") return { kind: "waiting", message: "The indexer has not read the seal from the chain yet." };
  if (response.status === 503 && failure.code === "INDEXER_NOT_CONFIGURED") return { kind: "no-indexer" };
  if (response.status === 400 || response.status === 404 || response.status === 409 || response.status === 413) return { kind: "refused", message: `The indexer refused the tree: ${failure.message}.` };
  return { kind: "failed", message: `The indexer did not store the tree: ${failure.message}.` };
}

/** How many times, and how far apart, a fresh seal's tree is offered to an indexer that has not read the seal yet. */
export const PUBLISH_ATTEMPTS = 6;
export const PUBLISH_RETRY_MS = 3_000;

/** Publishes, trying again while the indexer catches up with the seal or cannot be reached. */
export async function publishWithRetry(
  publish: () => Promise<PublishOutcome>,
  wait: (ms: number) => Promise<void>,
  onAttempt: (attempt: number, last: PublishOutcome | undefined) => void = () => undefined,
): Promise<PublishOutcome> {
  let last: PublishOutcome | undefined;
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt += 1) {
    onAttempt(attempt, last);
    last = await publish();
    if (last.kind !== "waiting" && last.kind !== "failed") return last;
    if (attempt < PUBLISH_ATTEMPTS) await wait(PUBLISH_RETRY_MS);
  }
  return last ?? { kind: "failed", message: "Nothing was tried." };
}
