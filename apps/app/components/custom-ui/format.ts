/**
 * The presentation rules for numbers and time in the app.
 *
 * Two rules live here and nothing in `custom-ui` formats a number or an instant
 * without going through them.
 *
 * ## The numeric rule
 *
 * Every amount in the contracts is an integer count of base units of a bank
 * denom: MEC carries eight decimals (`umec`) and USDT six (`uusdt`). A view
 * therefore renders the **decimal unit with its symbol** - `0.05 MEC` - and
 * carries the **exact base-unit integer** in `title`, so a screen reader never
 * announces a bare nine-digit integer and nothing is lost to rounding. The
 * conversion is exact: it is integer division on `bigint`, never a float, so
 * `1234567` umec renders `0.01234567 MEC` rather than a rounded figure.
 *
 * ## The time rule
 *
 * Instants render in UTC from the ISO form, so a server render and a client
 * render agree byte for byte and hydration is stable. A countdown to a
 * settlement window closing degrades honestly: once the end has passed it says
 * so and states how long ago, rather than clamping to zero and implying time
 * still remains.
 */

import { MEC, USDT } from "@tabai/shared";

/** The minimum an asset descriptor must carry for an amount to be renderable. */
export interface AssetUnit {
  readonly symbol: string;
  readonly decimals: number;
}

/**
 * The denoms the app can name, from the shared network table.
 *
 * An unknown denom is rendered by its own name at zero decimals, so the figure
 * shown is the exact base-unit integer and is not scaled by a guess.
 */
const KNOWN_DENOMS: ReadonlyMap<string, AssetUnit> = new Map<string, AssetUnit>([
  [MEC.denom, { symbol: MEC.symbol, decimals: MEC.decimals }],
  [USDT.denom, { symbol: USDT.symbol, decimals: USDT.decimals }],
]);

/** The asset an amount is denominated in, by bank denom. */
export function assetUnitFor(denom: string): AssetUnit {
  return KNOWN_DENOMS.get(denom) ?? { symbol: denom, decimals: 0 };
}

/** One amount, rendered every way a view needs it. */
export interface FormattedAmount {
  /** Decimal units with the symbol, for display: `0.05 MEC`. */
  readonly text: string;
  /** Decimal units alone: `0.05`. */
  readonly decimal: string;
  readonly symbol: string;
  /** The exact base-unit integer, for the `title` attribute. */
  readonly baseUnits: string;
  /** The full `title` string: the base-unit integer plus the scale it is on. */
  readonly title: string;
}

const GROUP_EVERY = 3;

/** Inserts a comma every three digits, from the right. */
function groupDigits(digits: string): string {
  let grouped = "";
  for (let index = digits.length; index > 0; index -= GROUP_EVERY) {
    const from = Math.max(0, index - GROUP_EVERY);
    const chunk = digits.slice(from, index);
    grouped = grouped.length === 0 ? chunk : `${chunk},${grouped}`;
  }
  return grouped.length === 0 ? "0" : grouped;
}

/**
 * Converts an integer count of base units to its exact decimal form.
 *
 * Trailing zeros are trimmed, but never below `minimumFractionDigits`, so a
 * whole amount still reads `5.00` while a precise one keeps every digit it has.
 * No rounding occurs at any point.
 *
 * @param baseUnits integer base units; a negative value keeps its sign rather
 *        than throwing, because a render is the wrong place to fail
 * @throws RangeError when `decimals` is not a plausible token scale
 */
export function toDecimalUnits(
  baseUnits: bigint,
  decimals: number,
  minimumFractionDigits = 2,
): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new RangeError(
      `toDecimalUnits: decimals must be an integer in [0, 36], received ${decimals}`,
    );
  }

  const negative = baseUnits < 0n;
  const magnitude = negative ? -baseUnits : baseUnits;
  const scale = 10n ** BigInt(decimals);
  const whole = groupDigits((magnitude / scale).toString());
  const sign = negative ? "-" : "";

  if (decimals === 0) return `${sign}${whole}`;

  const padded = (magnitude % scale).toString().padStart(decimals, "0");
  const floor = Math.max(0, Math.min(minimumFractionDigits, decimals));
  let end = padded.length;
  while (end > floor && padded.charAt(end - 1) === "0") end -= 1;
  const fraction = padded.slice(0, end);

  return fraction.length === 0 ? `${sign}${whole}` : `${sign}${whole}.${fraction}`;
}

/**
 * The numeric rule in one call: decimal units with the symbol for display, the
 * exact base-unit integer for `title`.
 */
export function formatAssetAmount(
  baseUnits: bigint,
  asset: AssetUnit,
  minimumFractionDigits = 2,
): FormattedAmount {
  const decimal = toDecimalUnits(baseUnits, asset.decimals, minimumFractionDigits);
  const exact = baseUnits.toString();
  return {
    text: `${decimal} ${asset.symbol}`,
    decimal,
    symbol: asset.symbol,
    baseUnits: exact,
    title: `${exact} base units (${asset.symbol}, ${asset.decimals} decimals)`,
  };
}

/** `part` as a percentage of `total`, to two decimals, clamped to [0, 100]. */
export function shareOf(part: bigint, total: bigint): number {
  if (total <= 0n) return 0;
  const clamped = part < 0n ? 0n : part > total ? total : part;
  return Number((clamped * 10000n) / total) / 100;
}

/**
 * A number ARIA can carry in `aria-valuenow`, derived from the exact decimal
 * string. ARIA takes a float, so this is the one place a base-unit amount
 * becomes approximate - which is why every caller also supplies the exact text
 * in `aria-valuetext`.
 */
export function toAriaValue(baseUnits: bigint, decimals: number): number {
  const parsed = Number(toDecimalUnits(baseUnits, decimals, 0).replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

interface DurationPart {
  readonly value: number;
  readonly short: string;
  readonly singular: string;
}

function splitDuration(ms: number): readonly DurationPart[] {
  const total = Math.max(0, Math.floor(ms));
  return [
    { value: Math.floor(total / MS_PER_DAY), short: "d", singular: "day" },
    { value: Math.floor((total % MS_PER_DAY) / MS_PER_HOUR), short: "h", singular: "hour" },
    { value: Math.floor((total % MS_PER_HOUR) / MS_PER_MINUTE), short: "m", singular: "minute" },
    { value: Math.floor((total % MS_PER_MINUTE) / MS_PER_SECOND), short: "s", singular: "second" },
  ];
}

/** The two most significant non-zero units, compactly: `12m 30s`, `1d 3h`. */
export function formatDurationShort(ms: number): string {
  const parts = splitDuration(ms).filter((part) => part.value > 0).slice(0, 2);
  if (parts.length === 0) return "0s";
  return parts.map((part) => `${part.value}${part.short}`).join(" ");
}

/** The same duration in words, for an accessible name. */
export function formatDurationSpoken(ms: number): string {
  const parts = splitDuration(ms).filter((part) => part.value > 0).slice(0, 2);
  if (parts.length === 0) return "less than a second";
  return parts
    .map((part) => `${part.value} ${part.singular}${part.value === 1 ? "" : "s"}`)
    .join(" ");
}

/** Where a deadline stands relative to a given clock. */
export interface DeadlineDescription {
  /** True once the deadline is at or behind `nowMs`. */
  readonly passed: boolean;
  /** Absolute milliseconds between the deadline and `nowMs`. */
  readonly distanceMs: number;
  /** Compact form for display: `12m 30s`. */
  readonly short: string;
  /** Worded form for an accessible name: `12 minutes 30 seconds`. */
  readonly spoken: string;
}

/**
 * Compares a deadline against a clock the caller supplies.
 *
 * The clock is a parameter rather than a read of `Date.now()` so a server render
 * is reproducible and a test needs no fake timers.
 */
export function describeDeadline(deadlineMs: number, nowMs: number): DeadlineDescription {
  const delta = deadlineMs - nowMs;
  const distanceMs = Math.abs(delta);
  return {
    passed: delta <= 0,
    distanceMs,
    short: formatDurationShort(distanceMs),
    spoken: formatDurationSpoken(distanceMs),
  };
}

/**
 * An instant as `2026-08-30 14:03 UTC`.
 *
 * UTC, and derived from the ISO form rather than from a locale formatter, so the
 * server and the client produce the same characters and hydration is stable.
 */
export function formatInstantUtc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The clock time alone, as `14:03 UTC`. */
export function formatClockUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

/** The machine-readable form for a `<time dateTime>` attribute. */
export function toDateTimeAttribute(ms: number): string {
  return new Date(ms).toISOString();
}
