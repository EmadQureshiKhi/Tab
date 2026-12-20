/**
 * The credit limit a person has earned in one denom: the same rule, the same
 * rounding and the same order as the contracts' `tab-limit` crate, in bigint.
 *
 * Two rules, because a mainnet book keeps its version for weeks after testnet
 * moves on: from tab-book 0.6.0 a counterparty is a service owner (each
 * record's `ownerDid`; never the person, `personDid`; an unknown owner never
 * counts), and before it every service was its own counterparty. Pick the
 * rule with `countBy` from the book's version (`bookCapabilities`); the
 * default is the older `service` rule, which is the owner rule with each
 * service as its own owner.
 *
 * The indexer serves a credit limit only when this computation agrees with the
 * book's `credit_limit` query at the same height, and the tests match every
 * case in `contracts/packages/tab-limit/golden/vectors.json` (owner rule) and
 * `vectors-by-service.json` (the frozen service rule).
 *
 * `limit = min(ceiling, baseline + growth, concentration-capped value, 95% of counterparty Bonds)`.
 * Every division is integer division, so every step rounds down, in this order:
 *
 * - `steps          = (evaluated_at - settled_at) / (ramp_secs / 30)`
 * - `weight_bps     = 2500 + (7500 * min(steps, 30)) / 30`
 * - `weighted_r     = (amount_r * weight_bps_r) / 10000`, per settlement record
 * - `bucket_j       = sum of weighted_r` over counterparty `j` (an owner, or a service under the older rule)
 * - `contribution_j = min((bucket_j * growth_factor_bps) / 10000, bond_j)`, once per
 *   counterparty, where `bond_j` is the free Bonds of its services in the denom together
 * - `bond_cap       = (sum of Bonds in the denom * 9500) / 10000`
 * - `candidate_k    = (4 * (baseline + tail_k)) / (4 - k)`, for `k = 0..=min(3, n)`
 * - `concentration  = min(candidate_k)`
 *
 * Inputs it cannot evaluate faithfully are refused, with the crate's codes:
 * `history_too_long`, `invalid_ramp`, `invalid_growth_factor`,
 * `too_many_counterparties`, `duplicate_bond`, checked in that order.
 */

import { ok, UINT128_MAX, UINT64_MAX, type Result } from "@tabai/shared";

import { chainFail } from "../errors.js";

export const BPS = 10_000n;
export const BOND_CAP_BPS = 9_500n;
export const CONCENTRATION_BPS = 2_500n;
export const CONCENTRATION_DIVISOR = BPS / CONCENTRATION_BPS;
export const MIN_WEIGHT_BPS = 2_500n;
export const MAX_WEIGHT_BPS = 10_000n;
export const RAMP_SPAN_BPS = 7_500n;
export const RAMP_STEPS = 30n;
export const MIN_COUNTERPARTIES = 3;
export const MIN_CONTRIBUTION_DIVISOR = 10n;
export const MAX_COUNTERPARTIES = 32;
export const MAX_HISTORY = 512;

/** One settlement, as the book records it. */
export interface SettlementRecord {
  readonly serviceId: string;
  /**
   * The service owner's ME ID (tab-book 0.6.0 on). Records written before
   * carry none; fill them with {@link fillOwners}, as the book does.
   */
  readonly ownerDid?: string | null;
  readonly denom: string;
  readonly amount: bigint;
  readonly settledAt: bigint;
  /** 0 means no delivery was ever recorded. */
  readonly firstDeliveryAt: bigint;
  readonly curated: boolean;
  readonly bonded: boolean;
  readonly onTime: boolean;
}

/** Free Bond of one counterparty in one denom. */
export interface BondEntry {
  readonly serviceId: string;
  readonly denom: string;
  readonly amount: bigint;
}

export interface CreditTerms {
  readonly baseline: bigint;
  readonly ceiling: bigint;
}

export interface LimitParams {
  readonly denom: string;
  /** `owner` from tab-book 0.6.0, `service` before (the default). */
  readonly countBy?: "service" | "owner";
  /** The person's own ME ID; their own services never count under the owner rule. */
  readonly personDid?: string;
  readonly terms: CreditTerms;
  readonly growthFactorBps: bigint;
  /** A positive multiple of 30. */
  readonly rampSecs: bigint;
  readonly evaluatedAt: bigint;
  readonly minCounterpartyContribution: bigint;
}

/** The crate's refusal codes. */
export type LimitErrorCode =
  | "history_too_long"
  | "too_many_counterparties"
  | "invalid_ramp"
  | "invalid_growth_factor"
  | "duplicate_bond"
  | "out_of_range";

const refuse = (reason: LimitErrorCode, message: string): Result<never> =>
  chainFail("VALIDATION", "LIMIT_INPUT_REFUSED", message, { details: { reason } });

/** The default `min_counterparty_contribution`: 10% of the baseline, rounded down. */
export const defaultMinContribution = (baseline: bigint): bigint => baseline / MIN_CONTRIBUTION_DIVISOR;

/** Tiers 0 and 1 get no credit; tier 2 gets `tierTwo`. */
export const termsForTier = (tier: number, tierTwo: CreditTerms): CreditTerms =>
  tier >= 2 ? tierTwo : { baseline: 0n, ceiling: 0n };

/** Seconds per ramp step, or a refusal when `rampSecs` is not a positive multiple of 30. */
export function rampStepSecs(rampSecs: bigint): Result<bigint> {
  if (rampSecs <= 0n || rampSecs % RAMP_STEPS !== 0n || rampSecs > UINT64_MAX) {
    return refuse("invalid_ramp", `ramp_secs must be a positive multiple of ${RAMP_STEPS}, got ${rampSecs}`);
  }
  return ok(rampSecs / RAMP_STEPS);
}

/** Checks the parameters on their own and returns the ramp step. */
export function validateParams(params: Pick<LimitParams, "rampSecs" | "growthFactorBps">): Result<bigint> {
  const step = rampStepSecs(params.rampSecs);
  if (!step.ok) return step;
  if (params.growthFactorBps < 0n || params.growthFactorBps > BPS) {
    return refuse("invalid_growth_factor", `growth_factor_bps must be at most ${BPS}, got ${params.growthFactorBps}`);
  }
  return step;
}

/** Weight of one settlement at `evaluatedAt`, in basis points: 2500 at settlement, 10000 from 30 steps on. */
export function ageWeightBps(settledAt: bigint, evaluatedAt: bigint, stepSecs: bigint): bigint {
  if (evaluatedAt <= settledAt || stepSecs === 0n) return MIN_WEIGHT_BPS;
  const steps = (evaluatedAt - settledAt) / stepSecs;
  if (steps >= RAMP_STEPS) return MAX_WEIGHT_BPS;
  return MIN_WEIGHT_BPS + (RAMP_SPAN_BPS * steps) / RAMP_STEPS;
}

/** `sum(Bonds in denom) * 9500 / 10000`; a service may appear once per denom. */
export function bondCap(bonds: readonly BondEntry[], denom: string): Result<bigint> {
  const seen = new Set<string>();
  let sum = 0n;
  for (const bond of bonds) {
    if (bond.denom !== denom) continue;
    if (seen.has(bond.serviceId)) {
      return refuse("duplicate_bond", `service ${bond.serviceId} appears more than once in the Bonds for this denom`);
    }
    seen.add(bond.serviceId);
    sum += bond.amount;
  }
  return ok((sum * BOND_CAP_BPS) / BPS);
}

const counts = (record: SettlementRecord, denom: string): boolean =>
  record.denom === denom &&
  record.curated &&
  record.bonded &&
  record.onTime &&
  record.firstDeliveryAt !== 0n &&
  record.firstDeliveryAt < record.settledAt;

function inRange(history: readonly SettlementRecord[], bonds: readonly BondEntry[], params: LimitParams): boolean {
  const u128 = (value: bigint) => value >= 0n && value <= UINT128_MAX;
  const u64 = (value: bigint) => value >= 0n && value <= UINT64_MAX;
  return (
    u128(params.terms.baseline) &&
    u128(params.terms.ceiling) &&
    u128(params.minCounterpartyContribution) &&
    u64(params.evaluatedAt) &&
    history.every((record) => u128(record.amount) && u64(record.settledAt) && u64(record.firstDeliveryAt)) &&
    bonds.every((bond) => u128(bond.amount))
  );
}

/**
 * The limit at which no counterparty contributes more than 25 percent: the
 * smallest of the candidates (the first is the uncapped value); sorts `c` descending.
 */
function concentrationCapped(c: bigint[], baseline: bigint): bigint {
  c.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const four = CONCENTRATION_DIVISOR;
  let rest = c.reduce((sum, value) => sum + value, baseline);
  let best = rest;
  const last = Math.min(Number(CONCENTRATION_DIVISOR) - 1, c.length);
  for (let k = 0; k < last; k += 1) {
    rest -= c[k] as bigint;
    const candidate = (four * rest) / (four - 1n - BigInt(k));
    if (candidate < best) best = candidate;
  }
  return best;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * A limit with the Bond it relies on: each counterparty whose growth it counts,
 * with its capped contribution (above zero), in history order; empty when the
 * limit is the capped baseline. As the crate's `LimitDetail`.
 */
export interface LimitDetail {
  readonly limit: bigint;
  readonly bondsUsed: ReadonlyArray<readonly [serviceId: string, amount: bigint]>;
}

/** The credit limit in `params.denom`, or the crate's refusal. */
export function creditLimit(history: readonly SettlementRecord[], bonds: readonly BondEntry[], params: LimitParams): Result<bigint> {
  const detail = creditLimitDetail(history, bonds, params);
  return detail.ok ? ok(detail.value.limit) : detail;
}

/** {@link creditLimit}, with the Bond the limit relies on. */
export function creditLimitDetail(history: readonly SettlementRecord[], bonds: readonly BondEntry[], params: LimitParams): Result<LimitDetail> {
  if (history.length > MAX_HISTORY) {
    return refuse("history_too_long", `history has ${history.length} records; at most ${MAX_HISTORY} are evaluated`);
  }
  const step = validateParams(params);
  if (!step.ok) return step;
  if (!inRange(history, bonds, params)) return refuse("out_of_range", "an amount or time is outside the contract's integer types");

  // Counterparties: owners under the owner rule, services (each its own owner) under the service rule.
  const byOwner = params.countBy === "owner";
  const services: Array<readonly [string, number]> = [];
  const owners: string[] = [];
  const buckets: bigint[] = [];
  for (const record of history) {
    if (!counts(record, params.denom)) continue;
    const owner = byOwner ? record.ownerDid : record.serviceId;
    // An unknown owner is never a distinct one, and never "not the person".
    if (owner === undefined || owner === null || owner === "" || (byOwner && owner === params.personDid)) continue;
    const weight = ageWeightBps(record.settledAt, params.evaluatedAt, step.value);
    const weighted = (record.amount * weight) / BPS;
    // A record that weighs nothing must not take a counterparty slot.
    if (weighted === 0n) continue;
    let slot = services.find(([id]) => id === record.serviceId)?.[1];
    if (slot === undefined) {
      if (services.length === MAX_COUNTERPARTIES) {
        return refuse(
          "too_many_counterparties",
          `history reaches ${MAX_COUNTERPARTIES + 1} contributing services; at most ${MAX_COUNTERPARTIES} are evaluated`,
        );
      }
      slot = owners.indexOf(owner);
      if (slot === -1) {
        owners.push(owner);
        buckets.push(0n);
        slot = owners.length - 1;
      }
      services.push([record.serviceId, slot]);
    }
    buckets[slot] = (buckets[slot] as bigint) + weighted;
  }

  const cap = bondCap(bonds, params.denom);
  if (!cap.ok) return cap;
  const baseline = params.terms.baseline;
  const qualifying = buckets.filter((bucket) => bucket >= params.minCounterpartyContribution).length;
  let limit: bigint;
  const bondsUsed: Array<readonly [string, bigint]> = [];
  if (qualifying < MIN_COUNTERPARTIES) {
    limit = min(baseline, cap.value);
  } else {
    // Each counterparty's growth is capped at the free Bonds of its services together.
    const free = new Map<string, bigint>();
    for (const bond of bonds) if (bond.denom === params.denom) free.set(bond.serviceId, bond.amount);
    const own = buckets.map(() => 0n);
    for (const [id, slot] of services) own[slot] = (own[slot] as bigint) + (free.get(id) ?? 0n);
    const contributions = buckets.map((bucket, slot) => min((bucket * params.growthFactorBps) / BPS, own[slot] as bigint));
    // The Bond each service's share relies on, in history order: an owner's
    // contribution laid over its services, each up to its own Bond.
    const left = [...contributions];
    for (const [id, slot] of services) {
      const part = min(left[slot] as bigint, free.get(id) ?? 0n);
      if (part > 0n) {
        left[slot] = (left[slot] as bigint) - part;
        bondsUsed.push([id, part]);
      }
    }
    limit = min(concentrationCapped(contributions, baseline), cap.value);
  }
  return ok({ limit: min(limit, params.terms.ceiling), bondsUsed });
}

/** Whether a record can ever count toward a limit (any age), as the book's `credit::contributes`. */
export const contributes = (record: SettlementRecord): boolean =>
  record.curated && record.bonded && record.onTime && record.firstDeliveryAt !== 0n && record.firstDeliveryAt < record.settledAt && record.amount !== 0n;

/**
 * Records with the service owner filled in where tab-book 0.6.0 fills it
 * before computing: records written before 0.6.0 name no owner, so each one
 * that can count takes `ownerOf(serviceId)` (the registry's `owner_did` for
 * that service), for at most 32 distinct services; the rest stay unknown and
 * never count.
 */
export function fillOwners(history: readonly SettlementRecord[], ownerOf: (serviceId: string) => string | null): SettlementRecord[] {
  const known = new Map<string, string | null>();
  return history.map((record) => {
    if ((record.ownerDid !== undefined && record.ownerDid !== null) || !contributes(record)) return record;
    if (!known.has(record.serviceId)) {
      if (known.size >= MAX_COUNTERPARTIES) return record;
      const owner = ownerOf(record.serviceId);
      known.set(record.serviceId, owner === "" ? null : owner);
    }
    return { ...record, ownerDid: known.get(record.serviceId) ?? null };
  });
}

/**
 * Whether a limit computed with `detail` still holds against `free` Bonds:
 * every counterparty it relies on keeps at least that much, as the book's
 * `credit::cache_holds` decides before using a cached limit.
 */
export function bondsStillHold(detail: Pick<LimitDetail, "bondsUsed">, free: ReadonlyMap<string, bigint>): boolean {
  return detail.bondsUsed.every(([id, amount]) => (free.get(id) ?? 0n) >= amount);
}

/** {@link creditLimit}, or zero when it refuses its input: for callers that must never fail. */
export function creditLimitOrZero(history: readonly SettlementRecord[], bonds: readonly BondEntry[], params: LimitParams): bigint {
  const limit = creditLimit(history, bonds, params);
  return limit.ok ? limit.value : 0n;
}
