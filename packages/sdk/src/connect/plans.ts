/**
 * Plans on a customer key: which period it is, through when it was paid, and the
 * charge of the one that is due.
 *
 * The terms a customer approved stand on chain in the key's label, and they can
 * rewrite that label. So it only ever decides that nothing is charged: under
 * other terms than the site's own. How long a payment lasts is never read from
 * it. That is part of what the key was made for ({@link planConnection}).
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

import { MAX_PLAN_PAYMENTS, periodAt, periodStart, readPlanLabel, sameTerms, type PlanEvery, type PlanTerms, type TabBook } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import type { Approval, Approvals } from "./approvals.js";

const PLAN = "plan:";
/**
 * Which connection a plan is, for its key: its id and how often it is paid, so
 * the time a payment covers can never be read as another. A plan that is paid
 * at another pace has keys of its own, and nobody has approved it yet.
 */
export const planConnection = (id: string, every: PlanEvery): string => `${PLAN}${id}/${every}`;
/** The plan's id in a connection, or undefined when it is not a plan's. */
export const planOf = (connection: string): string | undefined => (connection.startsWith(PLAN) ? connection.slice(PLAN.length, connection.lastIndexOf("/")) : undefined);

/** One approval of a plan, with its place in time. */
export interface PlanTime {
  /** What was approved, as its label on chain says now; undefined when it says no plan. */
  readonly terms: PlanTerms | undefined;
  /** How long one payment lasts. */
  readonly every: PlanEvery;
  /** When its first period begins, in Unix seconds. */
  readonly start: number;
  /** How many periods were paid. */
  readonly paid: number;
  /** When what was paid ends, under this approval or an earlier one; 0 when nothing ever was. */
  readonly paidThrough: number;
}

/** What an approval adds to the time paid before it. */
function timeOf(approval: Approval, every: PlanEvery, nonce: bigint, paidBefore: number): PlanTime {
  const start = Math.max(approval.info.added_at, paidBefore);
  const paid = Number(nonce > BigInt(MAX_PLAN_PAYMENTS) ? MAX_PLAN_PAYMENTS : nonce);
  return { terms: readPlanLabel(approval.info.label), every, start, paid, paidThrough: paid === 0 ? paidBefore : periodStart(start, every, paid + 1) };
}

/** Past this, no charge that was on its way when an approval was replaced can land any more: tab-book takes no claim that is over an hour old. */
const SETTLED_SECS = 3_900;

export interface PlanTimesContext {
  readonly approvals: Pick<Approvals, "read">;
  readonly book: Pick<TabBook, "nonce">;
  readonly serviceId: string;
  /** Unix seconds. */
  readonly seconds: () => number;
}

export function createPlanTimes({ approvals, book, serviceId, seconds }: PlanTimesContext) {
  /** Through when each approval that was replaced a while ago had been paid: it can be paid no further. */
  const settled = new Map<string, number>();

  return {
    /** The place in time of the newest approval of a plan paid `every` so often; `nonce` is its last one. */
    async of(newest: Approval, every: PlanEvery, nonce: bigint): Promise<Result<PlanTime>> {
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
        if (one.value !== undefined) paidBefore = timeOf(one.value[0], every, one.value[1], paidBefore).paidThrough;
        const after = earlier[index + 1];
        const replacedAt = after === undefined ? newest.info.added_at : after.ok ? after.value?.[0].info.added_at : undefined;
        if (replacedAt === undefined || replacedAt + SETTLED_SECS > seconds()) continue;
        if (settled.size >= 10_000) settled.clear();
        settled.set(id(from + 1 + index), paidBefore);
      }
      return ok(timeOf(newest, every, nonce, paidBefore));
    },
  };
}

/** The period to charge now, or `null`: before the first, after the last, already paid, or under other terms than were approved. */
export function periodDue(time: PlanTime, offered: PlanTerms, now: number): number | null {
  if (time.every !== offered.every || !sameTerms(time.terms, offered)) return null;
  const period = periodAt(time.start, offered, now);
  return period >= 1 && period <= offered.payments && period > time.paid ? period : null;
}

/** The same approval once `period` is paid. */
export const paidUpTo = (time: PlanTime, period: number): PlanTime => ({ ...time, paid: period, paidThrough: periodStart(time.start, time.every, period + 1) });

/** When the next payment falls due, or `null` when none is left. A period nobody asked for is passed over, so the next is never in the past. */
export function nextPayment({ terms, every, start, paid }: PlanTime, now: number): number | null {
  if (terms === undefined) return null;
  const period = Math.max(periodAt(start, { every, payments: terms.payments }, now), paid + 1, 1);
  return period > terms.payments ? null : Math.max(periodStart(start, every, period), now);
}
