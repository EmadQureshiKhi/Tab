//! The credit limit as the book uses it: stored history and counterparties,
//! the limit cache, and the inputs to the pure `tab_limit::credit_limit`.

use std::collections::BTreeMap;

use cosmwasm_std::{Order, QuerierWrapper, StdResult, Storage, Uint128, Uint256};
use me_id::Tier;
use tab_limit::{
    credit_limit_detail, default_min_contribution, terms_for_tier, BondEntry, CreditTerms,
    LimitDetail, LimitError, LimitParams, SettlementRecord, BOND_CAP_BPS, BPS,
};
use tab_types::book::{LimitCache, HISTORY_RING, MAX_COUNTERPARTIES};

use crate::external;
use crate::state::{Config, COUNTERPARTIES, HISTORY, HISTORY_COUNT};

/// Baseline and ceiling for `tier` in `denom`; zero for a denom without credit terms.
pub fn terms(config: &Config, denom: &str, tier: Tier) -> CreditTerms {
    match config.credit.iter().find(|c| c.denom == denom) {
        Some(entry) => terms_for_tier(tier.as_u8(), &entry.tier_two),
        None => CreditTerms::zero(),
    }
}

/// Least free Bond a service must hold in `denom` when it is paid for the
/// settlement to count as bonded: the denom's `min_bond`, and never below one
/// base unit (a book migrated from before 0.5.0 stores zero).
pub fn min_bond(config: &Config, denom: &str) -> Uint128 {
    config
        .credit
        .iter()
        .find(|c| c.denom == denom)
        .map_or(Uint128::one(), |c| c.min_bond.max(Uint128::one()))
}

/// Whether a cached limit still holds: computed by this rule (counting
/// owners) at the live tier, and every service whose Bond its growth relies on
/// still has at least that much free Bond. A cache from before 0.6.0 counted
/// services, and one from before 0.5.0 records no Bonds, so neither holds and
/// each is recomputed at its next use.
pub fn cache_holds(cache: &LimitCache, tier: Tier, free: &BTreeMap<String, Uint128>) -> bool {
    cache.tier == tier
        && cache.by_owner
        && cache.bonds_used.as_ref().is_some_and(|used| {
            used.iter()
                .all(|(id, amount)| free.get(id).is_some_and(|f| f >= amount))
        })
}

/// The cache entry for a computed limit; a refused computation caches zero.
pub fn cache_of(tier: Tier, detail: Result<LimitDetail, LimitError>, now: u64) -> LimitCache {
    let detail = detail.unwrap_or(LimitDetail {
        limit: Uint128::zero(),
        bonds_used: vec![],
    });
    LimitCache {
        tier,
        value: detail.limit,
        computed_at: now,
        bonds_used: Some(detail.bonds_used),
        by_owner: true,
    }
}

/// The limit parameters for person `did` at `tier` in `denom`, evaluated at `now`.
pub fn params(config: &Config, did: &str, denom: &str, tier: Tier, now: u64) -> LimitParams {
    let entry = config.credit.iter().find(|c| c.denom == denom);
    let tier_two = entry
        .map(|c| c.tier_two.clone())
        .unwrap_or_else(CreditTerms::zero);
    let min_counterparty_contribution = entry
        .and_then(|c| c.min_counterparty_contribution)
        .unwrap_or_else(|| default_min_contribution(tier_two.baseline));
    LimitParams {
        denom: denom.to_string(),
        person_did: did.to_string(),
        terms: terms_for_tier(tier.as_u8(), &tier_two),
        growth_factor_bps: config.growth_factor_bps,
        ramp_secs: config.ramp_secs,
        evaluated_at: now,
        min_counterparty_contribution,
    }
}

/// Writes a settlement record into the ring, overwriting the oldest once 512 are held.
pub fn append_history(
    storage: &mut dyn Storage,
    did: &str,
    denom: &str,
    record: &SettlementRecord,
) -> StdResult<u32> {
    let count = HISTORY_COUNT
        .may_load(storage, (did, denom))?
        .unwrap_or_default();
    let index = (count % HISTORY_RING as u64) as u32;
    HISTORY.save(storage, (did, denom, index), record)?;
    HISTORY_COUNT.save(storage, (did, denom), &(count + 1))?;
    Ok(index)
}

/// Whether a settlement record can ever count toward a limit: the filter
/// `tab_limit::credit_limit` applies before weighing (any denom is the
/// caller's to match). A record failing it never contributes, at any age.
pub fn contributes(record: &SettlementRecord) -> bool {
    record.curated
        && record.bonded
        && record.on_time
        && record.first_delivery_at != 0
        && record.first_delivery_at < record.settled_at
        && !record.amount.is_zero()
}

/// The services a person has authorised or settled with in `denom`.
pub fn counterparties(storage: &dyn Storage, did: &str, denom: &str) -> StdResult<Vec<String>> {
    Ok(COUNTERPARTIES
        .may_load(storage, (did, denom))?
        .unwrap_or_default())
}

/// Adds `service_id` to the person's counterparties in `denom`. Returns
/// `false` without a change when 32 others are already listed.
pub fn add_counterparty(
    storage: &mut dyn Storage,
    did: &str,
    denom: &str,
    service_id: &str,
) -> StdResult<bool> {
    let mut list = counterparties(storage, did, denom)?;
    if list.iter().any(|s| s == service_id) {
        return Ok(true);
    }
    if list.len() >= MAX_COUNTERPARTIES {
        return Ok(false);
    }
    list.push(service_id.to_string());
    COUNTERPARTIES.save(storage, (did, denom), &list)?;
    Ok(true)
}

/// Bond entries for the limit, one per counterparty with a free Bond.
pub fn bond_entries(free: &BTreeMap<String, Uint128>, denom: &str) -> Vec<BondEntry> {
    free.iter()
        .filter(|(_, amount)| !amount.is_zero())
        .map(|(service_id, amount)| BondEntry {
            service_id: service_id.clone(),
            denom: denom.to_string(),
            amount: *amount,
        })
        .collect()
}

/// 95% of the free Bonds, rounded down, the same way `tab-limit` caps a limit.
pub fn bond_cap(free: &BTreeMap<String, Uint128>) -> Uint128 {
    let sum = free
        .values()
        .fold(Uint256::zero(), |acc, v| acc + Uint256::from(*v));
    let cap = sum * Uint256::from(BOND_CAP_BPS) / Uint256::from(BPS);
    Uint128::try_from(cap).unwrap_or(Uint128::MAX)
}

/// Fills in the service owner of each record written before 0.6.0 (which
/// stored none) that can count, from the registry's `billing`, once per
/// service, and returns where each record it named an owner for sits in
/// `records`. Bounded: such records' services are among the person's
/// counterparties (at most 32), and no more than 32 are read; a record whose
/// owner stays unknown never counts. A service's owner never changes in the
/// registry, so this is the owner the record would have stored.
fn fill_owners(
    querier: &QuerierWrapper,
    registry: &cosmwasm_std::Addr,
    records: &mut [SettlementRecord],
) -> StdResult<Vec<usize>> {
    let mut known: Vec<(String, Option<String>)> = Vec::new();
    let mut filled = Vec::new();
    for (at, record) in records.iter_mut().enumerate() {
        if record.owner_did.is_some() || !contributes(record) {
            continue;
        }
        let owner = match known.iter().find(|(id, _)| *id == record.service_id) {
            Some((_, owner)) => owner.clone(),
            None if known.len() < MAX_COUNTERPARTIES => {
                let owner =
                    external::billing(querier, registry, &record.service_id, &record.denom, &[])?
                        .service
                        .and_then(|s| s.owner());
                known.push((record.service_id.clone(), owner.clone()));
                owner
            }
            None => None,
        };
        if owner.is_some() {
            filled.push(at);
        }
        record.owner_did = owner;
    }
    Ok(filled)
}

/// A computed limit, and each record from before 0.6.0 whose owner the
/// computation read from the registry, by ring index, with that owner.
type Computed = (
    Result<LimitDetail, LimitError>,
    Vec<(u32, SettlementRecord)>,
);

/// The computation, and each record from before 0.6.0 whose owner it read
/// from the registry.
#[allow(clippy::too_many_arguments)]
fn compute_with_history(
    storage: &dyn Storage,
    querier: &QuerierWrapper,
    config: &Config,
    did: &str,
    denom: &str,
    tier: Tier,
    free: &BTreeMap<String, Uint128>,
    now: u64,
) -> StdResult<Computed> {
    let params = params(config, did, denom, tier, now);
    // Tiers 0 and 1, and denoms without credit terms, get nothing: skip the history read.
    if params.terms.ceiling.is_zero() {
        let none = LimitDetail {
            limit: Uint128::zero(),
            bonds_used: vec![],
        };
        return Ok((Ok(none), vec![]));
    }
    // Every stored settlement record of the person in the denom (at most
    // 512), with its ring index.
    let (indices, mut records): (Vec<u32>, Vec<SettlementRecord>) = HISTORY
        .prefix((did, denom))
        .range(storage, None, None, Order::Ascending)
        .collect::<StdResult<Vec<_>>>()?
        .into_iter()
        .unzip();
    let filled = fill_owners(querier, &config.registry, &mut records)?;
    let detail = credit_limit_detail(&records, &bond_entries(free, denom), &params);
    let named = filled
        .into_iter()
        .map(|at| (indices[at], records[at].clone()))
        .collect();
    Ok((detail, named))
}

/// The full computation from stored history and the given free Bonds, with
/// the Bonds the limit relies on. For queries: it stores nothing.
#[allow(clippy::too_many_arguments)]
pub fn compute(
    storage: &dyn Storage,
    querier: &QuerierWrapper,
    config: &Config,
    did: &str,
    denom: &str,
    tier: Tier,
    free: &BTreeMap<String, Uint128>,
    now: u64,
) -> StdResult<Result<LimitDetail, LimitError>> {
    let (detail, _) = compute_with_history(storage, querier, config, did, denom, tier, free, now)?;
    Ok(detail)
}

/// [`compute`] for an execute: it also stores the owner it read from the
/// registry on each record from before 0.6.0 (into the same ring slot, the
/// owner the record would have stored), so later computations make no
/// registry read for that record. A failed registry read stores nothing.
#[allow(clippy::too_many_arguments)]
pub fn compute_and_store_owners(
    storage: &mut dyn Storage,
    querier: &QuerierWrapper,
    config: &Config,
    did: &str,
    denom: &str,
    tier: Tier,
    free: &BTreeMap<String, Uint128>,
    now: u64,
) -> StdResult<Result<LimitDetail, LimitError>> {
    let (detail, named) =
        compute_with_history(storage, querier, config, did, denom, tier, free, now)?;
    for (index, record) in named {
        HISTORY.save(storage, (did, denom, index), &record)?;
    }
    Ok(detail)
}

/// The tier as the `tab_limit_refreshed` event writes it.
pub fn tier_name(tier: Tier) -> &'static str {
    match tier {
        Tier::Refused => "refused",
        Tier::Verified => "verified",
        Tier::Credit => "credit",
    }
}
