/**
 * The metrics the parameters are chosen on, each defined in one line, from a
 * run's {@link Result}.
 */

import { DAY } from "./params.js";
import type { Result } from "./world.js";

export interface Metrics {
  /** Honest calls refused because the limit had no room, in percent of honest calls. */
  readonly refusedLimitPct: number;
  /** Honest calls refused because the person was delinquent (a missed window), in percent. */
  readonly refusedDelinquentPct: number;
  /** Of honest calls refused for the limit, the percent where the Bond cap was the binding term. */
  readonly bondBindingPct: number;
  /** Median honest limit at each reported age, in base units. */
  readonly medianLimitByAge: ReadonlyMap<number, bigint>;
  /** 90th percentile honest limit at each reported age. */
  readonly p90LimitByAge: ReadonlyMap<number, bigint>;
  /** Median time from joining until one day of the person's spend fits the limit, seconds. */
  readonly usefulMedianSecs: number;
  /** 90th percentile of the same. */
  readonly usefulP90Secs: number;
  /** Honest people who never reached useful credit, percent. */
  readonly neverUsefulPct: number;
  /** Honest people whose 512-record history ring wrapped, percent. */
  readonly wrappedPct: number;
  /** Honest settlements that were late (count for nothing), percent of honest settlements. */
  readonly lateRecordPct: number;
  /** Delinquency marks on honest people per 100 honest people over the run. */
  readonly honestMarksPer100: number;
  /** For each dispute stage, percent of parties who wanted to act and could within the window. */
  readonly serviceInTimePct: number;
  readonly ownerInTimePct: number;
  readonly curationInTimePct: number;
  /** Fair disputes the dispute cap refused, percent of fair disputes tried. */
  readonly fairRefusedPct: number;
  /** Mean age of an honest charge when it is settled, seconds (how long a service waits to be paid without the vault). */
  readonly meanWaitSecs: number;
  /** Disputes whose outcome went against the fair side because a party ran out of time, percent of resolved. */
  readonly wrongOutcomePct: number;
  /** The treasury's share of the protocol fee plus the vault's treasury share, base units (the cover pool's share is not revenue). */
  readonly feeRevenue: bigint;
  /** Fee revenue as basis points of settled volume. */
  readonly feeOfVolumeBps: number;
  /** What the cover pool kept of protocol fees, base units. */
  readonly coverFunded: bigint;
  /** What the cover pool paid curated services for delinquent tabs, base units. */
  readonly coverPaid: bigint;
  /** What settlements paid back to the pool, base units. */
  readonly coverRefilled: bigint;
  /** In the pool at the end, base units. */
  readonly coverLeft: bigint;
  /** At the end, what curated services could still claim and the pool cannot pay, base units. */
  readonly coverShortfall: bigint;
  /** Cover paid on tabs whose person never paid it back, base units. */
  readonly coverLost: bigint;
  /** Escalated disputes curation let expire and the book split, percent of resolved disputes. */
  readonly splitPct: number;
  /** Defaulters' unpaid amount per defaulter, base units. */
  readonly lossPerDefaulter: bigint;
  /** Lenders' loss as basis points of the cash the vault advanced. */
  readonly vaultLenderLossBps: number;
  /** Losses the services' Bonds and holdback absorbed for the vault, base units. */
  readonly vaultBondTaken: bigint;
  /** Lenders' realised income as basis points of their deposit over the run. */
  readonly vaultYieldBps: number;
  /** Write-downs on tabs whose person paid afterwards, percent of write-downs. */
  readonly falseWriteDownPct: number;
  /** Highest exposure of any honest service as a percent of its Bond. */
  readonly peakBondUtilisationPct: number;
}

const pct = (part: number, whole: number): number => (whole === 0 ? 0 : (100 * part) / whole);

function quantile<T>(sorted: readonly T[], q: number): T | undefined {
  if (sorted.length === 0) return undefined;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

export function metrics(r: Result): Metrics {
  const h = r.honest;
  const median = new Map<number, bigint>();
  const p90 = new Map<number, bigint>();
  for (const [age, values] of h.limitByAge) {
    median.set(age, quantile(values, 0.5) ?? 0n);
    p90.set(age, quantile(values, 0.9) ?? 0n);
  }
  const d = r.disputes;
  const v = r.vault;
  const honestServices = r.services.filter((s) => s.size !== "ring" && s.bond > 0n);
  const utilisation = honestServices.reduce((m, s) => Math.max(m, Number((s.peakExposure * 10_000n) / s.bond) / 100), 0);
  // Revenue is what the treasury keeps: the cover pool's share of each fee stays in the book for services.
  const fee = r.fees.treasury + r.fees.vaultTreasury;
  return {
    refusedLimitPct: pct(h.refusedLimit, h.attempted),
    refusedDelinquentPct: pct(h.refusedDelinquent, h.attempted),
    bondBindingPct: pct(h.bindingBond, h.refusedLimit),
    medianLimitByAge: median,
    p90LimitByAge: p90,
    usefulMedianSecs: quantile(h.usefulAfter, 0.5) ?? Number.POSITIVE_INFINITY,
    usefulP90Secs: quantile([...h.usefulAfter, ...Array.from({ length: h.neverUseful }, () => Number.POSITIVE_INFINITY)], 0.9) ?? Number.POSITIVE_INFINITY,
    neverUsefulPct: pct(h.neverUseful, h.people),
    wrappedPct: pct(h.wrapped, h.people),
    lateRecordPct: pct(h.lateRecords, h.records),
    honestMarksPer100: pct(h.delinquentMarks, h.people),
    serviceInTimePct: pct(d.service.inTime, d.service.wanted),
    ownerInTimePct: pct(d.owner.inTime, d.owner.wanted),
    curationInTimePct: pct(d.curation.inTime, d.curation.wanted),
    fairRefusedPct: pct(d.refusedFair, d.fair + d.refusedFair),
    meanWaitSecs: r.meanWaitSecs,
    wrongOutcomePct: pct(d.wrongOutcomes, d.resolved),
    feeRevenue: fee,
    feeOfVolumeBps: r.fees.volume === 0n ? 0 : Number((fee * 1_000_000n) / r.fees.volume) / 100,
    coverFunded: r.cover.funded,
    coverPaid: r.cover.paid,
    coverRefilled: r.cover.refilled,
    coverLeft: r.cover.pool,
    coverShortfall: r.cover.shortfall,
    coverLost: r.cover.lost,
    splitPct: pct(d.split, d.resolved),
    lossPerDefaulter: r.defaulters.people === 0 ? 0n : r.defaulters.unpaid / BigInt(r.defaulters.people),
    vaultLenderLossBps: v && v.advancedTotal > 0n ? Number((v.lenderLoss * 1_000_000n) / v.advancedTotal) / 100 : 0,
    vaultBondTaken: v ? v.bondTaken + v.nettedFromHoldback : 0n,
    vaultYieldBps: v && v.deposit > 0n ? Number(((v.lenderIncome - v.lenderLoss) * 1_000_000n) / v.deposit) / 100 : 0,
    falseWriteDownPct: v ? pct(v.falseWriteDowns, v.writeDowns) : 0,
    peakBondUtilisationPct: utilisation,
  };
}

/** Seconds as days with one decimal, or "never". */
export function days(secs: number): string {
  if (!Number.isFinite(secs)) return "never";
  return (secs / DAY).toFixed(1);
}
