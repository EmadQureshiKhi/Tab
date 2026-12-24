/**
 * The tree file of a Merkle round: the lines behind the one hash the chain
 * holds. The creator keeps and shares it, an approver rebuilds it before
 * signing, and whoever claims needs it for the proofs.
 *
 * A tree is never trusted for what it says about itself. `checkTree` rebuilds
 * the root, the count and the total from the lines and compares every one with
 * the sealed round on chain.
 */

import { readFile, stat } from "node:fs/promises";

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { causeOf, ok, readTreeDocument, roundTreeVersion, treeDocument, treeMatchesRound, treeSplitHashHex, type MerkleTree, type Result } from "@tabai/shared";

import { fail, upstreamError, validationError } from "../errors.js";
import { payoutWords } from "./payouts.js";

export type RoundInfo = Rounds.RoundInfo;

/** The largest tree document read or published: 65,536 lines with room for long DIDs. */
export const MAX_TREE_BYTES = 25 * 1024 * 1024;

/** The tree as text, in the shape an indexer stores and serves. */
export const treeFileText = (tree: MerkleTree): string => JSON.stringify(treeDocument(tree));

/** The tree file's name: the round, the split version and the start of the root. */
export const treeFileName = (tree: MerkleTree): string => `tab-round-${tree.roundId}-split-${tree.splitVersion}-tree-${tree.rootHex.slice(0, 8)}.json`;

const mismatch = (message: string): Result<never> => fail("CONFLICT", "TREE_MISMATCH", message);

/**
 * Rebuilds a published tree from its lines and checks it against the sealed
 * round. Answers the rebuilt tree, or everything that differs, in words.
 */
export function checkTree(document: unknown, round: RoundInfo): Result<MerkleTree> {
  if (round.mode !== "merkle") return mismatch(`round ${round.id} keeps its lines on chain, so it has no tree`);
  if (typeof round.root !== "string" || typeof round.split_hash !== "string") return mismatch(`round ${round.id} has no sealed tree yet, so there is nothing to check a tree against`);
  if (typeof document === "string") return validationError("TREE_INVALID", "the tree is given as text; pass the document itself, as readTreeFile(path) reads it");
  const version = roundTreeVersion(round);
  if (version === undefined) return mismatch(`round ${round.id} sealed a version ${String(round.tree_version)} tree, which this package cannot check; do not approve it`);
  const rebuilt = readTreeDocument(document);
  if (!rebuilt.ok) return mismatch(`the tree does not rebuild from its own lines: ${rebuilt.error.message}`);
  const tree = rebuilt.value;
  const root = round.root.toLowerCase();
  const differences = [
    tree.version === version ? "" : `it is a version ${tree.version} tree, and the round sealed a version ${version} tree`,
    tree.roundId === BigInt(round.id) ? "" : `it is for round ${tree.roundId}, not round ${round.id}`,
    tree.splitVersion === BigInt(round.split_version) ? "" : `it is for split version ${tree.splitVersion}, and the round is at split version ${round.split_version}`,
    tree.rootHex === root ? "" : `its lines hash to root ${tree.rootHex}, and the round sealed root ${root}`,
    tree.lineCount === round.line_count ? "" : `it has ${tree.lineCount} lines, and the round sealed ${round.line_count}`,
    tree.total.toString(10) === round.total ? "" : `its lines add up to ${payoutWords(tree.total, round.denom)}, and the round sealed ${payoutWords(BigInt(round.total), round.denom)}`,
  ].filter((text) => text !== "");
  if (differences.length > 0) return mismatch(`the tree does not match round ${round.id} on chain: ${differences.join("; ")}`);
  // What approvers sign is this hash: recomputed from what the chain holds, never taken from the file.
  const sealed = treeSplitHashHex(BigInt(round.id), BigInt(round.split_version), root, round.line_count, BigInt(round.total), version);
  if (round.split_hash.toLowerCase() !== sealed || tree.splitHashHex !== sealed || !treeMatchesRound(tree, { ...round, root })) {
    return mismatch(`round ${round.id}'s split hash is not the hash of its own root, line count and total; do not approve it`);
  }
  return ok(tree);
}

/** Reads a tree file's JSON; `checkTree` is what makes it worth anything. */
export async function readTreeFile(path: string): Promise<Result<unknown>> {
  let text: string;
  try {
    const { size } = await stat(path);
    if (size > MAX_TREE_BYTES) return validationError("TREE_FILE_INVALID", `${path} is larger than ${MAX_TREE_BYTES / (1024 * 1024)} MB, more than any tree holds`);
    text = await readFile(path, "utf8");
  } catch (error) {
    return validationError("TREE_FILE_UNREADABLE", `the tree file ${path} cannot be read: ${causeOf(error).message}`);
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return validationError("TREE_FILE_INVALID", `${path} is not JSON, so it is not a tree file`);
  }
}

// ---------------------------------------------------------------- an indexer

/** The part of `fetch` this module uses. */
export type TreeFetch = (
  url: string,
  init: { readonly method?: string; readonly headers: Record<string, string>; readonly body?: string; readonly signal: AbortSignal },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

const TREE_TIMEOUT_MS = 30_000;
/** An indexer reads the seal a few seconds after the chain: how often it is asked again, and how far apart. */
const PUBLISH_ATTEMPTS = 6;
const PUBLISH_RETRY_MS = 3_000;

const treeUrl = (indexer: string, roundId: number | bigint): string => `${indexer.replace(/\/+$/, "")}/rounds/${roundId}/tree`;

function refusalOf(status: number, text: string): { readonly code: string; readonly message: string } {
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null;
    if (typeof body?.error?.code === "string") return { code: body.error.code, message: typeof body.error.message === "string" ? body.error.message : body.error.code };
  } catch {
    // Not this API's error shape: the status says what is known.
  }
  return { code: `HTTP_${status}`, message: `HTTP ${status}` };
}

/**
 * Publishes a sealed tree to an indexer (`POST <indexer>/rounds/<id>/tree`),
 * which takes it only when it rebuilds to the sealed root. Waits while the
 * indexer catches up with the seal. Answers whether it was already there.
 */
export async function publishTree(
  indexer: string,
  tree: MerkleTree,
  options: { readonly fetchImpl?: TreeFetch; readonly wait?: (ms: number) => Promise<void> } = {},
): Promise<Result<"stored" | "present">> {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as TreeFetch);
  const wait = options.wait ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const url = treeUrl(indexer, tree.roundId);
  const body = treeFileText(tree);
  let last = "it did not answer";
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await wait(PUBLISH_RETRY_MS);
    let status: number;
    let text: string;
    try {
      const response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, signal: AbortSignal.timeout(TREE_TIMEOUT_MS) });
      status = response.status;
      text = await response.text();
    } catch (error) {
      last = causeOf(error).message;
      continue;
    }
    if (status === 201) return ok("stored");
    if (status === 200) return ok("present");
    const refusal = refusalOf(status, text);
    last = refusal.message;
    // Both mean the indexer has not read this round's seal yet.
    if (refusal.code === "ROUND_NOT_SEALED" || refusal.code === "ROUND_NOT_FOUND") continue;
    if (status >= 400 && status < 500 && status !== 429) return fail("CONFLICT", "TREE_REFUSED", `the indexer at ${indexer} refused the tree: ${refusal.message}`);
  }
  return upstreamError("TREE_NOT_PUBLISHED", `the indexer at ${indexer} did not take the tree: ${last}`, { retryable: true });
}

/** A round's published tree from an indexer, or `undefined` when it has none. */
export async function fetchTree(indexer: string, roundId: number, options: { readonly fetchImpl?: TreeFetch } = {}): Promise<Result<unknown>> {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as TreeFetch);
  try {
    const response = await fetchImpl(treeUrl(indexer, roundId), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TREE_TIMEOUT_MS) });
    const text = await response.text();
    if (response.status === 404) return ok(undefined);
    if (response.status !== 200) return upstreamError("TREE_NOT_READ", `the indexer at ${indexer} answered: ${refusalOf(response.status, text).message}`, { retryable: true });
    return ok(JSON.parse(text) as unknown);
  } catch (error) {
    return upstreamError("TREE_NOT_READ", `the tree of round ${roundId} could not be read from ${indexer}: ${causeOf(error).message}`, { retryable: true });
  }
}
