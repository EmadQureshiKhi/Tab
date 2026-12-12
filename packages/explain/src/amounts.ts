/**
 * Amounts for people: exact decimal strings and words, never floating point.
 *
 * MEC is `umec` with 8 decimals and USDT is `uusdt` with 6. Any other denom
 * is shown in base units and marked unknown. Words read the whole part in
 * English (short scale, no "and") and the fraction digit by digit after
 * "point", so "1.05 MEC" reads "one point zero five MEC".
 */

import { MEC, USDT, type MeAsset } from "@tabai/shared";

/** An amount as the explain screen shows it. */
export interface Amount {
  readonly denom: string;
  /** Base units, decimal. */
  readonly base: string;
  /** For example `1,234.5 MEC`, `12 base units of ibc/AB12` for an unknown denom, or `12 base units` when the denom itself could not be read (empty `denom`). */
  readonly display: string;
  /** For example `one thousand two hundred thirty-four point five MEC`. */
  readonly words: string;
  /** Whether the denom is MEC or USDT. */
  readonly known: boolean;
}

const ASSETS: readonly MeAsset[] = [MEC, USDT];

/** The asset Tab knows for `denom`, or `undefined`. */
export const assetOf = (denom: string): MeAsset | undefined => ASSETS.find((asset) => asset.denom === denom);

/** `MEC` for `umec`, `USDT` for `uusdt`, else the denom itself. */
export const symbolOf = (denom: string): string => assetOf(denom)?.symbol ?? denom;

const SMALL = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
] as const;
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"] as const;
const SCALES = [
  "",
  "thousand",
  "million",
  "billion",
  "trillion",
  "quadrillion",
  "quintillion",
  "sextillion",
  "septillion",
  "octillion",
  "nonillion",
  "decillion",
  "undecillion",
  "duodecillion",
] as const;

function belowThousand(n: number): string {
  const parts: string[] = [];
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (hundreds > 0) parts.push(`${SMALL[hundreds] ?? ""} hundred`);
  if (rest > 0) {
    if (rest < 20) parts.push(SMALL[rest] ?? "");
    else {
      const ones = rest % 10;
      parts.push(ones === 0 ? (TENS[Math.floor(rest / 10)] ?? "") : `${TENS[Math.floor(rest / 10)] ?? ""}-${SMALL[ones] ?? ""}`);
    }
  }
  return parts.join(" ");
}

/** A non-negative integer in English words, for example `one hundred twenty-three thousand`. */
export function integerWords(value: bigint): string {
  if (value < 0n) return `minus ${integerWords(-value)}`;
  if (value === 0n) return "zero";
  const groups: number[] = [];
  let rest = value;
  while (rest > 0n) {
    groups.push(Number(rest % 1000n));
    rest /= 1000n;
  }
  if (groups.length > SCALES.length) return value.toString();
  const words: string[] = [];
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index] ?? 0;
    if (group === 0) continue;
    const scale = SCALES[index] ?? "";
    words.push(scale ? `${belowThousand(group)} ${scale}` : belowThousand(group));
  }
  return words.join(" ");
}

/** `1234567` as `1,234,567`. */
export const groupDigits = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The whole and fraction digits of `base` at `decimals`, the fraction without trailing zeros. */
function split(base: bigint, decimals: number): { whole: bigint; fraction: string } {
  const scale = 10n ** BigInt(decimals);
  const fraction = (base % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return { whole: base / scale, fraction };
}

/** An amount of `denom` in base units, as the explain screen shows it. */
export function amountOf(denom: string, base: bigint): Amount {
  const asset = assetOf(denom);
  if (asset === undefined) {
    // An empty denom means the denom could not be read: bare base units, never a guess at MEC.
    const unit = denom === "" ? "base units" : `base units of ${denom}`;
    return {
      denom,
      base: base.toString(),
      display: `${groupDigits(base.toString())} ${unit}`,
      words: `${integerWords(base)} ${unit}`,
      known: false,
    };
  }
  const { whole, fraction } = split(base, asset.decimals);
  const digits = fraction ? `${groupDigits(whole.toString())}.${fraction}` : groupDigits(whole.toString());
  const fractionWords = fraction ? ` point ${[...fraction].map((digit) => SMALL[Number(digit)] ?? digit).join(" ")}` : "";
  return {
    denom,
    base: base.toString(),
    display: `${digits} ${asset.symbol}`,
    words: `${integerWords(whole)}${fractionWords} ${asset.symbol}`,
    known: true,
  };
}

/** A basis-point rate as a percentage, for example 50 as `0.5%`. */
export function percentOfBps(bps: number): string {
  const { whole, fraction } = split(BigInt(bps), 2);
  return `${whole}${fraction ? `.${fraction}` : ""}%`;
}

/** Seconds as plain words, for example 7200 as `2 hours` and 90 as `1 minute 30 seconds`. */
export function durationText(secs: number): string {
  if (secs === 0) return "0 seconds";
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  const parts: string[] = [];
  let rest = secs;
  for (const [size, name] of units) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0) parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
  }
  return parts.join(" ");
}

/** The latest seconds value `Date` can show. */
const MAX_DATE_SECS = 8_640_000_000_000;

/** Block-time seconds as an ISO 8601 UTC time without milliseconds, for example `2026-12-10T10:00:00Z`. */
export function timeText(secs: number): string {
  if (secs > MAX_DATE_SECS) return `${secs} seconds after 1970 (beyond any calendar date)`;
  return new Date(secs * 1000).toISOString().replace(".000Z", "Z");
}
