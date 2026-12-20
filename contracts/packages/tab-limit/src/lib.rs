//! The credit limit a person has earned in one denom.
//!
//! This crate is pure: every input arrives as an argument, including the
//! evaluation time, and nothing reads storage, the block or the chain. Anyone
//! can recompute a limit from published history and compare it with the
//! contract's answer, which is the point of keeping it pure.
//!
//! # The rule
//!
//! `limit = min(ceiling, baseline + growth, concentration-capped value, 95% of counterparty Bonds)`,
//! where `baseline` and `ceiling` come from the person's tier and growth is
//! earned only from on-time settlements with curated, bonded services, and
//! only once at least three counterparties each reach a minimum weighted
//! volume (`min_counterparty_contribution`, by default 10% of the baseline).
//!
//! A counterparty is a service owner, named by their ME ID (`owner_did` on
//! each record), not a service: every service one person owns is one
//! counterparty, so four services under one owner count once. A record whose
//! owner is the person themselves (`person_did`), or whose owner is unknown,
//! never counts. Each counterparty's growth is capped at its own free Bond,
//! the sum of the free Bonds of its services, so an owner bonded with dust
//! adds dust, whatever Bonds the person's other counterparties hold.
//!
//! # Failure and callers
//!
//! [`credit_limit`] refuses inputs it cannot evaluate faithfully (more than 512
//! records, a 33rd contributing service, a duplicate Bond, invalid
//! parameters) rather than truncating. A 33rd service can appear by time
//! alone, when a dust record's weight rises above zero. A caller that must
//! never fail, such as settlement, uses [`credit_limit_or_zero`], or keeps its
//! previous cached value; it must never propagate a [`LimitError`].
//!
//! # Rounding convention
//!
//! Every division is unsigned integer division, so every step rounds the limit
//! down. The order is fixed and multiplies before it divides:
//!
//! - `steps          = (evaluated_at - settled_at) / (ramp_secs / 30)`
//! - `weight_bps     = 2500 + (7500 * min(steps, 30)) / 30`
//! - `weighted_r     = (amount_r * weight_bps_r) / 10000`, per settlement record
//! - `bucket_j       = sum of weighted_r` over counterparty (owner) `j` (a sum of floored terms)
//! - `contribution_j = min((bucket_j * growth_factor_bps) / 10000, bond_j)`, once per
//!   counterparty, where `bond_j` is the sum of the free Bonds in the denom of
//!   the services counted under `j` (zero if absent)
//! - `bond_sum       = sum of Bond amounts in the denom`, before any scaling
//! - `bond_cap       = (bond_sum * 9500) / 10000`, once over the sum
//! - `candidate_k    = (4 * (baseline + tail_k)) / (4 - k)`, for `k = 0..=min(3, n)`
//! - `concentration  = min(candidate_k)`
//!
//! The per-record weighted value is floored before bucketing, and the growth
//! factor and the bond cap are each applied once, not inside a loop; an
//! implementation that differs here disagrees in the last base unit.
//!
//! Intermediate values are 256-bit, so the function is total for every input
//! that fits the types: amounts are 128-bit, at most 512 records, and the
//! result is at most the 128-bit ceiling.
#![forbid(unsafe_code)]
use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Uint128, Uint256};
use thiserror::Error;

/// One hundred percent in basis points.
pub const BPS: u32 = 10_000;
/// Share of the counterparty Bond sum a limit may reach.
/// Below 100% so the limit is strictly under the Bonds at risk: `floor(B * 0.95) < B` for any `B > 0`.
pub const BOND_CAP_BPS: u32 = 9_500;
/// Largest share of the limit one counterparty may contribute.
pub const CONCENTRATION_BPS: u32 = 2_500;
/// `BPS / CONCENTRATION_BPS`: the multiplier in the closed form and one more than the most counterparties that can sit at the cap.
pub const CONCENTRATION_DIVISOR: u32 = BPS / CONCENTRATION_BPS;
/// Weight of a settlement on the day it settles.
pub const MIN_WEIGHT_BPS: u32 = 2_500;
/// Weight of a settlement once it has aged the whole ramp.
pub const MAX_WEIGHT_BPS: u32 = 10_000;
/// `MAX_WEIGHT_BPS - MIN_WEIGHT_BPS`.
pub const RAMP_SPAN_BPS: u32 = 7_500;
/// Number of whole steps in the age ramp.
pub const RAMP_STEPS: u64 = 30;
/// Ramp length in production: 30 days, so one step is one day.
pub const DEFAULT_RAMP_SECS: u64 = 30 * 86_400;
/// Qualifying counterparties needed before any growth. A counterparty qualifies
/// when its weighted on-time volume reaches `min_counterparty_contribution`.
/// Below three the limit is the capped baseline, so a two-party ring cannot
/// grow a limit, even with a dust third counterparty.
pub const MIN_COUNTERPARTIES: usize = 3;
/// `min_counterparty_contribution` defaults to the baseline divided by this (10%).
pub const MIN_CONTRIBUTION_DIVISOR: u128 = 10;
/// Most distinct contributing services one computation carries (so at most
/// as many counterparties, which are their owners).
pub const MAX_COUNTERPARTIES: usize = 32;
/// Most settlement records one computation carries.
pub const MAX_HISTORY: usize = 512;

/// One settlement, as recorded when a person's tab was paid.
#[cw_serde]
pub struct SettlementRecord {
    /// The service that was paid.
    pub service_id: String,
    /// The ME ID (DID) of the service's owner when it was paid: the
    /// counterparty the record counts under. `None` in records written before
    /// tab-book 0.6.0; the book fills it from the registry before computing,
    /// and a record whose owner stays unknown never counts.
    #[serde(default)]
    pub owner_did: Option<String>,
    /// Denom of the settlement.
    pub denom: String,
    /// Amount settled, in base units.
    pub amount: Uint128,
    /// Block time of the settlement, in seconds.
    pub settled_at: u64,
    /// Block time of the earliest delivery on that tab, in seconds; 0 means none was ever recorded.
    pub first_delivery_at: u64,
    /// Whether the service held the Curated tier when it was paid.
    pub curated: bool,
    /// Whether the service held a Bond in this denom when it was paid.
    pub bonded: bool,
    /// Whether the oldest delivery paid was still inside its settlement window.
    pub on_time: bool,
}

/// Free Bond of one service in one denom; it backs the owner its records name.
#[cw_serde]
pub struct BondEntry {
    /// The bonded service.
    pub service_id: String,
    /// Denom of the Bond.
    pub denom: String,
    /// Free Bond, in base units.
    pub amount: Uint128,
}

/// Baseline and ceiling for one tier and denom.
#[cw_serde]
pub struct CreditTerms {
    /// Credit before any history, in base units.
    pub baseline: Uint128,
    /// The most credit this tier may ever have, in base units.
    pub ceiling: Uint128,
}

impl CreditTerms {
    /// No credit at all.
    pub fn zero() -> Self {
        Self {
            baseline: Uint128::zero(),
            ceiling: Uint128::zero(),
        }
    }
}

/// Inputs other than history and Bonds.
#[cw_serde]
pub struct LimitParams {
    /// The denom the limit is for; records and Bonds in other denoms are ignored.
    pub denom: String,
    /// The person's own ME ID: a settlement with a service they own never counts.
    pub person_did: String,
    /// Baseline and ceiling from the person's tier (see [`terms_for_tier`]).
    pub terms: CreditTerms,
    /// Share of weighted history that becomes growth, in basis points.
    pub growth_factor_bps: u32,
    /// Length of the age ramp in seconds; a positive multiple of 30.
    pub ramp_secs: u64,
    /// Time the ages are measured against, in seconds.
    pub evaluated_at: u64,
    /// Weighted on-time volume (before the growth factor) a counterparty needs
    /// to count toward the three-counterparty minimum. Every counterparty
    /// still contributes its growth once the minimum is met.
    /// Use [`default_min_contribution`] unless configured otherwise.
    pub min_counterparty_contribution: Uint128,
}

/// A limit with the Bond it relies on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LimitDetail {
    /// The credit limit.
    pub limit: Uint128,
    /// Each service whose free Bond the growth relies on, with that part
    /// (above zero), in history order. A counterparty's capped contribution is
    /// laid over its services in the order they first appear, each up to its
    /// own free Bond. Empty when the limit is the capped baseline. While every
    /// listed service keeps at least this much free Bond, recomputing at the
    /// same time cannot give less (the limit only rises with each
    /// contribution), so a caller may keep the limit until one falls below.
    pub bonds_used: Vec<(String, Uint128)>,
}

/// Inputs this computation refuses rather than truncating.
#[derive(Error, Debug, PartialEq, Eq)]
pub enum LimitError {
    #[error("history has {length} records; at most {maximum} are evaluated")]
    HistoryTooLong { length: usize, maximum: usize },
    #[error("history reaches {count} contributing services; at most {maximum} are evaluated")]
    TooManyCounterparties { count: usize, maximum: usize },
    #[error("ramp_secs must be a positive multiple of {RAMP_STEPS}, got {ramp_secs}")]
    InvalidRamp { ramp_secs: u64 },
    #[error("growth_factor_bps must be at most {BPS}, got {growth_factor_bps}")]
    InvalidGrowthFactor { growth_factor_bps: u32 },
    #[error("service {service_id} appears more than once in the Bonds for this denom")]
    DuplicateBond { service_id: String },
}

impl LimitError {
    /// Stable short code, used in the golden vectors.
    pub fn code(&self) -> &'static str {
        match self {
            LimitError::HistoryTooLong { .. } => "history_too_long",
            LimitError::TooManyCounterparties { .. } => "too_many_counterparties",
            LimitError::InvalidRamp { .. } => "invalid_ramp",
            LimitError::InvalidGrowthFactor { .. } => "invalid_growth_factor",
            LimitError::DuplicateBond { .. } => "duplicate_bond",
        }
    }
}

/// The default `min_counterparty_contribution`: 10% of the baseline, rounded down.
pub fn default_min_contribution(baseline: Uint128) -> Uint128 {
    Uint128::new(baseline.u128() / MIN_CONTRIBUTION_DIVISOR)
}

/// Checks the parameters on their own, as a contract should at configuration
/// time: the ramp is a positive multiple of 30 seconds and the growth factor is
/// at most 10000. Returns the ramp step in seconds.
pub fn validate_params(params: &LimitParams) -> Result<u64, LimitError> {
    let step = ramp_step_secs(params.ramp_secs)?;
    if params.growth_factor_bps > BPS {
        return Err(LimitError::InvalidGrowthFactor {
            growth_factor_bps: params.growth_factor_bps,
        });
    }
    Ok(step)
}

/// Terms for a tier: tiers 0 and 1 get no credit, tier 2 gets `tier_two`.
pub fn terms_for_tier(tier: u8, tier_two: &CreditTerms) -> CreditTerms {
    if tier >= 2 {
        tier_two.clone()
    } else {
        CreditTerms::zero()
    }
}

/// Seconds per ramp step, or an error if `ramp_secs` is not a positive multiple of 30.
pub fn ramp_step_secs(ramp_secs: u64) -> Result<u64, LimitError> {
    if ramp_secs == 0 || ramp_secs % RAMP_STEPS != 0 {
        return Err(LimitError::InvalidRamp { ramp_secs });
    }
    Ok(ramp_secs / RAMP_STEPS)
}

/// Weight one settlement carries at `evaluated_at`, in basis points.
///
/// `2500 + 7500 * min(steps, 30) / 30`: 0.25x when it settles, 1.00x from 30 steps on,
/// a non-decreasing step ramp in between. An evaluation time at or before the
/// settlement returns the step-0 weight.
pub fn age_weight_bps(settled_at: u64, evaluated_at: u64, step_secs: u64) -> u32 {
    if evaluated_at <= settled_at || step_secs == 0 {
        return MIN_WEIGHT_BPS;
    }
    let steps = (evaluated_at - settled_at) / step_secs;
    if steps >= RAMP_STEPS {
        return MAX_WEIGHT_BPS;
    }
    // steps < 30, so the product fits easily and the cast back is exact.
    MIN_WEIGHT_BPS + ((u64::from(RAMP_SPAN_BPS) * steps) / RAMP_STEPS) as u32
}

/// `sum(Bonds in denom) * 9500 / 10000`: the ceiling Bonds put on any limit in
/// that denom. Each service may appear at most once per denom.
pub fn bond_cap(bonds: &[BondEntry], denom: &str) -> Result<Uint256, LimitError> {
    let mut seen: Vec<&str> = Vec::new();
    let mut sum = Uint256::zero();
    for bond in bonds.iter().filter(|b| b.denom == denom) {
        if seen.contains(&bond.service_id.as_str()) {
            return Err(LimitError::DuplicateBond {
                service_id: bond.service_id.clone(),
            });
        }
        seen.push(&bond.service_id);
        sum += Uint256::from(bond.amount);
    }
    Ok(sum * Uint256::from(BOND_CAP_BPS) / Uint256::from(BPS))
}

/// Whether a record may contribute at all, before its weight is known.
///
/// Each filter closes one way to manufacture credit: another denom (no
/// conversion exists), an uncurated or unbonded counterparty (self-registered
/// or uncollateralised vouching), a late settlement, and a settlement with no
/// strictly earlier delivery (history with no service behind it).
fn counts(record: &SettlementRecord, denom: &str) -> bool {
    record.denom == denom
        && record.curated
        && record.bonded
        && record.on_time
        && record.first_delivery_at != 0
        && record.first_delivery_at < record.settled_at
}

/// The credit limit in `params.denom`.
///
/// Checks, in order: history length, parameters, the 33rd service while
/// bucketing, duplicate Bonds. Steps: filter and bucket weighted value per
/// counterparty (the service's owner, never the person); compute the bond
/// cap; with fewer than three qualifying counterparties return the capped
/// baseline; otherwise convert buckets to growth, cap each counterparty's
/// growth at the free Bonds of its services together, solve the
/// concentration cap in closed form (at most the uncapped value), and take
/// the smaller of it and the bond cap; finally apply the tier ceiling.
///
/// Appending a record never lowers the result: it either fails a filter, or
/// adds non-negative weight to one bucket (and perhaps one more service's
/// Bond to its owner), which can only raise the uncapped value and the
/// concentration fixed point. Raising one service's Bond never lowers it
/// either.
pub fn credit_limit(
    history: &[SettlementRecord],
    bonds: &[BondEntry],
    params: &LimitParams,
) -> Result<Uint128, LimitError> {
    credit_limit_detail(history, bonds, params).map(|detail| detail.limit)
}

/// [`credit_limit`], with the Bond the limit relies on.
pub fn credit_limit_detail(
    history: &[SettlementRecord],
    bonds: &[BondEntry],
    params: &LimitParams,
) -> Result<LimitDetail, LimitError> {
    if history.len() > MAX_HISTORY {
        return Err(LimitError::HistoryTooLong {
            length: history.len(),
            maximum: MAX_HISTORY,
        });
    }
    let step_secs = validate_params(params)?;
    let bps = Uint256::from(BPS);

    // Step 1: filter and bucket weighted value per counterparty, the owner of
    // the service. Each service counts under the owner its first counting
    // record names (a service's owner never changes in the registry).
    let mut services: Vec<(&str, usize)> = Vec::new();
    let mut owners: Vec<&str> = Vec::new();
    let mut buckets: Vec<Uint256> = Vec::new();
    for record in history {
        if !counts(record, &params.denom) {
            continue;
        }
        // An unknown owner is never a distinct one, and never "not the person".
        let owner = match record.owner_did.as_deref() {
            Some(owner) if !owner.is_empty() && owner != params.person_did => owner,
            _ => continue,
        };
        let weight = age_weight_bps(record.settled_at, params.evaluated_at, step_secs);
        let weighted = Uint256::from(record.amount) * Uint256::from(weight) / bps;
        // A record that weighs nothing must not take a counterparty slot, or
        // dust settlements would reach the three-counterparty threshold for free.
        if weighted.is_zero() {
            continue;
        }
        let slot = match services.iter().find(|(id, _)| *id == record.service_id) {
            Some((_, slot)) => *slot,
            None => {
                if services.len() == MAX_COUNTERPARTIES {
                    return Err(LimitError::TooManyCounterparties {
                        count: MAX_COUNTERPARTIES + 1,
                        maximum: MAX_COUNTERPARTIES,
                    });
                }
                let slot = match owners.iter().position(|o| *o == owner) {
                    Some(slot) => slot,
                    None => {
                        owners.push(owner);
                        buckets.push(Uint256::zero());
                        owners.len() - 1
                    }
                };
                services.push((&record.service_id, slot));
                slot
            }
        };
        buckets[slot] += weighted;
    }

    // Step 2: the bond cap applies on every path.
    let cap = bond_cap(bonds, &params.denom)?;
    let baseline = Uint256::from(params.terms.baseline);
    let free = |id: &str| {
        bonds
            .iter()
            .find(|b| b.denom == params.denom && b.service_id == id)
            .map_or(Uint128::zero(), |b| b.amount)
    };

    let min_contribution = Uint256::from(params.min_counterparty_contribution);
    let qualifying = buckets.iter().filter(|b| **b >= min_contribution).count();
    let mut bonds_used = Vec::new();
    let limit = if qualifying < MIN_COUNTERPARTIES {
        // Step 3: too few qualifying counterparties, so the capped baseline only.
        baseline.min(cap)
    } else {
        // Step 4: growth contributions, one division per counterparty, each
        // capped at the free Bonds of that owner's services together.
        let growth = Uint256::from(params.growth_factor_bps);
        let mut contributions = Vec::with_capacity(buckets.len());
        for (slot, bucket) in buckets.iter().enumerate() {
            let own = services
                .iter()
                .filter(|(_, s)| *s == slot)
                .fold(Uint256::zero(), |acc, (id, _)| {
                    acc + Uint256::from(free(id))
                });
            let contribution = (*bucket * growth / bps).min(own);
            contributions.push(contribution);
        }
        // The Bond each service's share relies on, in history order: an
        // owner's contribution laid over its services, each up to its own Bond.
        let mut left = contributions.clone();
        for (id, slot) in &services {
            let own = free(id);
            let part = left[*slot].min(Uint256::from(own));
            if !part.is_zero() {
                left[*slot] -= part;
                // At most `own`, so it fits.
                bonds_used.push((id.to_string(), Uint128::try_from(part).unwrap_or(own)));
            }
        }

        // Step 5 and 6: the concentration cap (its first candidate is the
        // uncapped value), then the bond cap.
        concentration_capped(&mut contributions, baseline).min(cap)
    };

    // The tier ceiling, last. The result is at most the 128-bit ceiling, so it fits.
    let ceiling = params.terms.ceiling;
    Ok(LimitDetail {
        limit: Uint128::try_from(limit.min(Uint256::from(ceiling))).unwrap_or(ceiling),
        bonds_used,
    })
}

/// [`credit_limit`], or zero when it refuses its input. For callers that must
/// never fail (settlement, limit refreshes): zero credit is the safe answer,
/// and settling still works because it never depends on the limit.
pub fn credit_limit_or_zero(
    history: &[SettlementRecord],
    bonds: &[BondEntry],
    params: &LimitParams,
) -> Uint128 {
    credit_limit(history, bonds, params).unwrap_or_default()
}

/// The limit at which no counterparty contributes more than 25 percent.
///
/// The rule is a fixed point, `L = baseline + sum_i min(c_i, L / 4)`, with
/// value above the cap discarded. If `k` counterparties sit at the cap, then
/// `L = baseline + k * L / 4 + tail_k`, so `L_k = 4 * (baseline + tail_k) / (4 - k)`,
/// where `tail_k` sums the contributions ranked below the top `k`. `k >= 4` is
/// impossible (it would give `L > L`), so there are at most four candidates.
/// The fixed point is the smallest of them: the tests prove it equal to the
/// first candidate whose window is feasible (the top `k` at or above the cap,
/// the next at or below it) and check that on every small input and on random
/// 128-bit ones. `L_0` is the uncapped value, `baseline + total`.
///
/// Sorts `c` in place, descending.
fn concentration_capped(c: &mut [Uint256], baseline: Uint256) -> Uint256 {
    c.sort_unstable_by(|a, b| b.cmp(a));
    let divisor = u64::from(CONCENTRATION_DIVISOR);
    let four = Uint256::from(divisor);
    let mut rest = c.iter().fold(baseline, |acc, x| acc + *x);
    let mut best = rest;
    for (k, top) in c
        .iter()
        .enumerate()
        .take(CONCENTRATION_DIVISOR as usize - 1)
    {
        rest -= *top;
        best = best.min(four * rest / Uint256::from(divisor - 1 - k as u64));
    }
    best
}

#[cfg(kani)]
mod proofs;
#[cfg(test)]
mod tests;
