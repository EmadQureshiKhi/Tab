/**
 * Tests for the composites in `components/custom-ui`.
 *
 * Two kinds of assertion, because the composites carry two kinds of rule.
 *
 * **Behaviour.** The numeric rule and the countdown are pure functions, so they
 * are exercised directly: the decimal form of an amount must re-parse to exactly
 * the base-unit integer it came from, at every scale, and the countdown must
 * never claim time remains once the deadline has passed.
 *
 * **Source contract.** The rules a type checker cannot express: that every
 * colour a composite names is a theme token the contrast gate has measured, and
 * that the Bond meter never sums across denoms.
 *
 * What is *not* in scope here is behaviour under an assistive technology. These
 * tests establish that the mechanism is present and cannot be removed silently;
 * whether a given screen reader announces it well is a question for a manual
 * pass with real assistive technology.
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  bondSegments,
  derivedFreeBaseUnits,
  freeBaseUnits,
  isLedgerConsistent,
} from "../components/custom-ui/bond";
import {
  assetUnitFor,
  describeDeadline,
  formatAssetAmount,
  formatDurationShort,
  formatDurationSpoken,
  formatInstantUtc,
  shareOf,
  toDecimalUnits,
} from "../components/custom-ui/format";
import {
  SERVICE_TIERS,
  tierAccessibleName,
  tierDescriptor,
} from "../components/custom-ui/tier";

const DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..", "components", "custom-ui");

const MEC = { symbol: "MEC", decimals: 8 } as const;
const USDT = { symbol: "USDT", decimals: 6 } as const;

/**
 * Every colour name a composite may reach for, as the Tailwind namespace is
 * rebuilt from it in `styles/`.
 *
 * Two layers, and the same rule over both: a colour in a class must have been
 * declared somewhere a reader can find it. The generated set is what the contrast
 * gate measures, and the five status tokens, the two tier tokens, `badge-ink`
 * and `focus-ring` stay in it because they carry meaning rather than
 * decoration. The rest is the presentation vocabulary declared in
 * `styles/presentation.css`, including only the ramp steps in use.
 */
const TOKEN_COLOURS = [
  "surface",
  "surface-raised",
  "text",
  "text-muted",
  "accent",
  "stroke",
  "status-pending",
  "status-settled",
  "status-danger",
  "status-muted",
  "status-notice",
  "tier-curated",
  "tier-permissionless",
  "badge-ink",
  "focus-ring",
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "muted-2",
  "accent-foreground",
  "destructive",
  "border",
  "input",
  "ring",
  "white",
  "black",
  "teal-200",
  "teal-300",
  "teal-400",
  "teal-500",
  "teal-600",
  "teal-700",
  "teal-800",
  "neutral-400",
  "amber-500",
  "slate-300",
  "slate-400",
  "slate-500",
  "slate-600",
  "slate-700",
  "blue-400",
  "blue-600",
  "amber-400",
  "amber-600",
  "gray-200",
  "gray-400",
  "gray-600",
  "gray-800",
];

function sourceFiles(): readonly { readonly name: string; readonly text: string }[] {
  return readdirSync(DIRECTORY)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .map((name) => ({ name, text: readFileSync(join(DIRECTORY, name), "utf8") }));
}

/* ------------------------------------------------------------------ numbers */

test("an amount renders as decimal units with its symbol", () => {
  assert.equal(formatAssetAmount(5_000_000n, MEC).text, "0.05 MEC");
  assert.equal(formatAssetAmount(0n, MEC).text, "0.00 MEC");
  assert.equal(formatAssetAmount(1n, MEC).text, "0.00000001 MEC");
  assert.equal(formatAssetAmount(1_234_567n, MEC).text, "0.01234567 MEC");
  assert.equal(formatAssetAmount(100_000_000_000_000n, MEC).text, "1,000,000.00 MEC");
  assert.equal(formatAssetAmount(5_000_000n, USDT).text, "5.00 USDT");
  assert.equal(toDecimalUnits(7n, 0), "7");
});

test("the known denoms come from the shared network table, and an unknown one is never scaled", () => {
  assert.deepEqual(assetUnitFor("umec"), MEC);
  assert.deepEqual(assetUnitFor("uusdt"), USDT);
  assert.deepEqual(assetUnitFor("ufoo"), { symbol: "ufoo", decimals: 0 });
});

test("the title carries the exact base-unit integer and its scale", () => {
  const amount = formatAssetAmount(999_999_999_999n, MEC);
  assert.equal(amount.baseUnits, "999999999999");
  assert.equal(amount.title, "999999999999 base units (MEC, 8 decimals)");
});

test("the decimal form re-parses to exactly the base units it came from", () => {
  // A deterministic generator, so a failure is reproducible rather than a story
  // about one unlucky run.
  let seed = 0x2f6e2b1;
  const nextInt = (): number => {
    seed = (seed * 48271) % 0x7fffffff;
    return seed;
  };

  const parseBack = (decimal: string, decimals: number): bigint => {
    const negative = decimal.startsWith("-");
    const body = (negative ? decimal.slice(1) : decimal).replace(/,/g, "");
    const [whole = "0", fraction = ""] = body.split(".");
    const padded = fraction.padEnd(decimals, "0");
    const magnitude =
      BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded.length === 0 ? "0" : padded);
    return negative ? -magnitude : magnitude;
  };

  let checked = 0;
  for (const decimals of [0, 2, 6, 18]) {
    for (let index = 0; index < 500; index += 1) {
      const magnitude = BigInt(nextInt()) * BigInt(nextInt()) * BigInt(index + 1);
      const value = index % 3 === 0 ? -magnitude : magnitude;
      const decimal = toDecimalUnits(value, decimals);
      assert.equal(parseBack(decimal, decimals), value, `${decimal} at ${decimals} decimals`);
      checked += 1;
    }
  }
  assert.equal(checked, 2000);
});

test("an implausible token scale is refused rather than guessed at", () => {
  assert.throws(() => toDecimalUnits(1n, -1), RangeError);
  assert.throws(() => toDecimalUnits(1n, 1.5), RangeError);
  assert.throws(() => toDecimalUnits(1n, 37), RangeError);
});

/* ---------------------------------------------------------------- countdown */

test("a countdown states the time remaining before the deadline", () => {
  const deadline = 1_700_000_000_000;
  const pending = describeDeadline(deadline, deadline - (12 * 60 + 30) * 1000);
  assert.equal(pending.passed, false);
  assert.equal(pending.short, "12m 30s");
  assert.equal(pending.spoken, "12 minutes 30 seconds");
});

test("a countdown never claims time remains once the deadline has passed", () => {
  const deadline = 1_700_000_000_000;

  // At the deadline exactly, and after it, the answer is the same: passed.
  assert.equal(describeDeadline(deadline, deadline).passed, true);

  const after = describeDeadline(deadline, deadline + 185_000);
  assert.equal(after.passed, true);
  assert.equal(after.short, "3m 5s");
  assert.equal(after.spoken, "3 minutes 5 seconds");
});

test("durations read sensibly at their boundaries", () => {
  assert.equal(formatDurationShort(0), "0s");
  assert.equal(formatDurationSpoken(0), "less than a second");
  assert.equal(formatDurationSpoken(61_000), "1 minute 1 second");
  assert.equal(formatDurationShort(27 * 60 * 60 * 1000), "1d 3h");
  assert.equal(formatInstantUtc(0), "1970-01-01 00:00 UTC");
});

/* ------------------------------------------------------------------- tiers */

test("a tier gates credit weight rather than recognition, and says so", () => {
  assert.deepEqual([...SERVICE_TIERS], ["permissionless", "curated"]);
  assert.equal(tierDescriptor("curated").carriesCreditWeight, true);

  const permissionless = tierDescriptor("permissionless");
  assert.equal(permissionless.carriesCreditWeight, false);
  assert.match(permissionless.meaning, /less the protocol fee/);
  assert.match(permissionless.meaning, /weight of zero/);

  assert.ok(tierAccessibleName("permissionless", "Service").startsWith("Service curation tier:"));
  assert.ok(tierAccessibleName("curated", "Service").includes("Curated Tier"));
});

/* -------------------------------------------------------------------- bond */

test("free Bond is staked minus withdrawn, per denom", () => {
  const ledger = {
    asset: MEC,
    stakedBaseUnits: 100_000_000n,
    withdrawnBaseUnits: 40_000_000n,
  };

  assert.equal(derivedFreeBaseUnits(ledger), 60_000_000n);
  assert.equal(freeBaseUnits(ledger), 60_000_000n);
  assert.equal(freeBaseUnits({ ...ledger, freeBaseUnits: 59_000_000n }), 59_000_000n);
  assert.equal(isLedgerConsistent(ledger), true);
  assert.equal(isLedgerConsistent({ ...ledger, withdrawnBaseUnits: 190_000_000n }), false);

  const segments = bondSegments(ledger);
  assert.deepEqual(
    segments.map((segment) => segment.key),
    ["withdrawn", "free"],
  );
  assert.equal(
    segments.reduce((total, segment) => total + segment.baseUnits, 0n),
    ledger.stakedBaseUnits,
    "the two parts account for the whole stake",
  );
  assert.equal(new Set(segments.map((segment) => segment.fillClassName)).size, 2);
});

test("nothing in the Bond meter sums across denoms", () => {
  const bond = readFileSync(join(DIRECTORY, "bond.ts"), "utf8");
  const meter = readFileSync(join(DIRECTORY, "bond-meter.tsx"), "utf8");

  // One ledger per denom, and copy that says why there is no total.
  assert.match(meter, /One ledger per denom/);
  assert.match(meter, /no figure below is a total across denoms/);
  // The only reduction in either file is within one denom's two parts.
  assert.equal((bond.match(/reduce\(/g) ?? []).length, 0);
});

test("shares stay inside their bounds", () => {
  assert.equal(shareOf(20_000_000n, 100_000_000n), 20);
  assert.equal(shareOf(200_000_000n, 100_000_000n), 100);
  assert.equal(shareOf(-1n, 100_000_000n), 0);
  assert.equal(shareOf(1n, 0n), 0);
});

/* --------------------------------------------------------- source contract */

test("every colour a composite names is a theme token", () => {
  const prefixes = ["bg", "text", "border", "outline", "ring", "fill", "stroke", "decoration"];
  const utility = new RegExp(`\\b(${prefixes.join("|")})-([a-z][a-z0-9-]*)`, "g");

  // Utilities in these families that are not colours at all.
  const NON_COLOUR = new Set([
    "text-xs",
    "text-sm",
    "text-base",
    "text-lg",
    "text-right",
    "text-left",
    "text-center",
    "text-inherit",
    "border-t",
    "border-t-0",
    "border-b",
    "border-transparent",
    "ring-0",
    "stroke-linecap",
    "decoration-1",
  ]);

  for (const file of sourceFiles()) {
    for (const match of file.text.matchAll(utility)) {
      const [full, , name = ""] = match;
      if (NON_COLOUR.has(full)) continue;
      // Word fragments from token names themselves, e.g. the `ring-danger` that
      // could fall out of a longer token name, are not utilities.
      if (!/[\s"'`]/.test(file.text.charAt(match.index - 1) || " ")) continue;
      assert.ok(
        TOKEN_COLOURS.includes(name) || NON_COLOUR.has(full),
        `${file.name} names \`${full}\`, which is not a theme token`,
      );
    }
  }
});

test("an amount always carries its exact base-unit value in a title", () => {
  const amount = readFileSync(join(DIRECTORY, "asset-amount.tsx"), "utf8");
  assert.match(amount, /title=\{amount\.title\}/);
  assert.match(amount, /\{amount\.symbol\}/);
});

test("every composite is present and exported", () => {
  const index = readFileSync(join(DIRECTORY, "index.ts"), "utf8");
  for (const composite of ["AssetAmount", "BondMeter", "CopyButton", "CreditCurveChart", "CreditGauge", "TierBadge"]) {
    assert.match(index, new RegExp(`\\b${composite}\\b`), `${composite} is exported`);
  }
});

test("the credit gauge names what is owed and says an overdue mark blocks every denom", () => {
  const gauge = readFileSync(join(DIRECTORY, "credit-gauge.tsx"), "utf8");
  assert.match(gauge, /openAmountBaseUnits/);
  assert.match(gauge, /every other denom/);
});

test("two credit gauges on one page each name their own heading", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement, Fragment } = await import("react");
  const { CreditGauge } = await import("../components/custom-ui/credit-gauge");
  const gauge = (asset: { symbol: string; decimals: number }) =>
    createElement(CreditGauge, { asset, creditLimitBaseUnits: 5_000_000n, openAmountBaseUnits: 1_000_000n, headroomBaseUnits: 4_000_000n });
  const page = renderToStaticMarkup(createElement(Fragment, null, gauge(MEC), gauge(USDT)));
  const labelled = [...page.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
  const headings = [...page.matchAll(/<h3 id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(labelled.length, 2);
  assert.notEqual(labelled[0], labelled[1]);
  assert.deepEqual(headings, labelled);
});

/* ------------------------------------------------------- the credit curve */

test("the credit curve states where the limit started and where it is, and draws a dot per Settlement", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { CreditCurveChart } = await import("../components/custom-ui/credit-curve");
  const mec = { symbol: "MEC", decimals: 8 };
  const rising = renderToStaticMarkup(
    createElement(CreditCurveChart, {
      asset: mec,
      agrees: true,
      points: [
        { at: 1_790_000_000, limit: "500000000", settlements: 0, kind: "start" },
        { at: 1_790_000_100, limit: "500000000", settlements: 1, kind: "settlement" },
        { at: 1_790_086_400, limit: "500000000", settlements: 2, kind: "settlement" },
        { at: 1_790_172_800, limit: "620000000", settlements: 3, kind: "settlement" },
        { at: 1_791_000_000, limit: "1140000000", settlements: 3, kind: "aging" },
        { at: 1_792_000_000, limit: "1480000000", settlements: 3, kind: "now" },
      ],
    }),
  );
  assert.match(rising, /5\.00/);
  assert.match(rising, /14\.80/);
  assert.match(rising, /aria-label="Credit limit rose from 5\.00 to 14\.80 MEC across 3 Settlements/);
  assert.equal((rising.match(/data-settlement-dot/g) ?? []).length, 3, "one dot per Settlement");
  assert.match(rising, /aging in/);

  const flat = renderToStaticMarkup(
    createElement(CreditCurveChart, {
      asset: mec,
      agrees: true,
      points: [
        { at: 1_790_000_000, limit: "95000000", settlements: 0, kind: "start" },
        { at: 1_790_000_100, limit: "95000000", settlements: 1, kind: "settlement" },
        { at: 1_792_000_000, limit: "95000000", settlements: 1, kind: "now" },
      ],
    }),
  );
  assert.match(flat, /flat at/);
  assert.match(flat, /below three curated, bonded counterparties/, "a flat line says why");

  const disagreeing = renderToStaticMarkup(
    createElement(CreditCurveChart, { asset: mec, agrees: false, points: [{ at: 1, limit: "1", settlements: 0, kind: "now" }] }),
  );
  assert.doesNotMatch(disagreeing, /<svg/, "a curve that does not end at the cross-checked limit is not drawn");
  assert.match(disagreeing, /not drawn/);
});
