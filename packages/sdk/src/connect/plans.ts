/**
 * Plans on a customer key: which period it is, through when it was paid, and the
 * charge of the one that is due.
 *
 * A period's charge carries the period's number as its nonce, which tab-book
 * takes once and only upwards, so the last nonce is how many periods were paid
 * and no period is paid twice, however often or from however many servers it is
 * asked for.
 *
 * Periods are counted from the moment of approval, or from the end of what was
 * paid under the approval before it, so nobody who comes back early pays for a
 * day twice.
 */

import { periodAt, periodStart, readPlanLabel, sameTerms, type PlanTerms, type TabBook } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import type { Approval, Approvals } from "./approvals.js";

/** One approval of a plan, with its place in time. */
export interface PlanTime {
  /** What was approved, as its label on chain says; undefined when it says no plan. */
  readonly terms: PlanTerms | undefined;
  /** When its first period begins, in Unix seconds. */
  readonly start: number;
  /** How many periods were paid. */
  readonly paid: number;
  /** When what was paid ends, under this approval or an earlier one; 0 when nothing ever was. */
  readonly paidThrough: number;
}

/** What an approval adds to the time paid before it. */
function timeOf(approval: Approval, nonce: bigint, paidBefore: number): PlanTime {
  const terms = readPlanLabel(approval.info.label);
  const start = Math.max(approval.info.added_at, paidBefore);
  const paid = terms === undefined ? 0 : Number(nonce > BigInt(terms.payments) ? terms.payments : nonce);
  return { terms, start, paid, paidThrough: terms === undefined || paid === 0 ? paidBefore : periodStart(start, terms.every, paid + 1) };
}

export function createPlanTimes({ approvals, book, serviceId }: { readonly approvals: Pick<Approvals, "read">; readonly book: Pick<TabBook, "nonce">; readonly serviceId: string }) {
  /** Through when each approval that was replaced had been paid: it can be paid no further. */
  const settled = new Map<string, number>();

  return {
    /** The place in time of the newest approval; `nonce` is its last one. */
    async of(newest: Approval, nonce: bigint): Promise<Result<PlanTime>> {
      const { customer, connection, generation } = newest.key;
      const id = (at: number): string => JSON.stringify([customer, connection, at]);
      let from = generation - 1;
      while (from > 0 && !settled.has(id(from))) from -= 1;
      let paidBefore = settled.get(id(from)) ?? 0;
      const earlier = await Promise.all(
        Array.from({ length: generation - 1 - from }, async (_, index): Promise<Result<readonly [Approval, bigint] | undefined>> => {
          const approval = await approvals.read(customer, connection, from + 1 + index);
          if (!approval.ok || approval.value === undefined) return approval.ok ? ok(undefined) : approval;
          const last = await book.nonce(approval.value.info.address, serviceId);
          return last.ok ? ok([approval.value, last.value] as const) : last;
        }),
      );
      for (const [index, one] of earlier.entries()) {
        if (!one.ok) return one;
        if (one.value !== undefined) paidBefore = timeOf(...one.value, paidBefore).paidThrough;
        if (settled.size >= 10_000) settled.clear();
        settled.set(id(from + 1 + index), paidBefore);
      }
      return ok(timeOf(newest, nonce, paidBefore));
    },
  };
}

/** The period to charge now, or `null`: before the first, after the last, already paid, or under other terms than were approved. */
export function periodDue(time: PlanTime, offered: PlanTerms, now: number): number | null {
  if (time.terms === undefined || !sameTerms(time.terms, offered)) return null;
  const period = periodAt(time.start, time.terms, now);
  return period >= 1 && period <= time.terms.payments && period > time.paid ? period : null;
}

/** The same approval once `period` is paid. */
export const paidUpTo = (time: PlanTime, period: number): PlanTime =>
  time.terms === undefined ? time : { ...time, paid: period, paidThrough: periodStart(time.start, time.terms.every, period + 1) };

/** When the next payment falls due, or `null` when none is left. A period nobody asked for is passed over, so the next is never in the past. */
export function nextPayment({ terms, start, paid }: PlanTime, now: number): number | null {
  if (terms === undefined) return null;
  const period = Math.max(periodAt(start, terms, now), paid + 1, 1);
  return period > terms.payments ? null : Math.max(periodStart(start, terms.every, period), now);
}
