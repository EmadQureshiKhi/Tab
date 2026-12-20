//! Golden vectors for implementations of the credit limit in other languages.
//!
//! `golden/vectors.json` is tracked. This test rebuilds it from the case list
//! below and fails if the file differs, so the Rust code and the vectors cannot
//! drift apart. Its records name each service's owner and its parameters the
//! person, because credit counts owners (tab-book 0.6.0 on).
//!
//! `golden/vectors-by-service.json` is the file as tab-book before 0.6.0
//! computed it, counting services. It is frozen: nothing regenerates it, and
//! implementations that still read an older book check that rule against it.
//! The test below holds this crate to it with every service given its own
//! owner, the one case where the two rules agree.
//!
//! To regenerate `vectors.json` after an intended change:
//!
//! ```text
//! TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test golden
//! ```
//!
//! Every integer in the file is a decimal string, because amounts in base
//! units exceed what a JSON number holds exactly in most languages.

use std::path::PathBuf;

use cosmwasm_std::Uint128;
use serde_json::{json, Value};
use tab_limit::{
    age_weight_bps, bond_cap, credit_limit, default_min_contribution, ramp_step_secs, BondEntry,
    CreditTerms, LimitParams, SettlementRecord, BOND_CAP_BPS, BPS, CONCENTRATION_BPS,
    DEFAULT_RAMP_SECS, MAX_COUNTERPARTIES, MAX_HISTORY, MAX_WEIGHT_BPS, MIN_COUNTERPARTIES,
    MIN_WEIGHT_BPS, RAMP_STEPS,
};

const DAY: u64 = 86_400;
const T: u64 = 1_800_000_000;
const DENOM: &str = "umec";
const OTHER: &str = "uusdt";
const BASELINE: u128 = 5_000_000;
const HIGH: u128 = 1_000_000_000_000_000;
/// The person whose limit every case computes.
const PERSON: &str = "2612000000001";

/// Every service has its own owner unless a case says otherwise.
fn owner_of(service: &str) -> String {
    format!("owner of {service}")
}

/// One change to a record, named for the filter it should trip.
type Change = fn(&mut SettlementRecord);

struct Case {
    name: String,
    params: LimitParams,
    history: Vec<SettlementRecord>,
    bonds: Vec<BondEntry>,
}

fn params(baseline: u128, ceiling: u128) -> LimitParams {
    LimitParams {
        denom: DENOM.into(),
        person_did: PERSON.into(),
        terms: CreditTerms {
            baseline: Uint128::new(baseline),
            ceiling: Uint128::new(ceiling),
        },
        growth_factor_bps: 5_000,
        ramp_secs: DEFAULT_RAMP_SECS,
        evaluated_at: T,
        min_counterparty_contribution: default_min_contribution(Uint128::new(baseline)),
    }
}

fn rec_at(service: &str, amount: u128, seconds_ago: u64) -> SettlementRecord {
    let settled_at = T - seconds_ago;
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

fn rec(service: &str, amount: u128, days: u64) -> SettlementRecord {
    rec_at(service, amount, days * DAY)
}

/// `rec`, for a service owned by `owner` (`None`: unknown).
fn owned(service: &str, owner: Option<&str>, amount: u128, days: u64) -> SettlementRecord {
    SettlementRecord {
        owner_did: owner.map(String::from),
        ..rec(service, amount, days)
    }
}

fn bond(service: &str, amount: u128) -> BondEntry {
    BondEntry {
        service_id: service.into(),
        denom: DENOM.into(),
        amount: Uint128::new(amount),
    }
}

fn worked() -> Vec<SettlementRecord> {
    vec![
        rec("s1", 60_000_000, 30),
        rec("s1", 40_000_000, 15),
        rec("s2", 50_000_000, 30),
        rec("s3", 20_000_000, 0),
    ]
}

fn worked_bonds() -> Vec<BondEntry> {
    vec![
        bond("s1", 400_000_000),
        bond("s2", 300_000_000),
        bond("s3", 300_000_000),
    ]
}

/// Bonds deep enough that the cap never binds in the named cases.
fn deep_bonds() -> Vec<BondEntry> {
    deep_bonds_for(4)
}

/// Deep Bonds for services `s1` to `s{n}`.
fn deep_bonds_for(n: usize) -> Vec<BondEntry> {
    (1..=n)
        .map(|i| bond(&format!("s{i}"), 1_000_000_000_000_000))
        .collect()
}

fn balanced(a: [u128; 4]) -> Vec<SettlementRecord> {
    vec![
        rec("s1", a[0], 30),
        rec("s2", a[1], 30),
        rec("s3", a[2], 30),
        rec("s4", a[3], 30),
    ]
}

/// SplitMix64, so generated cases are the same on every machine.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
    fn amount(&mut self) -> u128 {
        match self.below(10) {
            0 => u128::from(self.below(8)),
            1 => (u128::from(self.next()) << 64) | u128::from(self.next()),
            2..=4 => u128::from(self.below(1_000_000)),
            _ => u128::from(self.below(100_000_000_000)),
        }
    }
}

fn generated(rng: &mut Rng, index: usize) -> Case {
    let ramp_secs = [DEFAULT_RAMP_SECS, 1_800, 30, 600][rng.below(4) as usize];
    let step = ramp_secs / RAMP_STEPS;
    let services = 1 + rng.below(8);
    // Each service's owner: mostly its own, sometimes one shared with other
    // services, the person, or unknown.
    let owners: Vec<Option<String>> = (0..services)
        .map(|i| match rng.below(10) {
            0 => Some(PERSON.to_string()),
            1 => None,
            2..=3 => Some(format!("shared {}", rng.below(2))),
            _ => Some(format!("owner of s{i}")),
        })
        .collect();
    let history = (0..rng.below(32))
        .map(|_| {
            let age = rng.below(40 * step + 1);
            let settled_at = if rng.chance(5) { T + age } else { T - age };
            let first_delivery_at = match rng.below(20) {
                0 => 0,
                1 => settled_at,
                2 => settled_at + 1,
                _ => settled_at - 1 - rng.below(DAY),
            };
            let service = rng.below(services);
            SettlementRecord {
                service_id: format!("s{service}"),
                owner_did: owners[service as usize].clone(),
                denom: if rng.chance(10) {
                    OTHER.into()
                } else {
                    DENOM.into()
                },
                amount: Uint128::new(rng.amount()),
                settled_at,
                first_delivery_at,
                curated: rng.chance(92),
                bonded: rng.chance(92),
                on_time: rng.chance(90),
            }
        })
        .collect();
    // One Bond per service at most (a repeat is refused; see the named case).
    let bonds = (0..rng.below(10).min(services))
        .map(|i| BondEntry {
            service_id: format!("s{i}"),
            denom: if rng.chance(10) {
                OTHER.into()
            } else {
                DENOM.into()
            },
            amount: Uint128::new(rng.amount()),
        })
        .collect();
    let baseline = if rng.chance(15) {
        0
    } else {
        u128::from(rng.below(50_000_000))
    };
    let ceiling = match rng.below(4) {
        0 => u128::from(rng.below(100_000_000)),
        1 => u128::MAX,
        _ => HIGH,
    };
    Case {
        name: format!("generated {index:02}"),
        params: LimitParams {
            denom: DENOM.into(),
            person_did: PERSON.into(),
            terms: CreditTerms {
                baseline: Uint128::new(baseline),
                ceiling: Uint128::new(ceiling),
            },
            growth_factor_bps: [5_000, 2_500, 10_000, rng.below(10_001) as u32]
                [rng.below(4) as usize],
            ramp_secs,
            evaluated_at: T,
            min_counterparty_contribution: Uint128::new(match rng.below(3) {
                0 => 0,
                1 => baseline / 10,
                _ => u128::from(rng.below(5_000_000)),
            }),
        },
        history,
        bonds,
    }
}

fn cases() -> Vec<Case> {
    let p = params(BASELINE, HIGH);
    let case = |name: &str,
                history: Vec<SettlementRecord>,
                bonds: Vec<BondEntry>,
                params: &LimitParams| Case {
        name: name.into(),
        params: params.clone(),
        history,
        bonds,
    };
    let mut out = vec![
        case(
            "worked example, concentration bound",
            worked(),
            worked_bonds(),
            &p,
        ),
        case(
            "worked example, bond bound",
            worked(),
            vec![
                bond("s1", 4_000_000),
                bond("s2", 3_000_000),
                bond("s3", 3_000_000),
            ],
            &p,
        ),
        case(
            "two counterparties, baseline",
            worked()[..3].to_vec(),
            worked_bonds(),
            &p,
        ),
        case("candidate k=0", balanced([2_000_000; 4]), deep_bonds(), &p),
        case(
            "candidate k=1",
            balanced([40_000_000, 2_000_000, 2_000_000, 2_000_000]),
            deep_bonds(),
            &p,
        ),
        case(
            "candidate k=2",
            balanced([40_000_000, 40_000_000, 2_000_000, 2_000_000]),
            deep_bonds(),
            &p,
        ),
        case(
            "candidate k=3",
            balanced([20_000_000, 20_000_000, 20_000_000, 200_000]),
            deep_bonds(),
            &p,
        ),
        case(
            "three counterparties all capped",
            vec![
                rec("s1", 900_000_000, 30),
                rec("s2", 900_000_000, 30),
                rec("s3", 900_000_000, 30),
            ],
            deep_bonds(),
            &p,
        ),
        case("empty history", vec![], worked_bonds(), &p),
        case("empty history, no bonds", vec![], vec![], &p),
        case("no bonds, growth path", worked(), vec![], &p),
        case(
            "bonds in another denom only",
            worked(),
            vec![BondEntry {
                denom: OTHER.into(),
                ..bond("s1", 900_000_000)
            }],
            &p,
        ),
        case(
            "bond cap floors once over the sum",
            vec![],
            vec![bond("a", 1), bond("b", 1), bond("c", 1)],
            &p,
        ),
    ];

    for days in [0, 1, 15, 29, 30, 31] {
        out.push(case(
            &format!("age ramp {days} days"),
            ["s1", "s2", "s3"]
                .iter()
                .map(|s| rec(s, 8_000_000, days))
                .collect(),
            deep_bonds(),
            &p,
        ));
    }
    let short = LimitParams {
        ramp_secs: 1_800,
        ..p.clone()
    };
    for steps in [0, 1, 15, 29, 30] {
        out.push(case(
            &format!("30 minute ramp, {steps} steps"),
            ["s1", "s2", "s3"]
                .iter()
                .map(|s| rec_at(s, 8_000_000, steps * 60 + 59))
                .collect(),
            deep_bonds(),
            &short,
        ));
    }

    let filters: [(&str, Change); 9] = [
        ("filter: another denom", |r| r.denom = OTHER.into()),
        ("filter: uncurated", |r| r.curated = false),
        ("filter: unbonded", |r| r.bonded = false),
        ("filter: late settlement", |r| r.on_time = false),
        ("filter: zero amount", |r| r.amount = Uint128::zero()),
        ("filter: weight floors to zero", |r| {
            r.amount = Uint128::new(3)
        }),
        ("filter: delivery at settlement", |r| {
            r.first_delivery_at = r.settled_at
        }),
        ("filter: delivery after settlement", |r| {
            r.first_delivery_at = r.settled_at + 1
        }),
        ("filter: no delivery", |r| r.first_delivery_at = 0),
    ];
    for (name, change) in filters {
        let mut history = worked();
        change(&mut history[3]);
        out.push(case(name, history, worked_bonds(), &p));
    }

    out.push(case(
        "tier 0 or 1, no credit",
        worked(),
        worked_bonds(),
        &params(0, 0),
    ));
    out.push(case(
        "ceiling binds, growth path",
        worked(),
        worked_bonds(),
        &params(BASELINE, 12_000_000),
    ));
    out.push(case(
        "ceiling binds, baseline path",
        vec![],
        worked_bonds(),
        &params(BASELINE, 1_000_000),
    ));
    out.push(case(
        "zero baseline, growth path",
        worked(),
        worked_bonds(),
        &params(0, HIGH),
    ));

    let mut chain = vec![
        rec("s1", 8_000_000, 30),
        rec("s2", 8_000_000, 30),
        rec("s3", 8_000_000, 30),
        rec("s4", 8_000_000, 30),
        rec("s1", 100_000_000, 30),
        rec("s4", 8_000_000, 30),
        rec("s1", 0, 30),
        rec("s1", 8_000_000, 30),
        rec("s3", 50_000_000, 30),
        rec("s2", 8_000_000, 0),
    ];
    chain[3].denom = OTHER.into();
    chain[7].first_delivery_at = chain[7].settled_at;
    chain[8].on_time = false;
    for n in 0..=chain.len() {
        out.push(case(
            &format!("append chain prefix {n}"),
            chain[..n].to_vec(),
            deep_bonds(),
            &p,
        ));
    }

    let span = |offsets: [u64; 4]| -> Vec<SettlementRecord> {
        ["s1", "s2", "s3"]
            .iter()
            .flat_map(|s| offsets.iter().map(move |o| rec_at(s, 2_000_000, *o)))
            .collect()
    };
    out.push(case(
        "spread over 30 days",
        span([30 * DAY, 20 * DAY, 10 * DAY, 0]),
        deep_bonds(),
        &p,
    ));
    out.push(case(
        "burst inside one day",
        span([0, 3_600, 43_200, 82_800]),
        deep_bonds(),
        &p,
    ));

    let uniform = |n: usize| -> Vec<SettlementRecord> {
        (0..n)
            .map(|i| {
                rec(
                    ["s1", "s2", "s3"][i % 3],
                    1_000_000 + i as u128,
                    (i % 40) as u64,
                )
            })
            .collect()
    };
    out.push(case("512 records", uniform(512), deep_bonds(), &p));
    out.push(case("513 records refused", uniform(513), deep_bonds(), &p));
    let distinct = |n: usize| -> Vec<SettlementRecord> {
        (1..=n)
            .map(|i| rec(&format!("s{i}"), 1_000_000 * i as u128, 30))
            .collect()
    };
    out.push(case(
        "32 counterparties",
        distinct(32),
        deep_bonds_for(32),
        &p,
    ));
    out.push(case(
        "33 counterparties refused",
        distinct(33),
        deep_bonds_for(33),
        &p,
    ));
    out.push(case(
        "invalid ramp",
        worked(),
        worked_bonds(),
        &LimitParams {
            ramp_secs: 1_801,
            ..p.clone()
        },
    ));
    out.push(case(
        "128-bit extremes",
        (0..8)
            .map(|i| rec(["s1", "s2", "s3", "s4"][i % 4], u128::MAX, 30))
            .collect(),
        (1..=4).map(|i| bond(&format!("s{i}"), u128::MAX)).collect(),
        &LimitParams {
            terms: CreditTerms {
                baseline: Uint128::MAX,
                ceiling: Uint128::MAX,
            },
            growth_factor_bps: 10_000,
            ..p.clone()
        },
    ));
    let mut doubled = worked_bonds();
    doubled.push(bond("s1", 400_000_000));
    out.push(case("duplicate bond refused", worked(), doubled, &p));
    out.push(case(
        "growth factor above 10000 refused",
        worked(),
        worked_bonds(),
        &LimitParams {
            growth_factor_bps: 10_001,
            ..p.clone()
        },
    ));
    let ring = vec![
        rec("s1", 900_000_000, 30),
        rec("s2", 900_000_000, 30),
        rec("s3", 4, 30),
    ];
    out.push(case(
        "two-party ring with a dust third: baseline only",
        ring.clone(),
        deep_bonds(),
        &p,
    ));
    out.push(case(
        "dust third counts when the minimum contribution is zero",
        ring,
        deep_bonds(),
        &LimitParams {
            min_counterparty_contribution: Uint128::zero(),
            ..p.clone()
        },
    ));
    let mut aging: Vec<SettlementRecord> = (1..=32)
        .map(|i| rec(&format!("s{i}"), 1_000_000, 30))
        .collect();
    aging.push(rec_at("s33", 3, 0));
    out.push(case(
        "32 counterparties and a dust 33rd at day 0",
        aging.clone(),
        deep_bonds_for(33),
        &p,
    ));
    out.push(case(
        "the dust 33rd contributes 30 days later: refused",
        aging,
        deep_bonds_for(33),
        &LimitParams {
            evaluated_at: T + 30 * DAY,
            ..p.clone()
        },
    ));

    // Each counterparty adds at most its own free Bond.
    let mut dust = vec![bond("s1", 1), bond("s2", 1), bond("s3", 1), bond("s4", 1)];
    dust.push(bond("honest", 1_000_000_000_000_000));
    out.push(case(
        "dust Bonds add at most their own, beside a deep honest Bond",
        balanced([100_000_000; 4]),
        dust,
        &p,
    ));
    out.push(case(
        "a counterparty without a Bond adds nothing",
        balanced([40_000_000; 4]),
        deep_bonds_for(3),
        &p,
    ));
    let mut short_bond = deep_bonds_for(3);
    short_bond.push(bond("s4", 3_000_000));
    out.push(case(
        "a Bond below the contribution caps it exactly",
        balanced([40_000_000; 4]),
        short_bond,
        &p,
    ));
    let mut bond_in_other_denom = deep_bonds_for(3);
    bond_in_other_denom.push(BondEntry {
        denom: OTHER.into(),
        ..bond("s4", 1_000_000_000_000_000)
    });
    out.push(case(
        "a Bond in another denom does not count as the counterparty's own",
        balanced([40_000_000; 4]),
        bond_in_other_denom,
        &p,
    ));

    // Counterparties are owners, never the person, never unknown.
    let one_owner: Vec<SettlementRecord> = (1..=4)
        .map(|i| owned(&format!("s{i}"), Some("ring owner"), 100_000_000, 30))
        .collect();
    out.push(case(
        "four services of one owner: baseline only",
        one_owner,
        deep_bonds(),
        &p,
    ));
    let three = vec![
        owned("s1", Some("owner a"), 100_000_000, 30),
        owned("s2", Some("owner a"), 100_000_000, 30),
        owned("s3", Some("owner b"), 100_000_000, 30),
        owned("s4", Some("owner c"), 100_000_000, 30),
    ];
    out.push(case(
        "four services of three owners grow",
        three.clone(),
        deep_bonds(),
        &p,
    ));
    let mut tight = deep_bonds();
    tight[0].amount = Uint128::new(1_000_000);
    tight[1].amount = Uint128::new(2_000_000);
    out.push(case(
        "an owner's Bonds together cap its growth",
        three.clone(),
        tight,
        &p,
    ));
    let mut own = three.clone();
    own[2].owner_did = Some(PERSON.into());
    out.push(case(
        "a service the person owns never counts",
        own,
        deep_bonds(),
        &p,
    ));
    let mut unknown = three.clone();
    unknown[3].owner_did = None;
    out.push(case(
        "a service whose owner is unknown never counts",
        unknown,
        deep_bonds(),
        &p,
    ));
    let mut empty = three.clone();
    empty[3].owner_did = Some(String::new());
    out.push(case("an empty owner never counts", empty, deep_bonds(), &p));
    let mut moved = three;
    moved.push(owned("s3", Some("owner a"), 100_000_000, 30));
    out.push(case(
        "a service counts under the owner its first record names",
        moved,
        deep_bonds(),
        &p,
    ));
    let mut own_many: Vec<SettlementRecord> = (1..=33)
        .map(|i| owned(&format!("own{i}"), Some(PERSON), 1_000_000, 30))
        .collect();
    own_many.extend(balanced([40_000_000; 4]));
    out.push(case(
        "33 of the person's own services take no service slot",
        own_many,
        deep_bonds(),
        &p,
    ));
    out.push(case(
        "33 services of one owner refused",
        (1..=33)
            .map(|i| owned(&format!("s{i}"), Some("one owner"), 1_000_000, 30))
            .collect(),
        deep_bonds_for(33),
        &p,
    ));

    let mut rng = Rng(0x7ab0_11e7_0000_0001);
    for i in 0..40 {
        out.push(generated(&mut rng, i));
    }
    out
}

fn record_json(r: &SettlementRecord) -> Value {
    json!({
        "service_id": r.service_id,
        "owner_did": r.owner_did,
        "denom": r.denom,
        "amount": r.amount.to_string(),
        "settled_at": r.settled_at.to_string(),
        "first_delivery_at": r.first_delivery_at.to_string(),
        "curated": r.curated,
        "bonded": r.bonded,
        "on_time": r.on_time,
    })
}

fn bond_json(b: &BondEntry) -> Value {
    json!({"service_id": b.service_id, "denom": b.denom, "amount": b.amount.to_string()})
}

fn params_json(p: &LimitParams) -> Value {
    json!({
        "denom": p.denom,
        "person_did": p.person_did,
        "baseline": p.terms.baseline.to_string(),
        "ceiling": p.terms.ceiling.to_string(),
        "growth_factor_bps": p.growth_factor_bps.to_string(),
        "ramp_secs": p.ramp_secs.to_string(),
        "evaluated_at": p.evaluated_at.to_string(),
        "min_counterparty_contribution": p.min_counterparty_contribution.to_string(),
    })
}

fn line(v: &Value) -> String {
    serde_json::to_string(v).unwrap()
}

/// Writes the file with one record or Bond per line, so diffs stay readable.
fn render() -> String {
    let constants = json!({
        "bps": BPS.to_string(),
        "bond_cap_bps": BOND_CAP_BPS.to_string(),
        "concentration_bps": CONCENTRATION_BPS.to_string(),
        "min_weight_bps": MIN_WEIGHT_BPS.to_string(),
        "max_weight_bps": MAX_WEIGHT_BPS.to_string(),
        "ramp_steps": RAMP_STEPS.to_string(),
        "min_counterparties": MIN_COUNTERPARTIES.to_string(),
        "max_counterparties": MAX_COUNTERPARTIES.to_string(),
        "max_history": MAX_HISTORY.to_string(),
    });

    let mut weights = Vec::new();
    for ramp in [DEFAULT_RAMP_SECS, 1_800, 30] {
        let step = ramp_step_secs(ramp).unwrap();
        for offset in [
            0,
            1,
            step - 1,
            step,
            2 * step,
            15 * step,
            29 * step,
            30 * step - 1,
            30 * step,
            31 * step,
            365 * step,
        ] {
            for settled_at in [T - offset, T + offset] {
                weights.push(json!({
                    "settled_at": settled_at.to_string(),
                    "evaluated_at": T.to_string(),
                    "ramp_secs": ramp.to_string(),
                    "weight_bps": age_weight_bps(settled_at, T, step).to_string(),
                }));
            }
        }
    }

    let mut out = String::new();
    out.push_str("{\n");
    out.push_str("  \"schema\": \"tab-limit golden vectors v2\",\n");
    out.push_str("  \"generated_by\": \"TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test golden\",\n");
    out.push_str("  \"integers\": \"every integer is a decimal string\",\n");
    out.push_str(&format!("  \"constants\": {},\n", line(&constants)));
    out.push_str("  \"age_weights\": [\n");
    let weight_lines: Vec<String> = weights.iter().map(|w| format!("    {}", line(w))).collect();
    out.push_str(&weight_lines.join(",\n"));
    out.push_str("\n  ],\n");
    out.push_str("  \"vectors\": [\n");
    let all = cases();
    for (i, c) in all.iter().enumerate() {
        let expected = match credit_limit(&c.history, &c.bonds, &c.params) {
            Ok(limit) => json!({
                "limit": limit.to_string(),
                "bond_cap": bond_cap(&c.bonds, &c.params.denom).expect("checked by credit_limit").to_string(),
            }),
            Err(e) => json!({"error": e.code()}),
        };
        out.push_str("    {\n");
        out.push_str(&format!("      \"name\": {},\n", line(&json!(c.name))));
        out.push_str(&format!(
            "      \"params\": {},\n",
            line(&params_json(&c.params))
        ));
        let bonds: Vec<String> = c
            .bonds
            .iter()
            .map(|b| format!("        {}", line(&bond_json(b))))
            .collect();
        if bonds.is_empty() {
            out.push_str("      \"bonds\": [],\n");
        } else {
            out.push_str(&format!(
                "      \"bonds\": [\n{}\n      ],\n",
                bonds.join(",\n")
            ));
        }
        let history: Vec<String> = c
            .history
            .iter()
            .map(|r| format!("        {}", line(&record_json(r))))
            .collect();
        if history.is_empty() {
            out.push_str("      \"history\": [],\n");
        } else {
            out.push_str(&format!(
                "      \"history\": [\n{}\n      ],\n",
                history.join(",\n")
            ));
        }
        out.push_str(&format!("      \"expected\": {}\n", line(&expected)));
        out.push_str(if i + 1 == all.len() {
            "    }\n"
        } else {
            "    },\n"
        });
    }
    out.push_str("  ]\n}\n");
    out
}

#[test]
fn golden_vectors_match_the_tracked_file() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("vectors.json");
    let fresh = render();
    // The file must parse as JSON, whoever reads it.
    serde_json::from_str::<Value>(&fresh).expect("rendered vectors are valid JSON");

    if std::env::var_os("TAB_LIMIT_WRITE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, &fresh).unwrap();
        return;
    }
    let tracked = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        tracked == fresh,
        "{} is missing or out of date; regenerate with TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test golden",
        path.display()
    );
}

#[test]
fn vectors_cover_every_outcome() {
    let all = cases();
    let outcomes: Vec<Result<Uint128, &'static str>> = all
        .iter()
        .map(|c| credit_limit(&c.history, &c.bonds, &c.params).map_err(|e| e.code()))
        .collect();
    for code in [
        "history_too_long",
        "too_many_counterparties",
        "invalid_ramp",
        "invalid_growth_factor",
        "duplicate_bond",
    ] {
        assert!(outcomes.contains(&Err(code)), "{code}");
    }
    // The generated cases must reach the growth path, not only the baseline.
    let generated_growth = all
        .iter()
        .zip(&outcomes)
        .filter(|(c, o)| {
            c.name.starts_with("generated") && matches!(o, Ok(l) if *l > c.params.terms.baseline)
        })
        .count();
    assert!(
        generated_growth >= 10,
        "only {generated_growth} generated cases grow"
    );
}

/// The frozen by-service file, read back through this crate with every
/// service given its own owner: the owner rule then counts exactly what the
/// service rule counted, so every answer must match.
#[test]
fn one_owner_per_service_gives_the_frozen_by_service_answers() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("vectors-by-service.json");
    let frozen: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(frozen["schema"], "tab-limit golden vectors v1");
    let text = |v: &Value| v.as_str().unwrap().to_string();
    let int = |v: &Value| v.as_str().unwrap().parse::<u128>().unwrap();
    let vectors = frozen["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 100);
    for v in vectors {
        let p = &v["params"];
        let params = LimitParams {
            denom: text(&p["denom"]),
            person_did: PERSON.into(),
            terms: CreditTerms {
                baseline: Uint128::new(int(&p["baseline"])),
                ceiling: Uint128::new(int(&p["ceiling"])),
            },
            growth_factor_bps: int(&p["growth_factor_bps"]) as u32,
            ramp_secs: int(&p["ramp_secs"]) as u64,
            evaluated_at: int(&p["evaluated_at"]) as u64,
            min_counterparty_contribution: Uint128::new(int(&p["min_counterparty_contribution"])),
        };
        let history: Vec<SettlementRecord> = v["history"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| SettlementRecord {
                service_id: text(&r["service_id"]),
                owner_did: Some(owner_of(&text(&r["service_id"]))),
                denom: text(&r["denom"]),
                amount: Uint128::new(int(&r["amount"])),
                settled_at: int(&r["settled_at"]) as u64,
                first_delivery_at: int(&r["first_delivery_at"]) as u64,
                curated: r["curated"].as_bool().unwrap(),
                bonded: r["bonded"].as_bool().unwrap(),
                on_time: r["on_time"].as_bool().unwrap(),
            })
            .collect();
        let bonds: Vec<BondEntry> = v["bonds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| BondEntry {
                service_id: text(&b["service_id"]),
                denom: text(&b["denom"]),
                amount: Uint128::new(int(&b["amount"])),
            })
            .collect();
        let got = match credit_limit(&history, &bonds, &params) {
            Ok(limit) => json!({
                "limit": limit.to_string(),
                "bond_cap": bond_cap(&bonds, &params.denom).unwrap().to_string(),
            }),
            Err(e) => json!({"error": e.code()}),
        };
        assert_eq!(got, v["expected"], "{}", v["name"]);
    }
}
