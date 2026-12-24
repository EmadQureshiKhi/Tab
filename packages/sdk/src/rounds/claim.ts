/**
 * Pays people out of an approved Merkle round. Anyone may send it: the chain
 * pays each person at the address in the tree, checks the proof, and reads
 * their ME ID again, so whoever sends pays only the network fee and can steer
 * nothing.
 */

import { CHAIN_ERROR, eventsNamed, readTabEvents, type MeSigningClient, type SendOptions, type TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { claimInput, isMeAddress, leafIndicesOf, MAX_CLAIMS_PER_CALL, ok, type MerkleTree, type Result, type TabError } from "@tabai/shared";

import { fail, notFoundError, upstreamError, validationError } from "../errors.js";
import { readReached, readRound, type RoundsContext } from "./reads.js";
import { pooled, skipReasonOf, type SkipReason } from "./standing.js";
import { checkTree, type RoundInfo } from "./tree.js";

/** Signs one contract call: a `MeSigningClient`, or a stand-in. */
export type RoundsSender = Pick<MeSigningClient, "address" | "executeContract">;

/** Leaves sent in one transaction unless told otherwise: room in a block for other people, and a small loss if one leaf is refused. */
export const DEFAULT_CLAIM_BATCH = 25;

export interface ClaimLine {
  readonly index: number;
  readonly address: string;
  readonly did: string;
  /** Base units. */
  readonly amount: bigint;
}

export interface ClaimPlan {
  readonly round: RoundInfo;
  readonly tree: MerkleTree;
  /** Lines the chain has not reached yet, and skipped ones whose ME ID qualifies now. */
  readonly ready: readonly ClaimLine[];
  readonly readyTotal: bigint;
  /** Of `ready`, those the chain would skip now. Sending them records the reason on chain and pays nobody. */
  readonly wouldSkip: readonly (ClaimLine & { readonly reason: SkipReason; readonly words: string })[];
  /** Skipped on chain, and still not qualifying. */
  readonly stillSkipped: readonly (ClaimLine & { readonly reason: SkipReason; readonly words: string })[];
  readonly alreadyPaid: number;
}

const lineOf = (tree: MerkleTree, index: number): ClaimLine => {
  const line = tree.lines[index];
  return { index, address: line?.address ?? "", did: line?.did ?? "", amount: BigInt(line?.amount ?? "0") };
};

/**
 * Works out who can be paid now, from the checked tree, what the chain has
 * paid already, and each remaining person's live ME ID. Sends nothing.
 */
export async function planClaim(context: RoundsContext, roundId: number, document: unknown, options: { readonly payee?: string } = {}): Promise<Result<ClaimPlan>> {
  const read = await readRound(context, roundId);
  if (!read.ok) return read;
  const { round } = read.value;
  if (round.mode !== "merkle") return fail("CONFLICT", "ROUND_KEEPS_LINES_ON_CHAIN", `round ${roundId} keeps its lines on chain and is paid with the contract's pay message, not with claims`);
  const checked = checkTree(document, round);
  if (!checked.ok) return checked;
  const tree = checked.value;
  if (round.status !== "approved") return fail("CONFLICT", "ROUND_NOT_APPROVED", `round ${roundId} is ${round.status}; people are paid once ${round.quorum} approvers have approved it and before it closes`);
  if (context.now() >= round.pay_by) return fail("CONFLICT", "PAY_WINDOW_CLOSED", `round ${roundId}'s payout deadline has passed; closing it returns what is left`);

  let wanted: number[];
  if (options.payee === undefined) wanted = tree.lines.map((_, index) => index);
  else {
    if (!isMeAddress(options.payee)) return validationError("ADDRESS_INVALID", `"${options.payee}" is not a me1 address`);
    wanted = leafIndicesOf(tree, options.payee);
    if (wanted.length === 0) return notFoundError("PAYEE_NOT_IN_ROUND", `round ${roundId} pays nothing to ${options.payee}`);
  }
  const reached = await readReached(context, round);
  if (!reached.ok) return reached;
  const states = new Map(reached.value.map((line) => [line.index, line]));
  const open = wanted.filter((index) => states.get(index)?.state !== "paid");

  const lookups = await pooled(open, 8, (index) => context.readId(tree.lines[index]?.address ?? ""));
  const ready: ClaimLine[] = [];
  const wouldSkip: ClaimPlan["wouldSkip"][number][] = [];
  const stillSkipped: ClaimPlan["stillSkipped"][number][] = [];
  for (const [at, index] of open.entries()) {
    const lookup = lookups[at];
    const line = lineOf(tree, index);
    if (lookup === undefined || !lookup.ok) return upstreamError("ME_ID_UNREADABLE", `the ME ID of ${line.address} could not be read; run this again${lookup === undefined ? "" : `: ${lookup.error.message}`}`, { retryable: true });
    const { skip, words } = skipReasonOf(lookup.value, { region: round.region, minKyc: round.min_kyc }, line.did);
    if (skip === undefined) ready.push(line);
    else if (states.get(index)?.state === "skipped") stillSkipped.push({ ...line, reason: skip, words });
    else {
      ready.push(line);
      wouldSkip.push({ ...line, reason: skip, words });
    }
  }
  const skipping = new Set(wouldSkip.map((line) => line.index));
  const readyTotal = ready.reduce((sum, line) => sum + (skipping.has(line.index) ? 0n : line.amount), 0n);
  return ok({ round, tree, ready, readyTotal, wouldSkip, stillSkipped, alreadyPaid: wanted.length - open.length });
}

export interface ClaimResult {
  readonly paid: readonly ClaimLine[];
  readonly paidTotal: bigint;
  readonly skipped: readonly (ClaimLine & { readonly reason: SkipReason })[];
  /** Lines the contract refused on their own, with its words; the rest went through without them. */
  readonly refused: readonly (ClaimLine & { readonly message: string })[];
  readonly txs: readonly { readonly hash: string; readonly lines: number }[];
  /** Why it stopped before every line was sent. Run it again: what is paid is never paid twice. */
  readonly stopped?: TabError;
}

/**
 * Sends a plan's lines in batches. A batch the contract refuses is halved
 * until the line at fault stands alone, so one of them holds up nobody else.
 * Anything else that goes wrong stops the run with what was done so far, and
 * running it again picks up the rest.
 */
export async function sendClaims(
  context: RoundsContext,
  signer: RoundsSender,
  plan: ClaimPlan,
  options: { readonly batch?: number; readonly send?: Pick<SendOptions, "feeGranter">; readonly onBatch?: (done: { readonly hash: string; readonly lines: number }) => void } = {},
): Promise<Result<ClaimResult>> {
  const size = options.batch ?? DEFAULT_CLAIM_BATCH;
  if (!Number.isInteger(size) || size < 1 || size > MAX_CLAIMS_PER_CALL) return validationError("BATCH_INVALID", `a batch is 1 to ${MAX_CLAIMS_PER_CALL} lines`);
  const { tree, round } = plan;
  const paid: ClaimLine[] = [];
  const skipped: ClaimResult["skipped"][number][] = [];
  const refused: ClaimResult["refused"][number][] = [];
  const txs: ClaimResult["txs"][number][] = [];
  const finish = (stopped?: TabError): Result<ClaimResult> =>
    ok({ paid, paidTotal: paid.reduce((sum, line) => sum + line.amount, 0n), skipped, refused, txs, ...(stopped === undefined ? {} : { stopped }) });

  const queue: ClaimLine[][] = [];
  for (let at = 0; at < plan.ready.length; at += size) queue.push(plan.ready.slice(at, at + size));
  for (let batch = queue.shift(); batch !== undefined; batch = queue.shift()) {
    const claims = batch.flatMap((line) => claimInput(tree, line.index) ?? []);
    const message: Rounds.ExecuteMsg = { claim: { round_id: round.id, claims } };
    const sent = await signer.executeContract(context.contract, message, [], options.send ?? {});
    if (sent.ok) {
      const events = readTabEvents(sent.value.events, [context.contract]).events;
      for (const event of eventsNamed(events, "line_paid")) paid.push(lineOf(tree, Number(event.attributes.index)));
      for (const event of eventsNamed(events, "line_skipped")) skipped.push({ ...lineOf(tree, Number(event.attributes.index)), reason: event.attributes.reason as SkipReason });
      const done = { hash: sent.value.hash, lines: batch.length };
      txs.push(done);
      options.onBatch?.(done);
      continue;
    }
    if (sent.error.code !== CHAIN_ERROR.contractError) return finish(sent.error);
    // The round closing, or its deadline passing, refuses every batch alike: find that out once rather than line by line.
    const now = await readRound(context, round.id);
    if (!now.ok) return finish(now.error);
    if (now.value.round.status !== "approved" || context.now() >= round.pay_by) return finish(sent.error);
    const reached = await readReached(context, round);
    if (!reached.ok) return finish(reached.error);
    // Somebody else, a keeper perhaps, may have claimed some of these in the meantime.
    const settled = new Set(reached.value.filter((line) => line.state === "paid").map((line) => line.index));
    const rest = batch.filter((line) => !settled.has(line.index));
    if (rest.length < batch.length) {
      if (rest.length > 0) queue.unshift(rest);
      continue;
    }
    if (batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      queue.unshift(batch.slice(0, half), batch.slice(half));
      continue;
    }
    const [line] = batch as [ClaimLine];
    refused.push({ ...line, message: String(sent.error.details?.["contractMessage"] ?? sent.error.message) });
  }
  return finish();
}
