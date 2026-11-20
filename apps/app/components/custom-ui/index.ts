/**
 * The app's composites.
 *
 * Each is about one fact the contracts assert, plus the `CopyButton` several
 * views share:
 *
 * - `AssetAmount` - the numeric rule as a component: decimal units on screen,
 *   the exact base-unit integer in `title`
 * - `CreditGauge` - a person's credit limit, what they owe, and headroom for one denom
 * - `CreditCurveChart` - the credit limit over time, as a step line
 * - `TierBadge` - curation tier, stated as gating credit weight rather than
 *   recognition
 * - `BondMeter` - a Service's escrowed Bond per denom, with no pooled figure anywhere
 *
 * The shared rules they are built on are exported too, because routes need them
 * directly: the numeric rule in `format`, the tier vocabulary in `tier`, and the
 * Bond derivation in `bond`. Structure, focus, and class composition come from
 * `components/ui`, which is where a route should import a primitive from;
 * nothing is re-exported from there here.
 */

export { AssetAmount, type AssetAmountProps } from "./asset-amount";
export { BondMeter, type BondMeterProps } from "./bond-meter";
export { CopyButton } from "./copy-button";
export { CreditCurveChart, type CreditCurveChartProps, type CreditCurvePointInput } from "./credit-curve";
export { CreditGauge, type CreditGaugeProps } from "./credit-gauge";
export { TierBadge, type TierBadgeProps } from "./tier-badge";

export {
  bondSegments,
  derivedFreeBaseUnits,
  freeBaseUnits,
  isLedgerConsistent,
  type BondAssetLedger,
  type BondSegment,
} from "./bond";
export {
  assetUnitFor,
  describeDeadline,
  formatAssetAmount,
  formatClockUtc,
  formatDurationShort,
  formatDurationSpoken,
  formatInstantUtc,
  shareOf,
  toAriaValue,
  toDateTimeAttribute,
  toDecimalUnits,
  type AssetUnit,
  type DeadlineDescription,
  type FormattedAmount,
} from "./format";
export {
  SERVICE_TIERS,
  TIER_DESCRIPTORS,
  isServiceTier,
  tierAccessibleName,
  tierDescriptor,
  type ServiceTier,
  type TierDescriptor,
  type TierSubject,
  type TierTone,
} from "./tier";
