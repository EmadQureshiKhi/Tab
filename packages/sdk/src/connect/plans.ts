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
 *
 * A payment that was given back after a dispute pays for nothing any more. Its
 * period is not charged again, since its nonce is taken: the plan goes on with
 * the next one, or at once under a new approval. An approval that was made
 * before the money went back keeps its place in time, so what somebody paid
 * under it never gets shorter.
 */

import { MAX_PLAN_PAYMENTS, periodAt, periodStart, readPlanLabel, sameTerms, type PlanEvery, type PlanTerms, type TabBook } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import type { Approval, Approvals } from "./approvals.js";
import { unheard, type Charges } from "./charges.js";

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
  /** Whether the time now was paid, and the payment given back since: nothing more can be charged for it. */
  readonly givenBack: boolean;
}

/** The last payment made under an approval, or under one before it. */
interface Payment {
  readonly did: string;
  /** The customer key it was charged to. */
  readonly agent: string;
  /** The period it paid. */
  readonly from: number;
  readonly end: number;
  /** Through when was paid before it: 0 when nothing was. */
  readonly before: number;
}

type GivenBackAt = (payment: Payment) => Promise<Result<number | null>>;

const paidPeriods = (nonce: bigint): number => Number(nonce > BigInt(MAX_PLAN_PAYMENTS) ? MAX_PLAN_PAYMENTS : nonce);

const paymentOf = ({ info }: Approval, start: number, every: PlanEvery, paid: number, paidBefore: number): Payment => ({
  did: info.did,
  agent: info.address,
  from: periodStart(start, every, paid),
  end: periodStart(start, every, paid + 1),
  before: paid === 1 ? paidBefore : periodStart(start, every, paid),
});

/** Past this, no charge that was on its way when an approval was replaced can land any more: tab-book takes no claim that is over an hour old. */
const SETTLED_SECS = 3_900;

export interface PlanTimesContext {
  readonly approvals: Pick<Approvals, "read">;
  readonly book: Pick<TabBook, "nonce">;
  readonly charges: Pick<Charges, "givenBackAt" | "refundsOf">;
  readonly serviceId: string;
  /** Unix seconds. */
  readonly seconds: () => number;
}

export function createPlanTimes({ approvals, book, charges, serviceId, seconds }: PlanTimesContext) {
  /** The last payment as of each approval that was replaced a while ago: it can be paid no further. */
  const settled = new Map<string, Payment | null>();

  /** Through when somebody had paid, as it stood at `at`, when they approved the plan anew. */
  const paidAt = async (payment: Payment | null, at: number, givenBackAt: GivenBackAt): Promise<Result<number>> => {
    // Over by then, so nothing hangs on whether it was given back.
    if (payment === null || payment.end <= at) return ok(payment?.end ?? 0);
    const back = await givenBackAt(payment);
    return back.ok ? ok(back.value !== null && back.value <= at ? payment.before : payment.end) : back;
  };

  return {
    /** The place in time of the newest approval of a plan paid `every` so often; `paidNow` is on its way to its last nonce, and what can be read meanwhile is. */
    async of(newest: Approval, every: PlanEvery, paidNow: Promise<Result<bigint>>): Promise<Result<PlanTime>> {
      const { customer, connection, generation } = newest.key;
      const id = (at: number): string => JSON.stringify([customer, connection, at]);
      let from = generation - 1;
      while (from > 0 && !settled.has(id(from))) from -= 1;
      let last = settled.get(id(from)) ?? null;
      // Read once, and beside the rest, for whoever approved last: nearly always the only one there is.
      const refunds = unheard(charges.refundsOf(newest.info.did));
      const givenBackAt: GivenBackAt = (payment) => charges.givenBackAt(payment, payment.did === newest.info.did ? refunds : undefined);
      const earlier = await Promise.all(
        Array.from({ length: generation - 1 - from }, async (_, index): Promise<Result<readonly [Approval, bigint] | undefined>> => {
          const approval = await approvals.read(customer, connection, from + 1 + index);
          if (!approval.ok || approval.value === undefined) return approval.ok ? ok(undefined) : approval;
          const nonces = await book.nonce(approval.value.info.address, serviceId);
          return nonces.ok ? ok([approval.value, nonces.value] as const) : nonces;
        }),
      );
      for (const [index, one] of earlier.entries()) {
        if (!one.ok) return one;
        const paid = one.value === undefined ? 0 : paidPeriods(one.value[1]);
        if (one.value !== undefined && paid > 0) {
          const { info } = one.value[0];
          const before = await paidAt(last, info.added_at, givenBackAt);
          if (!before.ok) return before;
          last = paymentOf(one.value[0], Math.max(info.added_at, before.value), every, paid, before.value);
        }
        const after = earlier[index + 1];
        const replacedAt = after === undefined ? newest.info.added_at : after.ok ? after.value?.[0].info.added_at : undefined;
        if (replacedAt === undefined || replacedAt + SETTLED_SECS > seconds()) continue;
        if (settled.size >= 10_000) settled.clear();
        settled.set(id(from + 1 + index), last);
      }
      const before = await paidAt(last, newest.info.added_at, givenBackAt);
      if (!before.ok) return before;
      const start = Math.max(newest.info.added_at, before.value);
      const nonce = await paidNow;
      if (!nonce.ok) return nonce;
      const paid = paidPeriods(nonce.value);
      const payment = paid === 0 ? last : paymentOf(newest, start, every, paid, before.value);
      const back = payment === null ? ok(null) : await givenBackAt(payment);
      if (!back.ok) return back;
      const gone = back.value !== null;
      // Once its period is over, or was approved anew since, the time now can be paid.
      const givenBack = gone && seconds() < (payment?.end ?? 0) && (paid > 0 || seconds() < start);
      return ok({ terms: readPlanLabel(newest.info.label), every, start, paid, paidThrough: (gone ? payment?.before : payment?.end) ?? 0, givenBack });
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
export const paidUpTo = (time: PlanTime, period: number): PlanTime => ({ ...time, paid: period, paidThrough: periodStart(time.start, time.every, period + 1), givenBack: false });

/** When the next payment falls due, or `null` when none is left. A period nobody asked for is passed over, so the next is never in the past. */
export function nextPayment({ terms, every, start, paid }: PlanTime, now: number): number | null {
  if (terms === undefined) return null;
  const period = Math.max(periodAt(start, { every, payments: terms.payments }, now), paid + 1, 1);
  return period > terms.payments ? null : Math.max(periodStart(start, every, period), now);
}
