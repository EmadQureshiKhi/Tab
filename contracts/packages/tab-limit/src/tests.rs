//! Known answers. Every case states why its inputs were chosen and asserts the
//! fixed point it claims to solve, not only a literal.

use super::*;

const DENOM: &str = "umec";
const OTHER: &str = "uusdt";
const DAY: u64 = 86_400;
const EVALUATED_AT: u64 = 1_800_000_000;
const BASELINE: u128 = 5_000_000;
const GROWTH_BPS: u32 = 5_000;
/// A ceiling far above every answer here, so it never binds unless a case says so.
const HIGH_CEILING: u128 = 1_000_000_000_000_000;

/// The person whose limit every case computes.
const PERSON: &str = "2612000000001";

/// Every service here has its own owner unless a case says otherwise.
fn owner_of(service: &str) -> String {
    format!("owner of {service}")
}

fn params(baseline: u128) -> LimitParams {
    LimitParams {
        denom: DENOM.into(),
        person_did: PERSON.into(),
        terms: CreditTerms {
            baseline: Uint128::new(baseline),
            ceiling: Uint128::new(HIGH_CEILING),
        },
        growth_factor_bps: GROWTH_BPS,
        ramp_secs: DEFAULT_RAMP_SECS,
        evaluated_at: EVALUATED_AT,
        min_counterparty_contribution: default_min_contribution(Uint128::new(baseline)),
    }
}

/// A record that passes every filter, aged `age_days` whole days.
fn record(service: &str, amount: u128, age_days: u64) -> SettlementRecord {
    record_at(service, amount, age_days * DAY)
}

fn record_at(service: &str, amount: u128, seconds_ago: u64) -> SettlementRecord {
    let settled_at = EVALUATED_AT - seconds_ago;
    SettlementRecord {
        service_id: service.into(),
        owner_did: Some(owner_of(service)),
        denom: DENOM.into(),
        amount: Uint128::new(amount),
        settled_at,
        first_delivery_at: settled_at - 1,
        curated: true,
        bonded: true,
        on_time: true,
    }
}

fn bond(service: &str, amount: u128) -> BondEntry {
    BondEntry {
        service_id: service.into(),
        denom: DENOM.into(),
        amount: Uint128::new(amount),
    }
}

fn limit(history: &[SettlementRecord], bonds: &[BondEntry], p: &LimitParams) -> u128 {
    credit_limit(history, bonds, p).unwrap().u128()
}

fn worked_history() -> Vec<SettlementRecord> {
    vec![
        record("s1", 60_000_000, 30),
        record("s1", 40_000_000, 15),
        record("s2", 50_000_000, 30),
        record("s3", 20_000_000, 0),
    ]
}

fn worked_bonds() -> Vec<BondEntry> {
    vec![
        bond("s1", 400_000_000),
        bond("s2", 300_000_000),
        bond("s3", 300_000_000),
    ]
}

fn deep_bonds() -> Vec<BondEntry> {
    (1..=32)
        .map(|i| bond(&format!("s{i}"), 1_000_000_000_000))
        .collect()
}

fn balanced(a: [u128; 4]) -> Vec<SettlementRecord> {
    vec![
        record("s1", a[0], 30),
        record("s2", a[1], 30),
        record("s3", a[2], 30),
        record("s4", a[3], 30),
    ]
}

fn u256(v: u128) -> Uint256 {
    Uint256::from(v)
}

/// `record`, for a service owned by `owner`.
fn owned(service: &str, owner: &str, amount: u128, age_days: u64) -> SettlementRecord {
    SettlementRecord {
        owner_did: Some(owner.into()),
        ..record(service, amount, age_days)
    }
}

// ------------------------------------------------------------------ owners

/// Four curated, bonded services under one owner, with plenty of aged
/// history and deep Bonds: one counterparty, so no growth at all.
#[test]
fn four_services_of_one_owner_grow_nothing() {
    let history: Vec<SettlementRecord> = (1..=4)
        .map(|i| owned(&format!("s{i}"), "ring owner", 100_000_000, 30))
        .collect();
    let detail = credit_limit_detail(&history, &deep_bonds(), &params(BASELINE)).unwrap();
    assert_eq!(detail.limit.u128(), BASELINE);
    assert!(detail.bonds_used.is_empty());
}

/// The same four services under three real owners grow the limit.
#[test]
fn three_owners_grow_the_limit() {
    let history = vec![
        owned("s1", "owner a", 100_000_000, 30),
        owned("s2", "owner a", 100_000_000, 30),
        owned("s3", "owner b", 100_000_000, 30),
        owned("s4", "owner c", 100_000_000, 30),
    ];
    let l = limit(&history, &deep_bonds(), &params(BASELINE));
    // Contributions 100M (a, two services), 50M (b), 50M (c): all three sit
    // at the cap, so L = 4 * baseline.
    assert_eq!(l, 4 * BASELINE);
    // Two owners are still too few, however many services they run.
    let two = vec![
        owned("s1", "owner a", 100_000_000, 30),
        owned("s2", "owner a", 100_000_000, 30),
        owned("s3", "owner b", 100_000_000, 30),
        owned("s4", "owner b", 100_000_000, 30),
    ];
    assert_eq!(limit(&two, &deep_bonds(), &params(BASELINE)), BASELINE);
}

/// Settlements with services the person owns never count, and never take a
/// service slot.
#[test]
fn the_persons_own_services_never_count() {
    let mut history: Vec<SettlementRecord> = (1..=3)
        .map(|i| owned(&format!("s{i}"), PERSON, 100_000_000, 30))
        .collect();
    history.push(owned("s4", "owner a", 100_000_000, 30));
    history.push(owned("s5", "owner b", 100_000_000, 30));
    assert_eq!(limit(&history, &deep_bonds(), &params(BASELINE)), BASELINE);
    // A third outside owner unlocks growth; the person's own records still add nothing.
    history.push(owned("s6", "owner c", 100_000_000, 30));
    let with_own = limit(&history, &deep_bonds(), &params(BASELINE));
    let without_own = limit(&history[3..], &deep_bonds(), &params(BASELINE));
    assert!(with_own > BASELINE);
    assert_eq!(with_own, without_own);
    // 33 of the person's own services do not trip the service bound.
    let mut many: Vec<SettlementRecord> = (1..=33)
        .map(|i| owned(&format!("own{i}"), PERSON, 100_000_000, 30))
        .collect();
    many.extend(history[3..].iter().cloned());
    assert_eq!(limit(&many, &deep_bonds(), &params(BASELINE)), without_own);
}

/// A record whose owner is unknown (none stored, or empty) never counts.
#[test]
fn an_unknown_owner_never_counts() {
    let mut history = balanced([100_000_000; 4]);
    let full = limit(&history, &deep_bonds(), &params(BASELINE));
    assert!(full > BASELINE);
    history[1].owner_did = None;
    history[2].owner_did = Some(String::new());
    // Two known owners are left.
    assert_eq!(limit(&history, &deep_bonds(), &params(BASELINE)), BASELINE);
}

/// An owner's growth is capped at the free Bonds of its services together,
/// and the Bond the limit relies on is laid over those services in order.
#[test]
fn an_owners_bond_is_the_sum_of_its_services_bonds() {
    let history = vec![
        owned("s1", "owner a", 100_000_000, 30),
        owned("s2", "owner a", 100_000_000, 30),
        owned("s3", "owner b", 100_000_000, 30),
        owned("s4", "owner c", 100_000_000, 30),
    ];
    let mut bonds = deep_bonds();
    // Owner a's services hold 1M and 2M: its 100M of growth is capped at 3M.
    bonds[0].amount = Uint128::new(1_000_000);
    bonds[1].amount = Uint128::new(2_000_000);
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    // Contributions 3M, 50M, 50M: b and c sit at the cap, L = 4 * (5M + 3M) / 2,
    // and a's 3M is under L / 4 = 4M.
    assert_eq!(detail.limit.u128(), 16_000_000);
    assert_eq!(
        detail.bonds_used,
        vec![
            ("s1".to_string(), Uint128::new(1_000_000)),
            ("s2".to_string(), Uint128::new(2_000_000)),
            ("s3".to_string(), Uint128::new(50_000_000)),
            ("s4".to_string(), Uint128::new(50_000_000)),
        ]
    );
    // A contribution below the owner's first Bond relies on that one alone.
    bonds[0].amount = Uint128::new(500_000_000);
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    assert_eq!(
        detail.bonds_used[0],
        ("s1".to_string(), Uint128::new(100_000_000))
    );
    assert_eq!(detail.bonds_used[1].0, "s3");
}

/// Each service counts under the owner its first counting record names.
#[test]
fn a_service_counts_under_the_owner_its_first_record_names() {
    let history = vec![
        owned("s1", "owner a", 100_000_000, 30),
        owned("s2", "owner b", 100_000_000, 30),
        owned("s3", "owner c", 100_000_000, 30),
        // A later record naming another owner for s1 still counts under a.
        owned("s1", "owner d", 100_000_000, 30),
    ];
    let as_recorded = limit(&history, &deep_bonds(), &params(BASELINE));
    let mut same = history.clone();
    same[3].owner_did = Some("owner a".into());
    assert_eq!(as_recorded, limit(&same, &deep_bonds(), &params(BASELINE)));
}

/// The 33rd contributing service is refused even when few owners run them.
#[test]
fn the_service_bound_counts_services_not_owners() {
    let history: Vec<SettlementRecord> = (1..=33)
        .map(|i| owned(&format!("s{i}"), "one owner", 1_000_000, 30))
        .collect();
    assert_eq!(
        credit_limit(&history, &deep_bonds(), &params(BASELINE)),
        Err(LimitError::TooManyCounterparties {
            count: 33,
            maximum: 32
        })
    );
}

// ------------------------------------------------------------------ worked example

/// Buckets 85M, 50M, 5M; contributions 42.5M, 25M, 2.5M; uncapped 75M; the
/// concentration cap binds at 15M with the largest counted share exactly a quarter.
#[test]
fn worked_example_is_concentration_bound() {
    let l = limit(&worked_history(), &worked_bonds(), &params(BASELINE));
    assert_eq!(l, 15_000_000);
    let share = l / 4;
    assert_eq!(BASELINE + share + share + 2_500_000, l, "fixed point");
    assert_eq!(share, 3_750_000);
}

/// Bonds summing to 10M put the cap at 9.5M, strictly under the Bonds.
#[test]
fn worked_example_with_small_bonds_is_bond_bound() {
    let bonds = vec![
        bond("s1", 4_000_000),
        bond("s2", 3_000_000),
        bond("s3", 3_000_000),
    ];
    let l = limit(&worked_history(), &bonds, &params(BASELINE));
    assert_eq!(l, 9_500_000);
    assert!(l < 10_000_000);
}

/// Four curated counterparties with plenty of aged history, each bonded with
/// one base unit, beside one deeply bonded service with no history: each adds
/// at most its own unit, so the honest Bond lends the ring nothing.
#[test]
fn a_dust_bonded_counterparty_adds_at_most_its_own_bond() {
    let history = balanced([100_000_000; 4]);
    let mut bonds = vec![
        bond("s1", 1),
        bond("s2", 1),
        bond("s3", 1),
        bond("s4", 1),
        bond("honest", 1_000_000_000_000),
    ];
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    assert_eq!(detail.limit.u128(), BASELINE + 4);
    let one = Uint128::one();
    assert_eq!(
        detail.bonds_used,
        vec![
            ("s1".to_string(), one),
            ("s2".to_string(), one),
            ("s3".to_string(), one),
            ("s4".to_string(), one),
        ]
    );
    // With real Bonds the same history earns its growth: 50M each, held to a
    // quarter of the limit by concentration, 4 * 5M at k = 3... at k = 4 none.
    for b in bonds.iter_mut().take(4) {
        b.amount = Uint128::new(1_000_000_000);
    }
    let grown = limit(&history, &bonds, &params(BASELINE));
    assert_eq!(grown, BASELINE + 4 * 50_000_000);
}

/// A counterparty with history but no Bond entry (its Bond withdrawn, or it
/// is no longer listed) adds nothing; the other three still count.
#[test]
fn a_counterparty_without_a_bond_adds_nothing() {
    let history = balanced([40_000_000; 4]);
    let bonds = vec![
        bond("s1", 1_000_000_000),
        bond("s2", 1_000_000_000),
        bond("s3", 1_000_000_000),
    ];
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    // Contributions 20M, 20M, 20M, 0: four at the cap is impossible, so k = 3
    // gives 4 * (5M + 0) = 20M, below the uncapped 65M.
    assert_eq!(detail.limit.u128(), 20_000_000);
    assert_eq!(detail.bonds_used.len(), 3);
    assert!(detail.bonds_used.iter().all(|(id, _)| id != "s4"));
}

/// A Bond between zero and the contribution caps it exactly.
#[test]
fn a_bond_below_the_contribution_caps_it_exactly() {
    let history = balanced([40_000_000; 4]);
    let bonds = vec![
        bond("s1", 1_000_000_000),
        bond("s2", 1_000_000_000),
        bond("s3", 1_000_000_000),
        bond("s4", 3_000_000),
    ];
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    // Contributions 20M, 20M, 20M, 3M: k = 3 gives 4 * (5M + 3M) = 32M.
    assert_eq!(detail.limit.u128(), 32_000_000);
    assert!(detail
        .bonds_used
        .contains(&("s4".to_string(), Uint128::new(3_000_000))));
}

/// The baseline path relies on no counterparty's Bond.
#[test]
fn the_baseline_relies_on_no_bond() {
    let history = vec![record("s1", 60_000_000, 30), record("s2", 50_000_000, 30)];
    let bonds = vec![bond("s1", 400_000_000), bond("s2", 300_000_000)];
    let detail = credit_limit_detail(&history, &bonds, &params(BASELINE)).unwrap();
    assert_eq!(detail.limit.u128(), BASELINE);
    assert!(detail.bonds_used.is_empty());
}

#[test]
fn two_counterparties_return_the_baseline() {
    let history = vec![
        record("s1", 60_000_000, 30),
        record("s1", 40_000_000, 15),
        record("s2", 50_000_000, 30),
    ];
    let bonds = vec![bond("s1", 400_000_000), bond("s2", 300_000_000)];
    assert_eq!(limit(&history, &bonds, &params(BASELINE)), BASELINE);
    assert_eq!(bond_cap(&bonds, DENOM).unwrap(), u256(665_000_000));
}

// ------------------------------------------------------------------ concentration candidates

/// k = 0: four 1M contributions against a 5M baseline; L/4 is above each, so growth passes through.
#[test]
fn candidate_zero_leaves_growth_intact() {
    let l = limit(&balanced([2_000_000; 4]), &deep_bonds(), &params(BASELINE));
    assert_eq!(l, 9_000_000);
    assert_eq!(l, BASELINE + 4_000_000);
}

/// k = 1: contributions 20M, 1M, 1M, 1M give 4 * (5M + 3M) / 3, floored.
/// The answer must not depend on the order records arrive in.
#[test]
fn candidate_one_caps_the_largest() {
    let l = limit(
        &balanced([40_000_000, 2_000_000, 2_000_000, 2_000_000]),
        &deep_bonds(),
        &params(BASELINE),
    );
    assert_eq!(l, 10_666_666);
    assert_eq!(BASELINE + l / 4 + 3_000_000, l, "fixed point");
    let reordered = limit(
        &balanced([2_000_000, 2_000_000, 40_000_000, 2_000_000]),
        &deep_bonds(),
        &params(BASELINE),
    );
    assert_eq!(reordered, l);
}

/// k = 2: two contributions far above the cap.
#[test]
fn candidate_two_caps_two() {
    let l = limit(
        &balanced([40_000_000, 40_000_000, 2_000_000, 2_000_000]),
        &deep_bonds(),
        &params(BASELINE),
    );
    // 4 * (5M + 2M) / 2
    assert_eq!(l, 14_000_000);
    assert_eq!(BASELINE + 2 * (l / 4) + 2_000_000, l, "fixed point");
}

/// k = 3: contributions 10M, 10M, 10M, 0.1M give 4 * (5M + 0.1M).
#[test]
fn candidate_three_caps_three() {
    let l = limit(
        &balanced([20_000_000, 20_000_000, 20_000_000, 200_000]),
        &deep_bonds(),
        &params(BASELINE),
    );
    assert_eq!(l, 20_400_000);
    let share = l / 4;
    assert_eq!(BASELINE + 3 * share + 100_000, l, "fixed point");
}

/// Exactly three counterparties, all far above the cap: k = n = 3, so L = 4 * baseline.
#[test]
fn three_counterparties_all_capped() {
    let history = vec![
        record("s1", 900_000_000, 30),
        record("s2", 900_000_000, 30),
        record("s3", 900_000_000, 30),
    ];
    assert_eq!(
        limit(&history, &deep_bonds(), &params(BASELINE)),
        4 * BASELINE
    );
}

// ------------------------------------------------------------------ age ramp

#[test]
fn age_weight_ramp_by_day() {
    for (days, expected) in [
        (0, 2_500),
        (1, 2_750),
        (15, 6_250),
        (29, 9_750),
        (30, 10_000),
        (31, 10_000),
    ] {
        assert_eq!(
            age_weight_bps(EVALUATED_AT - days * DAY, EVALUATED_AT, DAY),
            expected,
            "{days} days"
        );
    }
    assert_eq!(
        age_weight_bps(EVALUATED_AT - (DAY - 1), EVALUATED_AT, DAY),
        2_500,
        "under one day"
    );
    assert_eq!(
        age_weight_bps(EVALUATED_AT, EVALUATED_AT, DAY),
        2_500,
        "equal times"
    );
    assert_eq!(
        age_weight_bps(EVALUATED_AT + DAY, EVALUATED_AT, DAY),
        2_500,
        "evaluated before settled"
    );
    assert_eq!(
        age_weight_bps(EVALUATED_AT - 365 * DAY, EVALUATED_AT, DAY),
        10_000,
        "one year"
    );
    assert_eq!(
        age_weight_bps(0, EVALUATED_AT, 0),
        2_500,
        "zero step is the floor"
    );
}

#[test]
fn ramp_step_must_divide_evenly() {
    assert_eq!(ramp_step_secs(DEFAULT_RAMP_SECS), Ok(DAY));
    assert_eq!(ramp_step_secs(1_800), Ok(60));
    assert_eq!(ramp_step_secs(30), Ok(1));
    for bad in [0, 29, 31, 1_801] {
        assert_eq!(
            ramp_step_secs(bad),
            Err(LimitError::InvalidRamp { ramp_secs: bad })
        );
        let p = LimitParams {
            ramp_secs: bad,
            ..params(BASELINE)
        };
        assert_eq!(
            credit_limit(&[], &[], &p),
            Err(LimitError::InvalidRamp { ramp_secs: bad })
        );
    }
}

/// The ramp as it reaches the limit, with both caps held non-binding and asserted so.
#[test]
fn age_ramp_through_credit_limit() {
    let bonds = deep_bonds();
    let cap = bond_cap(&bonds, DENOM).unwrap();
    let mut previous = 0;
    for (days, expected) in [
        (0, 8_000_000),
        (1, 8_300_000),
        (15, 12_500_000),
        (29, 16_700_000),
        (30, 17_000_000),
        (31, 17_000_000),
    ] {
        let history = vec![
            record("s1", 8_000_000, days),
            record("s2", 8_000_000, days),
            record("s3", 8_000_000, days),
        ];
        let l = limit(&history, &bonds, &params(BASELINE));
        assert_eq!(l, expected, "{days} days");
        let weighted = 8_000_000
            * u128::from(age_weight_bps(history[0].settled_at, EVALUATED_AT, DAY))
            / 10_000;
        assert_eq!(
            l,
            BASELINE + 3 * (weighted * u128::from(GROWTH_BPS) / 10_000),
            "concentration must not bind"
        );
        assert!(u256(l) < cap, "bond cap must not bind");
        if days > 0 && days <= 30 {
            assert!(l > previous, "the ramp rises");
        }
        if days == 31 {
            assert_eq!(l, previous, "the ramp clamps");
        }
        previous = l;
    }
}

/// A 30-minute ramp (60-second steps) gives the same answers at the same step counts.
#[test]
fn short_ramp_matches_the_daily_ramp_step_for_step() {
    let bonds = deep_bonds();
    for (steps, expected) in [
        (0, 8_000_000),
        (1, 8_300_000),
        (15, 12_500_000),
        (29, 16_700_000),
        (30, 17_000_000),
    ] {
        let history: Vec<_> = ["s1", "s2", "s3"]
            .iter()
            .map(|s| record_at(s, 8_000_000, steps * 60))
            .collect();
        let p = LimitParams {
            ramp_secs: 1_800,
            ..params(BASELINE)
        };
        assert_eq!(limit(&history, &bonds, &p), expected, "{steps} steps");
    }
}

// ------------------------------------------------------------------ filters

fn with_fourth<F: FnOnce(&mut SettlementRecord)>(change: F) -> u128 {
    let mut history = worked_history();
    change(&mut history[3]);
    limit(&history, &worked_bonds(), &params(BASELINE))
}

#[test]
fn other_denom_is_excluded() {
    assert_eq!(with_fourth(|r| r.denom = OTHER.into()), BASELINE);
}

#[test]
fn uncurated_is_excluded() {
    assert_eq!(with_fourth(|r| r.curated = false), BASELINE);
}

#[test]
fn unbonded_is_excluded() {
    assert_eq!(with_fourth(|r| r.bonded = false), BASELINE);
}

/// Only on-time settlements count toward growth.
#[test]
fn late_settlement_is_excluded() {
    assert_eq!(with_fourth(|r| r.on_time = false), BASELINE);
    assert_eq!(with_fourth(|_| {}), 15_000_000);
}

#[test]
fn zero_weight_does_not_count_as_a_counterparty() {
    assert_eq!(with_fourth(|r| r.amount = Uint128::zero()), BASELINE);
    // 3 base units at 0.25x floors to zero as well.
    assert_eq!(with_fourth(|r| r.amount = Uint128::new(3)), BASELINE);
    // 4 base units at 0.25x is one unit of weight: a counterparty, but below the
    // minimum contribution, so it does not reach the three-counterparty minimum...
    assert_eq!(with_fourth(|r| r.amount = Uint128::new(4)), BASELINE);
    // ...unless the minimum is zero, when any weight counts.
    let mut history = worked_history();
    history[3].amount = Uint128::new(4);
    let p = LimitParams {
        min_counterparty_contribution: Uint128::zero(),
        ..params(BASELINE)
    };
    assert!(limit(&history, &worked_bonds(), &p) > BASELINE);
}

#[test]
fn delivery_must_be_strictly_earlier() {
    assert_eq!(
        with_fourth(|r| r.first_delivery_at = r.settled_at - 1),
        15_000_000
    );
    assert_eq!(
        with_fourth(|r| r.first_delivery_at = r.settled_at),
        BASELINE
    );
    assert_eq!(
        with_fourth(|r| r.first_delivery_at = r.settled_at + 1),
        BASELINE
    );
    assert_eq!(with_fourth(|r| r.first_delivery_at = 0), BASELINE);
}

/// The outcome flips exactly at the settlement instant, on the growth branch (21M counted, 17M not).
#[test]
fn delivery_precedence_table() {
    let settled_at = EVALUATED_AT - 30 * DAY;
    let precedence = |delivery_at: u64| {
        let mut history = balanced([8_000_000; 4]);
        history[3].first_delivery_at = delivery_at;
        limit(&history, &deep_bonds(), &params(BASELINE))
    };
    for (delivery_at, counted) in [
        (1, true),
        (settled_at - 1_000_000, true),
        (settled_at - DAY, true),
        (settled_at - 2, true),
        (settled_at - 1, true),
        (settled_at, false),
        (settled_at + 1, false),
        (settled_at + 2, false),
        (settled_at + DAY, false),
        (settled_at + 1_000_000, false),
    ] {
        assert_eq!(
            precedence(delivery_at),
            if counted { 21_000_000 } else { 17_000_000 },
            "{delivery_at}"
        );
    }
    assert_eq!(precedence(0), 17_000_000, "no delivery");
}

// ------------------------------------------------------------------ bond cap

#[test]
fn zero_bond_sum_gives_zero_on_both_paths() {
    let p = params(BASELINE);
    assert_eq!(bond_cap(&[], DENOM).unwrap(), Uint256::zero());
    assert_eq!(limit(&worked_history(), &[], &p), 0, "growth path");
    assert_eq!(
        limit(&worked_history(), &[bond("s1", 0), bond("s2", 0)], &p),
        0,
        "zero amounts"
    );
    let elsewhere = vec![BondEntry {
        denom: OTHER.into(),
        ..bond("s1", 900_000_000)
    }];
    assert_eq!(
        bond_cap(&elsewhere, DENOM).unwrap(),
        Uint256::zero(),
        "another denom is not cover"
    );
    assert_eq!(limit(&worked_history(), &elsewhere, &p), 0);
    assert_eq!(
        limit(&[record("s1", 60_000_000, 30)], &[], &p),
        0,
        "baseline path"
    );
}

#[test]
fn bond_cap_floors_once_over_the_sum() {
    // Per-entry flooring would give 0 + 0 + 0; over the sum it is floor(3 * 0.95) = 2.
    assert_eq!(
        bond_cap(&[bond("a", 1), bond("b", 1), bond("c", 1)], DENOM).unwrap(),
        u256(2)
    );
}

// ------------------------------------------------------------------ tier terms and ceiling

#[test]
fn tiers_zero_and_one_get_no_credit() {
    let tier_two = CreditTerms {
        baseline: Uint128::new(BASELINE),
        ceiling: Uint128::new(HIGH_CEILING),
    };
    for tier in [0, 1] {
        let p = LimitParams {
            terms: terms_for_tier(tier, &tier_two),
            ..params(BASELINE)
        };
        assert_eq!(
            limit(&worked_history(), &worked_bonds(), &p),
            0,
            "tier {tier}"
        );
    }
    let p = LimitParams {
        terms: terms_for_tier(2, &tier_two),
        ..params(BASELINE)
    };
    assert_eq!(limit(&worked_history(), &worked_bonds(), &p), 15_000_000);
}

#[test]
fn ceiling_binds_on_both_paths() {
    let p = LimitParams {
        terms: CreditTerms {
            baseline: Uint128::new(BASELINE),
            ceiling: Uint128::new(12_000_000),
        },
        ..params(BASELINE)
    };
    assert_eq!(
        limit(&worked_history(), &worked_bonds(), &p),
        12_000_000,
        "growth path"
    );
    let p = LimitParams {
        terms: CreditTerms {
            baseline: Uint128::new(BASELINE),
            ceiling: Uint128::new(1_000_000),
        },
        ..params(BASELINE)
    };
    assert_eq!(limit(&[], &worked_bonds(), &p), 1_000_000, "baseline path");
}

// ------------------------------------------------------------------ bounds

#[test]
fn history_bound_refuses_the_513th_record() {
    let uniform = |n: usize| -> Vec<SettlementRecord> {
        (0..n)
            .map(|i| record(["s1", "s2", "s3"][i % 3], 1_000_000, 30))
            .collect()
    };
    assert!(limit(&uniform(512), &deep_bonds(), &params(BASELINE)) > 0);
    assert_eq!(
        credit_limit(&uniform(513), &deep_bonds(), &params(BASELINE)),
        Err(LimitError::HistoryTooLong {
            length: 513,
            maximum: 512
        })
    );
}

#[test]
fn counterparty_bound_refuses_the_33rd() {
    let distinct = |n: usize| -> Vec<SettlementRecord> {
        (1..=n)
            .map(|i| record(&format!("s{i}"), 1_000_000, 30))
            .collect()
    };
    assert!(limit(&distinct(32), &deep_bonds(), &params(BASELINE)) > 0);
    assert_eq!(
        credit_limit(&distinct(33), &deep_bonds(), &params(BASELINE)),
        Err(LimitError::TooManyCounterparties {
            count: 33,
            maximum: 32
        })
    );
    // Filtered records do not take slots: 40 services, 8 of them late.
    let mut mixed = distinct(40);
    for r in mixed.iter_mut().skip(32) {
        r.on_time = false;
    }
    assert!(credit_limit(&mixed, &deep_bonds(), &params(BASELINE)).is_ok());
}

#[test]
fn error_codes_are_stable() {
    assert_eq!(
        LimitError::HistoryTooLong {
            length: 0,
            maximum: 0
        }
        .code(),
        "history_too_long"
    );
    assert_eq!(
        LimitError::TooManyCounterparties {
            count: 0,
            maximum: 0
        }
        .code(),
        "too_many_counterparties"
    );
    assert_eq!(
        LimitError::InvalidRamp { ramp_secs: 0 }.code(),
        "invalid_ramp"
    );
    assert_eq!(
        LimitError::InvalidGrowthFactor {
            growth_factor_bps: 0
        }
        .code(),
        "invalid_growth_factor"
    );
    assert_eq!(
        LimitError::DuplicateBond {
            service_id: String::new()
        }
        .code(),
        "duplicate_bond"
    );
}

// ------------------------------------------------------------------ monotonicity on append

/// Nine appends walking every regime: below the threshold, crossing it, a
/// filtered denom, the concentration cap newly binding, a fourth counterparty,
/// a zero-weight record, a delivery that is not strictly earlier, a late
/// settlement, and a day-0 append into an existing bucket.
fn append_chain() -> Vec<SettlementRecord> {
    let mut h = vec![
        record("s1", 8_000_000, 30),
        record("s2", 8_000_000, 30),
        record("s3", 8_000_000, 30),
        record("s4", 8_000_000, 30),
        record("s1", 100_000_000, 30),
        record("s4", 8_000_000, 30),
        record("s1", 0, 30),
        record("s1", 8_000_000, 30),
        record("s3", 50_000_000, 30),
        record("s2", 8_000_000, 0),
    ];
    h[3].denom = OTHER.into();
    h[7].first_delivery_at = h[7].settled_at;
    h[8].on_time = false;
    h
}

#[test]
fn append_never_lowers_the_limit() {
    let full = append_chain();
    let limits: Vec<u128> = (0..=full.len())
        .map(|n| limit(&full[..n], &deep_bonds(), &params(BASELINE)))
        .collect();
    for pair in limits.windows(2) {
        assert!(pair[1] >= pair[0], "{limits:?}");
    }
    assert_eq!(&limits[..3], &[BASELINE; 3], "below the threshold");
    assert_eq!(
        limits[3], 17_000_000,
        "third counterparty crosses the threshold"
    );
    assert_eq!(limits[4], limits[3], "another denom does not move it");
    assert_eq!(limits[5], 17_333_333, "concentration cap binds");
    assert_eq!(
        BASELINE + limits[5] / 4 + 4_000_000 + 4_000_000,
        limits[5],
        "fixed point"
    );
    assert_eq!(limits[6], 22_666_666, "fourth counterparty");
    assert_eq!(limits[7], limits[6], "zero weight");
    assert_eq!(limits[8], limits[7], "delivery not strictly earlier");
    assert_eq!(limits[9], limits[8], "late settlement");
    assert_eq!(
        limits[10], 24_000_000,
        "day-0 append into an existing bucket"
    );
}

#[test]
fn append_stays_monotone_under_a_binding_bond_cap() {
    let bonds = vec![
        bond("s1", 4_000_000),
        bond("s2", 3_000_000),
        bond("s3", 3_000_000),
    ];
    let full = append_chain();
    let mut previous = 0;
    for n in 0..=full.len() {
        let l = limit(&full[..n], &bonds, &params(BASELINE));
        assert!(l >= previous);
        assert_eq!(l, if n < 3 { BASELINE } else { 9_500_000 }, "prefix {n}");
        previous = l;
    }
}

/// Twelve 2M settlements over three services: spread across 30 days they earn
/// strictly more than the same total settled inside one day.
#[test]
fn burst_earns_less_than_spread() {
    let bonds = deep_bonds();
    let cap = bond_cap(&bonds, DENOM).unwrap();
    let span = |offsets: [u64; 4]| -> Vec<SettlementRecord> {
        ["s1", "s2", "s3"]
            .iter()
            .flat_map(|s| offsets.iter().map(move |o| record_at(s, 2_000_000, *o)))
            .collect()
    };
    let spread = span([30 * DAY, 20 * DAY, 10 * DAY, 0]);
    let burst = span([0, 3_600, 12 * 3_600, 23 * 3_600]);
    let total = |h: &[SettlementRecord]| h.iter().map(|r| r.amount.u128()).sum::<u128>();
    assert_eq!(total(&spread), 24_000_000);
    assert_eq!(total(&burst), 24_000_000);
    let spread_limit = limit(&spread, &bonds, &params(BASELINE));
    let burst_limit = limit(&burst, &bonds, &params(BASELINE));
    assert_eq!(spread_limit, BASELINE + 7_500_000);
    assert_eq!(burst_limit, BASELINE + 3_000_000);
    assert!(u256(spread_limit) < cap && u256(burst_limit) < cap);
    assert!(burst_limit < spread_limit);
}

// ------------------------------------------------------------------ width

/// The largest amounts the types allow do not overflow: intermediates are 256-bit.
#[test]
fn extreme_amounts_stay_exact() {
    let max = u128::MAX;
    let history: Vec<_> = (0..512)
        .map(|i| record(["s1", "s2", "s3", "s4"][i % 4], max, 30))
        .collect();
    let bonds: Vec<_> = (0..64).map(|i| bond(&format!("s{i}"), max)).collect();
    let p = LimitParams {
        terms: CreditTerms {
            baseline: Uint128::MAX,
            ceiling: Uint128::MAX,
        },
        growth_factor_bps: BPS,
        ..params(BASELINE)
    };
    assert_eq!(credit_limit(&history, &bonds, &p).unwrap(), Uint128::MAX);
}

// ------------------------------------------------------------------ refusals and dust

/// The same service twice in the Bond list would count its Bond twice.
#[test]
fn duplicate_bonds_are_refused() {
    let mut bonds = worked_bonds();
    bonds.push(bond("s1", 400_000_000));
    assert_eq!(
        credit_limit(&worked_history(), &bonds, &params(BASELINE)),
        Err(LimitError::DuplicateBond {
            service_id: "s1".into()
        })
    );
    // The same service in another denom is a different Bond.
    let mut other = worked_bonds();
    other.push(BondEntry {
        denom: OTHER.into(),
        ..bond("s1", 400_000_000)
    });
    assert!(credit_limit(&worked_history(), &other, &params(BASELINE)).is_ok());
}

/// A growth factor above 100% is a configuration error.
#[test]
fn growth_factor_above_10000_is_refused() {
    let p = LimitParams {
        growth_factor_bps: 10_001,
        ..params(BASELINE)
    };
    assert_eq!(
        credit_limit(&worked_history(), &worked_bonds(), &p),
        Err(LimitError::InvalidGrowthFactor {
            growth_factor_bps: 10_001
        })
    );
    let p = LimitParams {
        growth_factor_bps: 10_000,
        ..params(BASELINE)
    };
    assert!(credit_limit(&worked_history(), &worked_bonds(), &p).is_ok());
}

/// A two-party ring plus a dust third counterparty must not unlock growth.
#[test]
fn a_dust_third_counterparty_does_not_unlock_growth() {
    let history = vec![
        record("s1", 900_000_000, 30),
        record("s2", 900_000_000, 30),
        // Weighs 4 base units: above zero, far below 10% of the baseline.
        record("s3", 4, 30),
    ];
    assert_eq!(limit(&history, &deep_bonds(), &params(BASELINE)), BASELINE);
    // A third counterparty with real volume does unlock growth.
    let real = vec![
        history[0].clone(),
        history[1].clone(),
        record("s3", 1_000_000, 30),
    ];
    assert!(limit(&real, &deep_bonds(), &params(BASELINE)) > BASELINE);
}

/// A dust record's weight rises with age, so a 33rd counterparty can
/// appear by time alone; callers that must not fail get zero instead.
#[test]
fn a_33rd_counterparty_can_appear_by_time_alone() {
    let mut history: Vec<SettlementRecord> = (1..=32)
        .map(|i| record(&format!("s{i}"), 1_000_000, 30))
        .collect();
    // 3 base units weigh 0 at day 0 (3 * 2500 / 10000) and 3 at day 30.
    history.push(record_at("s33", 3, 0));
    let now = params(BASELINE);
    assert!(credit_limit(&history, &deep_bonds(), &now).is_ok());
    let later = LimitParams {
        evaluated_at: EVALUATED_AT + 30 * DAY,
        ..params(BASELINE)
    };
    assert_eq!(
        credit_limit(&history, &deep_bonds(), &later),
        Err(LimitError::TooManyCounterparties {
            count: 33,
            maximum: 32
        })
    );
    assert_eq!(
        credit_limit_or_zero(&history, &deep_bonds(), &later),
        Uint128::zero()
    );
    assert!(credit_limit_or_zero(&history, &deep_bonds(), &now) > Uint128::zero());
}

#[test]
fn default_min_contribution_is_a_tenth_of_the_baseline() {
    assert_eq!(
        default_min_contribution(Uint128::new(5_000_000)),
        Uint128::new(500_000)
    );
    assert_eq!(default_min_contribution(Uint128::new(9)), Uint128::zero());
    assert_eq!(validate_params(&params(BASELINE)), Ok(DAY));
}

// ------------------------------------------------------------------ concentration cap as a minimum
//
// The fixed point is the first candidate `C_k` (k = 0..=min(3, n)) whose
// window is feasible (`first_feasible`), else the smallest candidate. It always
// equals the smallest candidate, which `concentration_capped` returns. With c sorted descending, T_k the tail below the top k
// and C_k = floor(4 (b + T_k) / (4 - k)), so (4 - k) C_k <= 4 (b + T_k):
// - for j > k, feasibility gives 4 c_i <= 4 c_k <= C_k for i >= k, so
//   4 (b + T_j) = 4 (b + T_k) - 4 (c_k + .. + c_(j-1)) >= (4 - k) C_k - (j - k) C_k
//   = (4 - j) C_k, hence C_j >= C_k;
// - for j < k, feasibility gives 4 c_i >= 4 c_(k-1) >= C_k for i < k, so
//   4 (b + T_j) >= (4 - k) C_k + (k - j) C_k = (4 - j) C_k, hence C_j >= C_k.
// The tests below check that equality exhaustively on a small domain and on
// random inputs up to 128 bits each.

fn smallest_candidate(c: &[Uint256], baseline: Uint256) -> Uint256 {
    let mut sorted = c.to_vec();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    let total = sorted.iter().fold(Uint256::zero(), |acc, x| acc + *x);
    let four = Uint256::from(4u32);
    let mut prefix = Uint256::zero();
    let mut best = Uint256::MAX;
    for k in 0..=3usize.min(sorted.len()) {
        if k > 0 {
            prefix += sorted[k - 1];
        }
        let candidate = four * (baseline + total - prefix) / Uint256::from(4 - k as u64);
        best = best.min(candidate);
    }
    best
}

/// The fixed point as the first candidate whose window is feasible (the top
/// `k` at or above the cap, the next at or below it), else the smallest: the
/// solver `concentration_capped` was before it became the plain minimum.
fn first_feasible(c: &[Uint256], baseline: Uint256) -> Uint256 {
    let mut c = c.to_vec();
    c.sort_unstable_by(|a, b| b.cmp(a));
    let total = c.iter().fold(Uint256::zero(), |acc, x| acc + *x);
    let n = c.len();
    let four = Uint256::from(4u32);
    let mut prefix = Uint256::zero();
    let mut best = Uint256::MAX;
    for k in 0..=3usize.min(n) {
        if k > 0 {
            prefix += c[k - 1];
        }
        let candidate = four * (baseline + total - prefix) / Uint256::from(4 - k as u64);
        best = best.min(candidate);
        let top_at_cap = k == 0 || c[k - 1] * four >= candidate;
        let rest_under_cap = k == n || c[k] * four <= candidate;
        if top_at_cap && rest_under_cap {
            return candidate;
        }
    }
    best
}

fn capped(c: &[Uint256], baseline: Uint256) -> Uint256 {
    let mut work = c.to_vec();
    concentration_capped(&mut work, baseline)
}

#[test]
fn the_concentration_cap_is_the_smallest_candidate_on_a_small_domain() {
    let values: Vec<Uint256> = (0u32..=7).map(Uint256::from).collect();
    for n in 0..=5usize {
        let mut digits = vec![0usize; n];
        loop {
            let c: Vec<Uint256> = digits.iter().map(|d| values[*d]).collect();
            for baseline in 0u32..=9 {
                let baseline = Uint256::from(baseline);
                assert_eq!(
                    capped(&c, baseline),
                    smallest_candidate(&c, baseline),
                    "{c:?} {baseline}"
                );
                assert_eq!(
                    first_feasible(&c, baseline),
                    smallest_candidate(&c, baseline),
                    "{c:?} {baseline}"
                );
            }
            // Next combination, odometer style.
            let mut i = 0;
            while i < n && digits[i] == values.len() - 1 {
                digits[i] = 0;
                i += 1;
            }
            if i == n {
                break;
            }
            digits[i] += 1;
        }
    }
}

mod concentration_properties {
    use super::*;
    use proptest::prelude::*;

    fn value() -> impl Strategy<Value = u128> {
        prop_oneof![0u128..=100, 0u128..=u128::from(u64::MAX), any::<u128>()]
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(20_000))]

        #[test]
        fn the_concentration_cap_is_the_smallest_candidate(
            c in prop::collection::vec(value(), 0..=32),
            baseline in value(),
        ) {
            let c: Vec<Uint256> = c.into_iter().map(Uint256::from).collect();
            let baseline = Uint256::from(baseline);
            prop_assert_eq!(capped(&c, baseline), smallest_candidate(&c, baseline));
            prop_assert_eq!(first_feasible(&c, baseline), smallest_candidate(&c, baseline));
        }
    }
}
