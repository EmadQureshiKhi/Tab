/**
 * Plans: a fixed amount each period, a set number of times.
 *
 * A plan is one agent key that only its service may charge, capped at price
 * times payments. Its terms stand on chain in the agent's label, such as
 * `Plan pro: 12 x 0.05 MEC / month`, and its periods are counted from the
 * moment it was approved. The charge for period `n` carries nonce `n`, and
 * tab-book takes each nonce of a key once and only upwards, so no period can be
 * charged twice and none after a later one.
 */

import { formatBaseUnits, MEC, parseDisplayAmount, USDT } from "@tabai/shared";

export const PLAN_UNITS = ["day", "week", "month", "year"] as const;
/** How often a plan is paid: a unit of the calendar, or seconds. */
export type PlanEvery = (typeof PLAN_UNITS)[number] | number;

export const MAX_PLAN_PAYMENTS = 120;
export const MIN_PLAN_SECS = 60;
const DAY = 86_400;
/** The longest one period may be. */
export const MAX_PLAN_SECS = 366 * DAY;

/** Short enough for a label with the largest price to fit the 64 bytes the book takes. */
const PLAN_ID = /^[a-z0-9_-]{1,20}$/;
export const isPlanId = (value: unknown): value is string => typeof value === "string" && PLAN_ID.test(value);

export const isPlanEvery = (value: unknown): value is PlanEvery =>
  (PLAN_UNITS as readonly unknown[]).includes(value) || (typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_PLAN_SECS && value <= MAX_PLAN_SECS);

/** The terms a person approved. */
export interface PlanTerms {
  readonly id: string;
  readonly denom: string;
  /** Base units, for each period. */
  readonly unitPrice: bigint;
  readonly every: PlanEvery;
  readonly payments: number;
}

const ASSETS = [MEC, USDT];
/** The label of a website's key that is charged by use. */
export const APP_LABEL = "App account";
export const MAX_LABEL_BYTES = 64;

/** The label that carries a plan's terms; undefined when they do not fit one. */
export function planLabel(terms: PlanTerms): string | undefined {
  const asset = ASSETS.find(({ denom }) => denom === terms.denom);
  if (asset === undefined) return undefined;
  const every = typeof terms.every === "number" ? `${terms.every}s` : terms.every;
  const label = `Plan ${terms.id}: ${terms.payments} x ${formatBaseUnits(terms.unitPrice, asset.decimals)} ${asset.symbol} / ${every}`;
  return label.length <= MAX_LABEL_BYTES && sameTerms(readPlanLabel(label), terms) ? label : undefined;
}

const LABEL = /^Plan ([a-z0-9_-]{1,20}): ([1-9][0-9]{0,2}) x ([0-9.]{1,40}) (MEC|USDT) \/ (?:(day|week|month|year)|([1-9][0-9]{1,7})s)$/;

/** Whether Tab words a key with this label as a website's, also when it carries no terms that could be charged. */
export const isWebsiteLabel = (label: string): boolean => label === APP_LABEL || LABEL.test(label);

/** The terms in a label, or undefined when it carries none. */
export function readPlanLabel(label: string): PlanTerms | undefined {
  const [, id, payments, amount, symbol, unit, seconds] = LABEL.exec(label) ?? [];
  const asset = ASSETS.find((entry) => entry.symbol === symbol);
  if (id === undefined || amount === undefined || asset === undefined) return undefined;
  const unitPrice = parseDisplayAmount(amount, asset.decimals);
  const every = unit ?? Number(seconds);
  if (unitPrice === undefined || unitPrice <= 0n || !isPlanEvery(every) || Number(payments) > MAX_PLAN_PAYMENTS) return undefined;
  return { id, denom: asset.denom, unitPrice, every, payments: Number(payments) };
}

/** Whether two plans ask for the same thing. */
export function sameTerms(a: PlanTerms | undefined, b: PlanTerms | undefined): boolean {
  return a !== undefined && b !== undefined && a.id === b.id && a.denom === b.denom && a.unitPrice === b.unitPrice && a.every === b.every && a.payments === b.payments;
}

/**
 * When period `n` (from 1) begins, for a plan whose first began at `start`;
 * all in Unix seconds, by the UTC calendar. A month or a year keeps the day of
 * the month it began on, and takes the last day of a month that has no such day.
 */
export function periodStart(start: number, every: PlanEvery, n: number): number {
  const steps = n - 1;
  if (typeof every === "number") return start + steps * every;
  if (every === "day") return start + steps * DAY;
  if (every === "week") return start + steps * 7 * DAY;
  const from = new Date(start * 1000);
  const months = from.getUTCMonth() + steps * (every === "year" ? 12 : 1);
  const year = from.getUTCFullYear() + Math.floor(months / 12);
  const month = months % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const midnight = Date.UTC(year, month, Math.min(from.getUTCDate(), lastDay)) / 1000;
  return midnight + (start % DAY);
}

/** When a plan's last period ends. */
export const planEnd = (start: number, terms: Pick<PlanTerms, "every" | "payments">): number => periodStart(start, terms.every, terms.payments + 1);

/** The period that holds `at`: 0 before the first, `payments + 1` after the last. */
export function periodAt(start: number, terms: Pick<PlanTerms, "every" | "payments">, at: number): number {
  let period = 0;
  while (period <= terms.payments && periodStart(start, terms.every, period + 1) <= at) period += 1;
  return period;
}
