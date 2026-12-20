/**
 * Claims for Merkle-mode payout rounds (tab-rounds 0.3.0 on).
 *
 * The chain holds only the round's root; the leaves come from the tree the
 * indexer stores. The keeper never trusts the indexer for safety: it rebuilds
 * the tree from the document's lines (`readTreeDocument`, in the version the
 * document names) and uses it only when it matches the chain round's tree
 * version, sealed root, line count, total and split version
 * (`treeMatchesRound`); the claims then carry that version's proofs. Which leaves are paid or skipped comes from
 * the contract's `claims` query, never from the index.
 *
 * - Pending leaves are claimed in batches of at most 50 (`claimBatches`).
 * - A skipped leaf (no ID, inactive, region, KYC) may qualify later, so it is
 *   claimed again, but at most once per `claimRetrySecs` of block time.
 * - A refused batch is split in halves, down to single leaves, so one bad
 *   leaf (an unreadable ME ID, a blocked account, a DID already paid at
 *   another leaf) never holds up the others. A leaf refused on its own is
 *   recorded with the contract's reason and left alone for `claimRetrySecs`;
 *   a leaf someone else paid meanwhile is not.
 * - Any other outcome (the send budget used, a dry run, a broadcast still
 *   pending, no key) ends the round's claims for this tick.
 */

import type { TabRoundsContractTypes } from "@tabai/chain/node";
import { claimBatches, readTreeDocument, treeMatchesRound, type ClaimInput, type MerkleTree, type TabError } from "@tabai/shared";

import type { KeeperChain } from "./chain.js";
import type { KeeperFeed } from "./feed.js";

/** What the keeper remembers about Merkle rounds between ticks. */
export interface ClaimMemory {
  /** The last tree accepted per round; checked against the chain round again on every use. */
  readonly trees: Map<number, MerkleTree>;
  /** Block time this keeper last claimed each leaf, by `round/version/index`. */
  readonly tried: Map<string, number>;
  /** Leaves the contract refused on their own: when and why, by `round/version/index`. */
  readonly refused: Map<string, { readonly at: number; readonly reason: string }>;
  /**
   * Rounds whose every leaf is processed and whose skipped leaves all wait
   * for their retry, by `round/version`: until when nothing is due, so the
   * `claims` pages are not read again on every tick.
   */
  readonly quiet: Map<string, { readonly until: number; readonly waiting: number }>;
}

export const newClaimMemory = (): ClaimMemory => ({ trees: new Map(), tried: new Map(), refused: new Map(), quiet: new Map() });

/** Least block time between two claims of one skipped or refused leaf. */
export const DEFAULT_CLAIM_RETRY_SECS = 1_800;
/** The contract's largest query page. */
export const CLAIMS_PAGE = 100;
/**
 * Refusals that concern the message itself, so a smaller batch can get
 * through: the contract's refusal (`classifyTxFailure` maps a wasm revert in
 * simulation to `CONTRACT_ERROR`), an unclassified chain refusal, and running
 * out of gas. Anything else (a node down, fees, the account) is not split.
 */
const SPLITTABLE = new Set(["CONTRACT_ERROR", "TX_REFUSED", "OUT_OF_GAS"]);

/**
 * `claim` runs while a Merkle round is approved, before `pay_by`, with a leaf
 * not yet paid: pending (`processed < line_count`) or skipped (`skipped > 0`).
 */
export const claimable = (round: TabRoundsContractTypes.RoundInfo, now: number): boolean =>
  round.mode === "merkle" &&
  round.status === "approved" &&
  now < round.pay_by &&
  round.line_count > 0 &&
  (round.processed < round.line_count || BigInt(round.skipped) > 0n);

export const leafKey = (roundId: number, splitVersion: number, index: number): string => `${roundId}/${splitVersion}/${index}`;

/** `indices` for a report: a short list, or a count with the range. */
export function describeLeaves(indices: readonly number[]): string {
  if (indices.length === 1) return `leaf ${indices[0]}`;
  if (indices.length <= 5) return `leaves ${indices.join(", ")}`;
  return `${indices.length} leaves from ${indices[0]} to ${indices[indices.length - 1]}`;
}

/** What one `act` call reported, as far as claims need it. */
export interface ActOutcome {
  readonly outcome: string;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ClaimContext {
  readonly chain: KeeperChain;
  readonly feed: KeeperFeed;
  readonly memory: ClaimMemory;
  readonly contract: string;
  /** The chain's clock: the head's block time. */
  readonly now: number;
  readonly retrySecs: number;
  readonly act: (target: string, msg: TabRoundsContractTypes.ExecuteMsg) => Promise<ActOutcome>;
  readonly skip: (target: string, reason: string) => void;
  readonly error: (stage: string, error: Pick<TabError, "code" | "message">) => void;
}

/** The tree to claim from: the remembered one while it still matches the chain round, else the indexer's, checked. */
async function treeFor(ctx: ClaimContext, round: TabRoundsContractTypes.RoundInfo): Promise<MerkleTree | undefined> {
  const target = `round ${round.id}`;
  // The round's own tree version (absent before tab-rounds 0.4.0: version 1), never the network's.
  const sealed = {
    id: round.id,
    split_version: round.split_version,
    root: round.root,
    line_count: round.line_count,
    total: round.total,
    tree_version: round.tree_version,
  };
  const known = ctx.memory.trees.get(round.id);
  if (known !== undefined && treeMatchesRound(known, sealed)) return known;
  ctx.memory.trees.delete(round.id);
  const fetched = await ctx.feed.tree(round.id);
  if (!fetched.ok) {
    ctx.error(`${target} tree`, fetched.error);
    return undefined;
  }
  if (fetched.value === null) {
    ctx.skip(target, "the indexer holds no tree for the sealed root yet, and the leaves are needed to claim");
    return undefined;
  }
  const tree = readTreeDocument(fetched.value);
  if (!tree.ok) {
    ctx.skip(target, `the indexer's tree was refused: ${tree.error.message}`);
    return undefined;
  }
  if (!treeMatchesRound(tree.value, sealed)) {
    ctx.skip(target, "the indexer's tree does not match the chain round's sealed root, line count, total and split version; it was refused");
    return undefined;
  }
  ctx.memory.trees.set(round.id, tree.value);
  return tree.value;
}

/** Every processed leaf of the round's current split, from the contract, or `undefined` after reporting why not. */
async function processedLeaves(ctx: ClaimContext, round: TabRoundsContractTypes.RoundInfo): Promise<Map<number, TabRoundsContractTypes.LineState> | undefined> {
  const states = new Map<number, TabRoundsContractTypes.LineState>();
  if (round.processed === 0) return states;
  let after: number | undefined;
  for (;;) {
    const page = await ctx.chain.claims(round.id, after, CLAIMS_PAGE);
    if (!page.ok) {
      ctx.error(`round ${round.id} claims`, page.error);
      return undefined;
    }
    if (page.value.split_version !== round.split_version) {
      ctx.error(`round ${round.id} claims`, {
        code: "SPLIT_VERSION_MOVED",
        message: `the claims answer is for split version ${page.value.split_version}, the round is at ${round.split_version}`,
      });
      return undefined;
    }
    for (const status of page.value.claims) states.set(status.index, status.state);
    const last = page.value.claims.at(-1);
    if (page.value.claims.length < CLAIMS_PAGE || last === undefined) return states;
    after = last.index;
  }
}

const isSkipped = (state: TabRoundsContractTypes.LineState): boolean => typeof state === "object" && "skipped" in state;

/**
 * Claims what is due in one Merkle round. Returns whether a claim landed (the
 * caller then reads the round again before judging `close_round`).
 */
export async function claimRound(ctx: ClaimContext, round: TabRoundsContractTypes.RoundInfo): Promise<boolean> {
  const target = `round ${round.id}`;
  const waitingReason = (waiting: number) =>
    `${waiting} skipped ${waiting === 1 ? "leaf waits" : "leaves wait"} for the next retry (every ${ctx.retrySecs} s of block time)`;
  // Every leaf processed and every skipped one waiting: nothing to read until the first retry is due.
  const roundKey = `${round.id}/${round.split_version}`;
  const quiet = ctx.memory.quiet.get(roundKey);
  if (quiet !== undefined && round.processed >= round.line_count && ctx.now < quiet.until) {
    ctx.skip(target, waitingReason(quiet.waiting));
    return false;
  }
  ctx.memory.quiet.delete(roundKey);

  const tree = await treeFor(ctx, round);
  if (tree === undefined) return false;
  const states = await processedLeaves(ctx, round);
  if (states === undefined) return false;

  const key = (index: number) => leafKey(round.id, round.split_version, index);
  const lastTry = (index: number): number =>
    Math.max(ctx.memory.tried.get(key(index)) ?? -Infinity, ctx.memory.refused.get(key(index))?.at ?? -Infinity);
  const due = (index: number): boolean => ctx.now - lastTry(index) >= ctx.retrySecs;
  const pending: number[] = [];
  const retries: number[] = [];
  let waiting = 0;
  let held = 0;
  let nextDue = Infinity;
  for (let index = 0; index < round.line_count; index += 1) {
    const state = states.get(index);
    const refused = ctx.memory.refused.has(key(index));
    if (state === undefined || (!isSkipped(state) && state !== "paid")) {
      if (refused && !due(index)) held += 1;
      else pending.push(index);
    } else if (isSkipped(state)) {
      if (due(index)) retries.push(index);
      else {
        waiting += 1;
        nextDue = Math.min(nextDue, lastTry(index) + ctx.retrySecs);
      }
    }
  }
  if (waiting > 0) ctx.skip(target, waitingReason(waiting));
  if (pending.length === 0 && retries.length === 0 && held === 0 && waiting > 0 && round.processed >= round.line_count) {
    ctx.memory.quiet.set(roundKey, { until: nextDue, waiting });
  }
  if (held > 0) {
    const what = held === 1 ? "leaf refused on its own earlier waits" : "leaves refused on their own earlier wait";
    ctx.skip(target, `${held} ${what} for the next retry (every ${ctx.retrySecs} s of block time)`);
  }

  let landed = false;
  /** Sends one batch; splits a refused one. Returns `false` when the round's claims must stop for this tick. */
  const submit = async (claims: ClaimInput[]): Promise<boolean> => {
    const indices = claims.map((claim) => claim.index);
    const outcome = await ctx.act(`${target} ${describeLeaves(indices)}`, { claim: { round_id: round.id, claims } });
    if (outcome.outcome === "sent") {
      landed = true;
      for (const index of indices) {
        ctx.memory.tried.set(key(index), ctx.now);
        ctx.memory.refused.delete(key(index));
      }
      return true;
    }
    if (outcome.outcome !== "refused" || !SPLITTABLE.has(outcome.error?.code ?? "")) return false;
    if (claims.length > 1) {
      const half = Math.ceil(claims.length / 2);
      return (await submit(claims.slice(0, half))) && submit(claims.slice(half));
    }
    const index = indices[0] as number;
    const reason = outcome.error?.message ?? "refused";
    // Someone else may have paid it since the claims were read: nothing to record.
    const state = await ctx.chain.claimState(round.id, index);
    if (state.ok && state.value === "paid") return true;
    ctx.memory.refused.set(key(index), { at: ctx.now, reason });
    ctx.skip(`${target} leaf ${index}`, `refused on its own (${reason}); the other leaves are claimed around it, and it is tried again after ${ctx.retrySecs} s`);
    return true;
  };

  for (const batch of claimBatches(tree, [...pending, ...retries])) {
    if (!(await submit(batch))) break;
  }
  return landed;
}

/** Forgets rounds the feed no longer lists, so the memory stays bounded. */
export function pruneClaimMemory(memory: ClaimMemory, live: ReadonlySet<number>): void {
  for (const id of memory.trees.keys()) if (!live.has(id)) memory.trees.delete(id);
  for (const map of [memory.tried, memory.refused, memory.quiet]) {
    for (const entry of map.keys()) if (!live.has(Number(entry.slice(0, entry.indexOf("/"))))) map.delete(entry);
  }
}
