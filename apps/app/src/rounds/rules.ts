/**
 * The payout rules of a round, as the contract applies them, so the round
 * screen offers only what the contract will take.
 *
 * - `pay` walks pending lines from the cursor, 50 at a time, after quorum and
 *   before `pay_by`. An ME ID read that fails aborts it, so it can stay stuck
 *   at one line; `pay_lines` then pays named lines around it.
 * - `pay_lines` also retries a skipped line until the round closes, moving its
 *   amount from skipped to paid.
 * - Before `pay_by`, an approved round closes only when every line is paid; a
 *   round without quorum closes from `approve_by`; any round from `pay_by`.
 * - The round is done when `processed` (paid or skipped) equals `line_count`.
 */

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";

export const MAX_LINES_PER_CALL = 50;
export const MAX_APPROVE_WINDOW_SECS = 21 * 86_400;
export const MIN_PAY_WINDOW_SECS = 60;
export const MAX_PAY_WINDOW_SECS = 7 * 86_400;
export const MIN_QUORUM = 2;

export interface RoundActions {
  /** `pay` from the cursor is open. */
  readonly pay: boolean;
  /** Skipped lines `pay_lines` may retry, at most one call's worth. */
  readonly retrySkipped: readonly number[];
  /** Pending lines after the cursor, for paying around a line `pay` is stuck on. */
  readonly payAround: readonly number[];
  readonly close: { readonly allowed: boolean; readonly reason: string | undefined };
}

const isSkipped = (state: Rounds.LineState): boolean => typeof state === "object";

export function roundActions(round: Rounds.RoundInfo, lines: readonly Rounds.Line[], now: number | undefined): RoundActions {
  const ended = round.status === "closed" || round.status === "cancelled";
  const payable = round.status === "approved" && now !== undefined && now < round.pay_by;
  // A Merkle round lists no lines on chain: its leaves are paid by claims, and it is fully paid when
  // every leaf is processed and the paid amount is the sealed total (nothing skipped).
  const merkle = round.mode === "merkle";
  const pending = merkle ? [] : lines.filter((line) => line.state === "pending");
  const allPaid = merkle
    ? round.line_count > 0 && round.processed >= round.line_count && round.paid === round.total && round.skipped === "0"
    : round.line_count > 0 && lines.length === round.line_count && lines.every((line) => line.state === "paid");
  let close: RoundActions["close"];
  if (ended) close = { allowed: false, reason: undefined };
  else if (now === undefined) close = { allowed: false, reason: "Waiting for the chain's time." };
  else if (now >= round.pay_by) close = { allowed: true, reason: undefined };
  else if (round.status !== "approved" && now >= round.approve_by) close = { allowed: true, reason: undefined };
  else if (round.status === "approved" && allPaid) close = { allowed: true, reason: undefined };
  else if (round.status === "approved") close = { allowed: false, reason: "Before the pay-by deadline a round closes only when every line is paid, so a skipped payee keeps their chance." };
  else close = { allowed: false, reason: undefined };
  return {
    pay: payable && pending.some((line) => line.index >= round.cursor),
    retrySkipped: payable && !merkle ? lines.filter((line) => isSkipped(line.state)).map((line) => line.index).slice(0, MAX_LINES_PER_CALL) : [],
    payAround: payable ? pending.filter((line) => line.index > round.cursor).map((line) => line.index).slice(0, MAX_LINES_PER_CALL) : [],
    close,
  };
}
