/**
 * What each payment of a sealed round is for. The tree holds only the hash of
 * each note, so an approver reads the notes on the list the creator hands them,
 * and this holds that list against the tree: every address, amount and note.
 */

import { ok, type MerkleTree, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import { sha256Hex } from "../hash.js";
import { quoted } from "../text.js";
import { payoutWords, type Payout, type PayoutList } from "./payouts.js";

/** A payout list that agrees with a sealed tree. */
export interface TreeNotes {
  /** The note of each line of the tree, in the tree's order; empty where there is none. */
  readonly notes: readonly string[];
  /** People on the list whom the tree does not pay, because the creator left them out. */
  readonly notPaid: readonly Payout[];
}

/** The hash a line carries when it has no note. */
export const NO_NOTE = sha256Hex("");

/** The most differences one refusal spells out. */
const DIFFERENCES_SHOWN = 12;

/**
 * Holds a payout list against a tree that `checkTree` has already matched with
 * the chain. Answers each line's note, or every difference in words.
 */
export function checkNotes(tree: MerkleTree, denom: string, list: Pick<PayoutList, "payouts" | "denom">): Result<TreeNotes> {
  const listed = new Map(list.payouts.map((payout) => [payout.address, payout]));
  const paid = new Set<string>();
  const notes: string[] = [];
  const differences: string[] = list.denom === denom ? [] : [`the list is in ${list.denom}, and the round pays ${denom}`];
  for (const { address, did, amount, note_hash: noteHash } of tree.lines) {
    const payout = listed.get(address);
    const sealed = payoutWords(BigInt(amount), denom);
    if (payout === undefined) differences.push(`the round pays ${address} ${sealed}, who is not on the list`);
    else if (paid.has(address)) differences.push(`the round pays ${address} a second time, ${sealed}`);
    else {
      if (payout.amount !== BigInt(amount)) differences.push(`the list pays ${address} ${payoutWords(payout.amount, denom)}, and the round ${sealed}`);
      if (payout.did !== undefined && payout.did !== did) differences.push(`the list pays ME ID ${payout.did} at ${address}, and the round ME ID ${did}`);
      if (sha256Hex(payout.note) !== noteHash.toLowerCase()) differences.push(`the note for ${address} is ${quoted(payout.note)} on the list, which is not the note the round sealed`);
      notes.push(payout.note);
    }
    paid.add(address);
  }
  if (differences.length > 0) {
    const named = differences.length <= DIFFERENCES_SHOWN ? differences : [...differences.slice(0, DIFFERENCES_SHOWN), `and ${differences.length - DIFFERENCES_SHOWN} more`];
    return fail("CONFLICT", "LIST_MISMATCH", `the payout list is not the one round ${tree.roundId} sealed: ${named.join("; ")}`);
  }
  return ok({ notes, notPaid: list.payouts.filter((payout) => !paid.has(payout.address)) });
}
