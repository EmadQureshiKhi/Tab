//! Properties of the credit limit over generated histories, Bonds and parameters.
//!
//! - the limit never exceeds the bond cap or the tier ceiling;
//! - appending a settlement never lowers the limit;
//! - evaluating later never lowers the limit (age only raises weight);
//! - the order of records does not matter;
//! - rounding always goes down: the integer limit is at most the exact value
//!   computed with rational arithmetic and no flooring anywhere;
//! - on wide and long inputs (up to 40 services, dust amounts, histories near
//!   512) the only refusals are the documented ones, and the total
//!   `credit_limit_or_zero` stays under the bond cap and the ceiling;
//! - a service listed twice in the Bonds of the denom is always refused;
//! - each counterparty adds at most its own free Bond: the limit is at most
//!   the baseline plus the Bonds it relies on, each no more than its Bond;
//! - raising a Bond never lowers the limit, and while every Bond the limit
//!   relies on stays, it never falls below the bond cap of what is left;
//! - settlements with services the person owns, or whose owner is unknown,
//!   never change the limit.
//!
//! Services are owned as [`owner`] says: several services share an owner,
//! one belongs to the person and one has no known owner.

use cosmwasm_std::{Uint128, Uint256};
use proptest::prelude::*;
use tab_limit::{
    bond_cap, credit_limit, credit_limit_detail, credit_limit_or_zero, ramp_step_secs, BondEntry,
    CreditTerms, LimitError, LimitParams, SettlementRecord, MAX_HISTORY, RAMP_STEPS,
};

const EVALUATED_AT: u64 = 1_800_000_000;
const DENOMS: [&str; 2] = ["umec", "uusdt"];
/// The person whose limit is computed.
const PERSON: &str = "person";

/// The owner of service `svc-<service>`: three owners share most services,
/// every eighth from the seventh belongs to the person, every eighth from the
/// eighth has no known owner.
fn owner(service: usize) -> Option<String> {
    match service % 8 {
        6 => Some(PERSON.to_string()),
        7 => None,
        s => Some(format!("owner-{}", s % 3)),
    }
}

fn amount() -> impl Strategy<Value = u128> {
    prop_oneof![
        3 => 0..2_000u128,
        5 => 0..100_000_000_000u128,
        1 => any::<u128>(),
    ]
}

fn ramp_secs() -> impl Strategy<Value = u64> {
    prop_oneof![
        Just(30u64 * 86_400),
        Just(1_800u64),
        Just(30u64),
        (1u64..10_000).prop_map(|k| k * RAMP_STEPS)
    ]
}

/// A record against `ramp`: up to 40 steps old (some in the future), mostly passing every filter.
fn record(ramp: u64) -> impl Strategy<Value = SettlementRecord> {
    let step = ramp / RAMP_STEPS;
    (
        0usize..8,
        prop::sample::select(&[0usize, 0, 0, 1][..]),
        amount(),
        0..=(40 * step),
        prop::bool::weighted(0.05),
        prop_oneof![8 => 1u64..=86_400, 1 => Just(0u64), 1 => Just(u64::MAX)],
        prop::bool::weighted(0.9),
        prop::bool::weighted(0.9),
        prop::bool::weighted(0.9),
    )
        .prop_map(
            move |(service, denom, amount, age, future, gap, curated, bonded, on_time)| {
                let settled_at = if future {
                    EVALUATED_AT + age
                } else {
                    EVALUATED_AT - age
                };
                // gap 0 means "no delivery"; u64::MAX means "delivered after settlement".
                let first_delivery_at = match gap {
                    0 => 0,
                    u64::MAX => settled_at + 1,
                    g => settled_at.saturating_sub(g).max(1),
                };
                SettlementRecord {
                    service_id: format!("svc-{service}"),
                    owner_did: owner(service),
                    denom: DENOMS[denom].to_string(),
                    amount: Uint128::new(amount),
                    settled_at,
                    first_delivery_at,
                    curated,
                    bonded,
                    on_time,
                }
            },
        )
}

/// Up to 8 Bonds, one per service (a service never repeats).
fn bonds() -> impl Strategy<Value = Vec<BondEntry>> {
    prop::collection::vec(
        (prop::sample::select(&[0usize, 0, 0, 1][..]), amount()),
        0..8,
    )
    .prop_map(|entries| {
        entries
            .into_iter()
            .enumerate()
            .map(|(s, (d, a))| BondEntry {
                service_id: format!("svc-{s}"),
                denom: DENOMS[d].to_string(),
                amount: Uint128::new(a),
            })
            .collect()
    })
}

fn params(ramp: u64) -> impl Strategy<Value = LimitParams> {
    (
        prop_oneof![1 => Just(0u128), 4 => 1..10_000_000_000u128, 1 => any::<u128>()],
        prop_oneof![3 => Just(u128::MAX), 2 => 0..100_000_000_000u128, 1 => any::<u128>()],
        prop_oneof![3 => Just(5_000u32), 2 => 0..=10_000u32],
        prop_oneof![2 => Just(None), 1 => Just(Some(0u128)), 1 => (0..1_000_000_000u128).prop_map(Some)],
    )
        .prop_map(move |(baseline, ceiling, growth, min)| LimitParams {
            denom: DENOMS[0].to_string(),
            person_did: PERSON.to_string(),
            terms: CreditTerms {
                baseline: Uint128::new(baseline),
                ceiling: Uint128::new(ceiling),
            },
            growth_factor_bps: growth,
            ramp_secs: ramp,
            evaluated_at: EVALUATED_AT,
            // None: the default, 10% of the baseline.
            min_counterparty_contribution: Uint128::new(min.unwrap_or(baseline / 10)),
        })
}

/// History, Bonds, parameters and one extra record, all against the same ramp.
fn case() -> impl Strategy<
    Value = (
        Vec<SettlementRecord>,
        Vec<BondEntry>,
        LimitParams,
        SettlementRecord,
    ),
> {
    ramp_secs().prop_flat_map(|ramp| {
        (
            prop::collection::vec(record(ramp), 0..40),
            bonds(),
            params(ramp),
            record(ramp),
        )
    })
}

/// Up to 40 services, many dust amounts, and histories from small to just past 512.
fn wide_case() -> impl Strategy<Value = (Vec<SettlementRecord>, Vec<BondEntry>, LimitParams)> {
    let record = (
        0usize..40,
        prop_oneof![3 => 0..8u128, 1 => 0..10_000_000u128],
        0..=(45 * 86_400u64),
        prop::bool::weighted(0.95),
    )
        .prop_map(|(service, amount, age, on_time)| {
            let settled_at = EVALUATED_AT - age;
            SettlementRecord {
                service_id: format!("svc-{service}"),
                // Each its own owner, so 33 services can contribute.
                owner_did: Some(format!("owner-{service}")),
                denom: DENOMS[0].to_string(),
                amount: Uint128::new(amount),
                settled_at,
                first_delivery_at: settled_at - 1,
                curated: true,
                bonded: true,
                on_time,
            }
        });
    let len = prop_oneof![1 => 0..64usize, 2 => 480..=520usize];
    (
        len.prop_flat_map(move |n| prop::collection::vec(record.clone(), n)),
        bonds(),
        params(30 * 86_400),
    )
}

fn u256(v: u128) -> Uint256 {
    Uint256::from(v)
}

/// A non-negative fraction `num / den`.
#[derive(Clone, Copy, Debug)]
struct Frac {
    num: Uint256,
    den: Uint256,
}

impl Frac {
    fn new(num: Uint256, den: Uint256) -> Self {
        Self { num, den }
    }
    fn lt(&self, other: &Frac) -> bool {
        self.num * other.den < other.num * self.den
    }
    fn min(self, other: Frac) -> Frac {
        if other.lt(&self) {
            other
        } else {
            self
        }
    }
}

/// The limit with exact arithmetic, scaled so every intermediate is an integer.
///
/// Contributions are exact multiples of `1 / D` with `D = 30 * 10000 * 10000`,
/// because weight is `(75000 + 7500 * steps) / 30` basis points. The step count
/// itself is part of the ramp's definition, not a rounding, so it is shared.
fn exact_limit(history: &[SettlementRecord], bonds: &[BondEntry], p: &LimitParams) -> Frac {
    let step = ramp_step_secs(p.ramp_secs).unwrap();
    let d = u256(30 * 10_000 * 10_000);
    let growth = u256(u128::from(p.growth_factor_bps));

    // Counterparties are owners; each service counts under the owner its
    // first counting record names, and backs that owner with its free Bond.
    let mut services: Vec<(String, usize)> = vec![];
    let mut owners: Vec<String> = vec![];
    let mut contributions: Vec<Uint256> = vec![];
    // Weighted volume before the growth factor, times 300000 (30 * 10000).
    let mut buckets: Vec<Uint256> = vec![];
    for r in history {
        let passes = r.denom == p.denom
            && r.curated
            && r.bonded
            && r.on_time
            && r.first_delivery_at != 0
            && r.first_delivery_at < r.settled_at
            && !r.amount.is_zero();
        let owner = match &r.owner_did {
            Some(o) if !o.is_empty() && *o != p.person_did => o.clone(),
            _ => continue,
        };
        if !passes {
            continue;
        }
        let steps = if p.evaluated_at <= r.settled_at {
            0
        } else {
            ((p.evaluated_at - r.settled_at) / step).min(RAMP_STEPS)
        };
        let weight_x30 = u256(75_000 + 7_500 * u128::from(steps));
        let volume = Uint256::from(r.amount) * weight_x30;
        let scaled = volume * growth;
        let i = match services.iter().find(|(id, _)| *id == r.service_id) {
            Some((_, i)) => *i,
            None => {
                let i = match owners.iter().position(|o| *o == owner) {
                    Some(i) => i,
                    None => {
                        owners.push(owner);
                        contributions.push(Uint256::zero());
                        buckets.push(Uint256::zero());
                        owners.len() - 1
                    }
                };
                services.push((r.service_id.clone(), i));
                i
            }
        };
        contributions[i] += scaled;
        buckets[i] += volume;
    }

    // Each counterparty's growth is capped at its services' free Bonds together.
    for (i, contribution) in contributions.iter_mut().enumerate() {
        let own = services
            .iter()
            .filter(|(_, o)| *o == i)
            .fold(Uint256::zero(), |acc, (id, _)| {
                acc + bonds
                    .iter()
                    .find(|b| b.denom == p.denom && b.service_id == *id)
                    .map_or(Uint256::zero(), |b| Uint256::from(b.amount))
            });
        *contribution = (*contribution).min(own * d);
    }

    let bond_sum = bonds
        .iter()
        .filter(|b| b.denom == p.denom)
        .fold(Uint256::zero(), |acc, b| acc + Uint256::from(b.amount));
    let one = Uint256::one();
    let cap = Frac::new(bond_sum * u256(9_500) * u256(300_000), one);
    let baseline = Uint256::from(p.terms.baseline) * d;
    let ceiling = Frac::new(Uint256::from(p.terms.ceiling) * d, one);

    let min = Uint256::from(p.min_counterparty_contribution) * u256(300_000);
    let qualifying = buckets.iter().filter(|b| **b >= min).count();
    let scaled = if qualifying < 3 {
        Frac::new(baseline, one).min(cap)
    } else {
        contributions.sort_unstable_by(|a, b| b.cmp(a));
        let n = contributions.len();
        let total = contributions
            .iter()
            .fold(Uint256::zero(), |acc, c| acc + *c);
        let mut prefix = Uint256::zero();
        let mut chosen: Option<Frac> = None;
        let mut best: Option<Frac> = None;
        for k in 0..=3usize.min(n) {
            if k > 0 {
                prefix += contributions[k - 1];
            }
            let rest = baseline + (total - prefix);
            let free = u256((4 - k) as u128);
            let candidate = Frac::new(u256(4) * rest, free);
            best = Some(best.map_or(candidate, |b| b.min(candidate)));
            let top = k == 0 || contributions[k - 1] * free >= rest;
            let under = k == n || contributions[k] * free <= rest;
            if top && under {
                chosen = Some(candidate);
                break;
            }
        }
        let concentration = chosen.or(best).unwrap();
        Frac::new(baseline + total, one).min(concentration).min(cap)
    };
    let scaled = scaled.min(ceiling);
    Frac::new(scaled.num, scaled.den * d)
}

/// 2,000 cases per property unless `PROPTEST_CASES` says otherwise.
fn config() -> ProptestConfig {
    let mut config = ProptestConfig::default();
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = 2_000;
    }
    config
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn never_exceeds_the_bond_cap_or_the_ceiling((history, bonds, p, _) in case()) {
        let limit = credit_limit(&history, &bonds, &p).unwrap();
        prop_assert!(Uint256::from(limit) <= bond_cap(&bonds, &p.denom).unwrap());
        prop_assert!(limit <= p.terms.ceiling);
    }

    #[test]
    fn a_settlement_never_lowers_the_limit((history, bonds, p, extra) in case()) {
        let before = credit_limit(&history, &bonds, &p).unwrap();
        let mut longer = history.clone();
        longer.push(extra);
        let after = credit_limit(&longer, &bonds, &p).unwrap();
        prop_assert!(after >= before, "{} then {}", before, after);
    }

    #[test]
    fn evaluating_later_never_lowers_the_limit((history, bonds, p, _) in case(), later in 0u64..(60 * 86_400)) {
        let now = credit_limit(&history, &bonds, &p).unwrap();
        let p_later = LimitParams { evaluated_at: p.evaluated_at + later, ..p };
        let then = credit_limit(&history, &bonds, &p_later).unwrap();
        prop_assert!(then >= now, "{} then {}", now, then);
    }

    #[test]
    fn order_of_records_does_not_matter(
        (history, shuffled, bonds, p) in case().prop_flat_map(|(h, b, p, _)| {
            (Just(h.clone()), Just(h).prop_shuffle(), Just(b), Just(p))
        }),
    ) {
        prop_assert_eq!(
            credit_limit(&history, &bonds, &p).unwrap(),
            credit_limit(&shuffled, &bonds, &p).unwrap()
        );
    }

    #[test]
    fn rounding_always_goes_down((history, bonds, p, _) in case()) {
        let limit = credit_limit(&history, &bonds, &p).unwrap();
        let exact = exact_limit(&history, &bonds, &p);
        prop_assert!(
            Uint256::from(limit) * exact.den <= exact.num,
            "integer {} above exact {}/{}", limit, exact.num, exact.den
        );
    }

    #[test]
    fn wide_and_long_inputs_refuse_only_as_documented((history, bonds, p) in wide_case()) {
        let cap = bond_cap(&bonds, &p.denom).unwrap();
        match credit_limit(&history, &bonds, &p) {
            Ok(limit) => {
                prop_assert!(Uint256::from(limit) <= cap);
                prop_assert_eq!(credit_limit_or_zero(&history, &bonds, &p), limit);
            }
            Err(LimitError::TooManyCounterparties { count: 33, maximum: 32 }) => {}
            Err(LimitError::HistoryTooLong { length, maximum: 512 }) => prop_assert!(length > MAX_HISTORY),
            Err(other) => prop_assert!(false, "unexpected refusal {}", other),
        }
        let total = credit_limit_or_zero(&history, &bonds, &p);
        prop_assert!(Uint256::from(total) <= cap && total <= p.terms.ceiling);
    }

    #[test]
    fn each_counterparty_adds_at_most_its_own_bond((history, bonds, p, _) in case()) {
        let detail = credit_limit_detail(&history, &bonds, &p).unwrap();
        let mut relied = Uint256::zero();
        for (service_id, used) in &detail.bonds_used {
            let own = bonds
                .iter()
                .find(|b| b.denom == p.denom && b.service_id == *service_id)
                .map(|b| b.amount);
            prop_assert!(!used.is_zero() && Some(*used) <= own, "{} uses {} of {:?}", service_id, used, own);
            relied += Uint256::from(*used);
        }
        prop_assert!(Uint256::from(detail.limit) <= Uint256::from(p.terms.baseline) + relied);
    }

    #[test]
    fn raising_a_bond_never_lowers_the_limit(
        (history, bonds, p, _) in case(),
        pick in any::<prop::sample::Index>(),
        more in 0..1_000_000_000_000u128,
    ) {
        let before = credit_limit(&history, &bonds, &p).unwrap();
        let mut raised = bonds.clone();
        if raised.is_empty() {
            raised.push(BondEntry { service_id: "svc-0".into(), denom: p.denom.clone(), amount: Uint128::zero() });
        }
        let i = pick.index(raised.len());
        raised[i].amount = raised[i].amount.saturating_add(Uint128::new(more));
        let after = credit_limit(&history, &raised, &p).unwrap();
        prop_assert!(after >= before, "{} then {}", before, after);
    }

    #[test]
    fn the_bonds_used_keep_the_limit((history, bonds, p, _) in case(), keep in prop::collection::vec(0u8..=2, 8)) {
        let detail = credit_limit_detail(&history, &bonds, &p).unwrap();
        // Every Bond falls, but none below what the limit relies on: to it
        // exactly, to zero when unused, or halfway between.
        let lowered: Vec<BondEntry> = bonds
            .iter()
            .enumerate()
            .map(|(i, b)| {
                let used = detail
                    .bonds_used
                    .iter()
                    .find(|(id, _)| b.denom == p.denom && *id == b.service_id)
                    .map_or(Uint128::zero(), |(_, used)| *used);
                let amount = match keep[i % keep.len()] {
                    0 => used,
                    1 => used + (b.amount - used) / Uint128::new(2),
                    _ => b.amount,
                };
                BondEntry { amount, ..b.clone() }
            })
            .collect();
        let after = credit_limit(&history, &lowered, &p).unwrap();
        let cap = bond_cap(&lowered, &p.denom).unwrap();
        prop_assert!(
            Uint256::from(after) >= Uint256::from(detail.limit).min(cap),
            "{} then {} under cap {}", detail.limit, after, cap
        );
    }

    #[test]
    fn own_and_unknown_owners_never_change_the_limit((history, bonds, p, extra) in case()) {
        let limit = credit_limit(&history, &bonds, &p).unwrap();
        let outside: Vec<SettlementRecord> = history
            .iter()
            .filter(|r| r.owner_did.as_deref().is_some_and(|o| o != PERSON))
            .cloned()
            .collect();
        prop_assert_eq!(credit_limit(&outside, &bonds, &p).unwrap(), limit);
        // The extra record, made the person's own or ownerless, changes nothing.
        for owner_did in [Some(PERSON.to_string()), None, Some(String::new())] {
            let mut longer = history.clone();
            longer.push(SettlementRecord { owner_did, ..extra.clone() });
            prop_assert_eq!(credit_limit(&longer, &bonds, &p).unwrap(), limit);
        }
    }

    #[test]
    fn a_repeated_bond_is_refused((history, mut bonds, p, _) in case(), pick in any::<prop::sample::Index>()) {
        let mut in_denom: Vec<BondEntry> = bonds.iter().filter(|b| b.denom == p.denom).cloned().collect();
        if in_denom.is_empty() {
            let only = BondEntry { service_id: "svc-only".into(), denom: p.denom.clone(), amount: Uint128::one() };
            bonds.push(only.clone());
            in_denom.push(only);
        }
        let repeated = in_denom[pick.index(in_denom.len())].clone();
        bonds.push(repeated.clone());
        prop_assert_eq!(
            credit_limit(&history, &bonds, &p),
            Err(LimitError::DuplicateBond { service_id: repeated.service_id })
        );
    }
}
