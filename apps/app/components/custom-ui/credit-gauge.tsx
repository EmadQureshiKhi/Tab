/**
 * `CreditGauge` - a person's credit limit, what they owe, and headroom for one denom.
 *
 * ## One denom at a time
 *
 * Credit is computed per denom and a settlement in another denom is excluded
 * from that computation, so a gauge is always about one denom and its symbol
 * appears on every figure. There is no aggregate reading here to mistake
 * for a portfolio.
 *
 * ## The three figures are read, not derived
 *
 * The book contract exposes the credit limit, the amount owed, and the headroom
 * as separate reads, and this component displays what it was given rather
 * than recomputing headroom from the other two. If the three ever disagree, the
 * right outcome is a visible disagreement a reader can report, not a number this
 * component invented to paper over it.
 *
 * ## Accessibility
 *
 * The bar is a `meter` with `aria-valuetext` carrying the exact figures in
 * words, because `aria-valuenow` takes a float and every amount here is an
 * integer count of base units. Support for the `meter` role varies across
 * assistive technology, so nothing depends on it: all three figures are also
 * plain text immediately below, in a description list, formatted by the same
 * numeric rule.
 *
 * Delinquency is carried by an icon and by words, and deliberately not by a
 * colour. The palette publishes no delinquency colour - its checked colours are
 * the accent and the two tiers - and borrowing one of those for a tab state
 * would say something untrue about what the colour means. Words and a shape say
 * it exactly.
 */

import { useId } from "react";

import { cn } from "../ui/cn";
import { AssetAmount } from "./asset-amount";
import { formatAssetAmount, shareOf, toAriaValue, type AssetUnit } from "./format";
import { WarningIcon } from "./icons";

export interface CreditGaugeProps {
  readonly asset: AssetUnit;
  /** The credit limit for this denom, in base units. */
  readonly creditLimitBaseUnits: bigint;
  /** What the person owes across their open tabs in this denom, in base units. */
  readonly openAmountBaseUnits: bigint;
  /** The headroom read from the same source, in base units. */
  readonly headroomBaseUnits: bigint;
  /**
   * True once a tab of this person passed its settlement window and was marked
   * overdue. Their credit is zero in every denom while this holds, and nothing
   * is slashed.
   */
  readonly delinquent?: boolean | undefined;
  readonly className?: string | undefined;
}

const LABEL_CLASS = "font-mono text-xs uppercase tracking-wider text-muted-foreground";

export function CreditGauge({
  asset,
  creditLimitBaseUnits,
  openAmountBaseUnits,
  headroomBaseUnits,
  delinquent = false,
  className,
}: CreditGaugeProps) {
  const limit = formatAssetAmount(creditLimitBaseUnits, asset);
  const open = formatAssetAmount(openAmountBaseUnits, asset);
  const headroom = formatAssetAmount(headroomBaseUnits, asset);
  const utilisation = shareOf(openAmountBaseUnits, creditLimitBaseUnits);
  // Home shows one gauge per denom, so each heading needs an id of its own.
  const headingId = useId();

  const valueText =
    creditLimitBaseUnits <= 0n
      ? `Owed ${open.text}. Credit limit ${limit.text}, so nothing is left to spend.`
      : `Owed ${open.text} of a credit limit of ${limit.text}. ${headroom.text} left to spend.`;

  return (
    <section
      aria-labelledby={headingId}
      className={cn("raised-panel flex flex-col gap-4 rounded-[2px] p-6", className)}
    >
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id={headingId} className="font-mono text-sm uppercase tracking-wider text-foreground">
          {/* The symbol keeps its own case, because a symbol is a name. */}
          Credit in <span className="normal-case">{asset.symbol}</span>
        </h3>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {utilisation.toFixed(2)}% drawn
        </span>
      </header>

      <div
        role="meter"
        aria-label={`Owed against credit limit in ${asset.symbol}`}
        aria-valuemin={0}
        aria-valuemax={toAriaValue(creditLimitBaseUnits, asset.decimals)}
        aria-valuenow={toAriaValue(openAmountBaseUnits, asset.decimals)}
        aria-valuetext={valueText}
        className="h-2.5 w-full overflow-hidden rounded-[2px] border border-border bg-background"
      >
        <div className="h-full bg-accent" style={{ width: `${utilisation}%` }} />
      </div>

      <dl className="flex flex-col">
        <div className="flex items-center justify-between gap-4 py-2">
          <dt className={LABEL_CLASS}>Credit limit</dt>
          <dd>
            <AssetAmount baseUnits={creditLimitBaseUnits} asset={asset} emphasis="strong" />
          </dd>
        </div>
        <div className="flex items-center justify-between gap-4 border-t border-border py-2">
          <dt className={LABEL_CLASS}>Owed</dt>
          <dd>
            <AssetAmount baseUnits={openAmountBaseUnits} asset={asset} />
          </dd>
        </div>
        <div className="flex items-center justify-between gap-4 border-t border-border py-2">
          <dt className={LABEL_CLASS}>Left to spend</dt>
          <dd>
            <AssetAmount baseUnits={headroomBaseUnits} asset={asset} />
          </dd>
        </div>
      </dl>

      {delinquent ? (
        <p className="inline-flex items-start gap-2 border-t border-border pt-3 text-sm font-medium text-foreground">
          <WarningIcon className="mt-0.5 size-4" />
          <span>
            Overdue. A tab passed its settlement window and was marked, so credit is zero for
            every agent this person runs, in {asset.symbol} and every other denom, until the
            overdue charge is settled. Nothing is slashed.
          </span>
        </p>
      ) : null}
    </section>
  );
}

export default CreditGauge;
