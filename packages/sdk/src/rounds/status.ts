/** Where a round stands, in one answer: approvals, payments, skips with their reasons, deadlines and the money left. */

import { ok, type MerkleTree, type Result } from "@tabai/shared";

import { readApprovals, readReached, readRound, type ReachedLine, type RoundsContext } from "./reads.js";
import { checkTree, type RoundInfo } from "./tree.js";

/** What can be done next, and by whom. */
export type RoundNext =
  /** The creator has not sealed a split yet. */
  | "seal"
  /** Approvers are still needed. */
  | "approve"
  /** Approved: payees can be paid. */
  | "claim"
  /** Everyone reached is paid or skipped, and skipped people may still come to qualify until the payout deadline. */
  | "wait"
  /** Anyone can close it, which returns what is left. */
  | "close"
  /** Closed or cancelled. */
  | "done";

export interface RoundLine extends ReachedLine {
  readonly did?: string;
}

export interface RoundStatusReport {
  readonly roundId: number;
  readonly contract: string;
  readonly mode: "merkle" | "lines";
  readonly state: RoundInfo["status"];
  readonly next: RoundNext;
  readonly title: string;
  readonly creator: string;
  readonly region: string;
  readonly minKyc: number;
  readonly denom: string;
  /** Base units. */
  readonly pool: bigint;
  /** What the sealed split pays in full. */
  readonly total: bigint;
  readonly paid: bigint;
  /** Held for skipped lines until the round closes. */
  readonly skipped: bigint;
  /** Still in the round: the pool less what was paid, or nothing once it is over. */
  readonly left: bigint;
  /** What went back when it ended. */
  readonly returned: bigint;
  readonly refundTo: string;
  /** Who gets back what is not paid out. */
  readonly returnRule: "refund_to" | "pro_rata";
  readonly quorum: number;
  readonly approved: readonly { readonly address: string; readonly at: number }[];
  readonly notApproved: readonly string[];
  readonly lineCount: number;
  readonly paidLines: number;
  readonly skippedLines: readonly RoundLine[];
  readonly waitingLines: number;
  /** Unix seconds. */
  readonly approveBy: number;
  readonly payBy: number;
  readonly splitHash?: string;
  readonly root?: string;
  readonly treeVersion?: number;
}

function nextOf(round: RoundInfo, now: number): RoundNext {
  switch (round.status) {
    case "closed":
    case "cancelled":
      return "done";
    case "approved":
      if (now >= round.pay_by || (round.processed >= round.line_count && round.skipped === "0")) return "close";
      return round.processed >= round.line_count ? "wait" : "claim";
    default:
      if (now >= round.approve_by) return "close";
      return round.status === "sealed" ? "approve" : "seal";
  }
}

/** Reads a round's standing. A tree names the people behind the line numbers of a Merkle round; it is checked first. */
export async function readStatus(context: RoundsContext, roundId: number, document?: unknown): Promise<Result<RoundStatusReport>> {
  const read = await readRound(context, roundId);
  if (!read.ok) return read;
  const { round } = read.value;
  let tree: MerkleTree | undefined;
  if (document !== undefined) {
    const checked = checkTree(document, round);
    if (!checked.ok) return checked;
    tree = checked.value;
  }
  const approvals = await readApprovals(context, roundId);
  if (!approvals.ok) return approvals;
  const reached = await readReached(context, round);
  if (!reached.ok) return reached;
  const given = new Set(approvals.value.map((approval) => approval.address));
  const over = round.status === "closed" || round.status === "cancelled";
  const pool = BigInt(round.pool);
  const paid = BigInt(round.paid);
  const skippedLines = reached.value
    .filter((line) => line.state === "skipped")
    .map((line): RoundLine => {
      const leaf = tree?.lines[line.index];
      return leaf === undefined ? line : { ...line, address: leaf.address, did: leaf.did, amount: leaf.amount };
    });
  const paidLines = reached.value.length - skippedLines.length;
  return ok({
    roundId,
    contract: context.contract,
    mode: round.mode ?? "lines",
    state: round.status,
    next: nextOf(round, context.now()),
    title: round.title,
    creator: round.creator,
    region: round.region,
    minKyc: round.min_kyc,
    denom: round.denom,
    pool,
    total: BigInt(round.total),
    paid,
    skipped: BigInt(round.skipped),
    left: over ? 0n : pool - paid,
    returned: over ? pool - paid : 0n,
    refundTo: round.refund_to,
    returnRule: round.return_rule ?? "refund_to",
    quorum: round.quorum,
    approved: approvals.value.map((approval) => ({ address: approval.address, at: approval.approved_at })),
    notApproved: round.approvers.map((approver) => approver.address).filter((address) => !given.has(address)),
    lineCount: round.line_count,
    paidLines,
    skippedLines,
    waitingLines: Math.max(0, round.line_count - reached.value.length),
    approveBy: round.approve_by,
    payBy: round.pay_by,
    ...(typeof round.split_hash === "string" ? { splitHash: round.split_hash } : {}),
    ...(typeof round.root === "string" ? { root: round.root } : {}),
    ...(typeof round.root === "string" ? { treeVersion: round.tree_version ?? 1 } : {}),
  });
}
