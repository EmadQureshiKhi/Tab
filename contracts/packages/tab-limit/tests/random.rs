//! Seeded random cases for implementations of the credit limit in other
//! languages, held to this crate's answers.
//!
//! The cases are not stored: both sides draw them from the same SplitMix64
//! stream with the rules in [`case`], so only the seed, a fingerprint of each
//! case (to catch a generator that drifted) and the answers are tracked, in
//! `golden/random.json`. The parameter simulator (`apps/sim`) replays the file
//! with the TypeScript limit and must agree on every case.
//!
//! Regenerate after an intended change:
//!
//! ```text
//! TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test random
//! ```
//!
//! Any other seed, for a one-off agreement run, without touching the file:
//!
//! ```text
//! TAB_LIMIT_RANDOM_SEED=<u64> TAB_LIMIT_RANDOM_CASES=<n> TAB_LIMIT_RANDOM_OUT=<path> \
//!   cargo +1.81.0 test -p tab-limit --test random
//! ```

use std::path::PathBuf;

use cosmwasm_std::Uint128;
use tab_limit::{credit_limit, BondEntry, CreditTerms, LimitParams, SettlementRecord};

/// The tracked seed and case count.
const SEED: u64 = 0x7AB5_1A4D_5EED_0001;
const CASES: u64 = 600;
const EVALUATED_AT: u64 = 1_800_000_000;

/// SplitMix64, with wrapping u64 arithmetic.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// `next() % n`; `n` must be above zero.
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    /// True with probability `percent` / 100.
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    /// An amount of a random magnitude, from dust to 10^18.
    fn amount(&mut self) -> u64 {
        match self.below(4) {
            0 => self.below(10),
            1 => self.below(1_000_000),
            2 => self.below(10_000_000_000),
            _ => self.below(1_000_000_000_000_000_000),
        }
    }
}

struct Case {
    history: Vec<SettlementRecord>,
    bonds: Vec<BondEntry>,
    params: LimitParams,
}

fn denom(rng: &mut Rng) -> String {
    if rng.chance(95) { "umec" } else { "uusdt" }.to_string()
}

/// One case. The TypeScript generator in `apps/sim/src/agree.ts` draws in
/// exactly this order; change both together.
fn case(rng: &mut Rng) -> Case {
    let ramp_secs = match rng.below(20) {
        0..=13 => 2_592_000,
        14..=17 => 1_800,
        18 => 30 * (1 + rng.below(10_000)),
        _ => 31,
    };
    let baseline = match rng.below(4) {
        0 => rng.below(1_000),
        1 => 100_000 + rng.below(10_000_000),
        2 => 10_000_000 + rng.below(1_000_000_000),
        _ => rng.below(1_000_000_000_000_000),
    };
    let ceiling = baseline + rng.amount();
    let growth_factor_bps = if rng.chance(3) {
        10_001 + rng.below(1_000)
    } else {
        rng.below(10_001)
    };
    let min_counterparty_contribution = if rng.chance(50) {
        baseline / 10
    } else {
        rng.below(baseline + 1)
    };
    let services = 1 + rng.below(40);
    let records = match rng.below(100) {
        0..=1 => 513,
        2..=6 => 500 + rng.below(13),
        _ => rng.below(80),
    };
    let window = ramp_secs * 2;
    let mut history = Vec::new();
    for _ in 0..records {
        let service_id = format!("s{}", rng.below(services));
        let denom = denom(rng);
        let amount = rng.amount();
        let settled_at = if rng.chance(3) {
            EVALUATED_AT + rng.below(1_000)
        } else {
            EVALUATED_AT - rng.below(window)
        };
        let first_delivery_at = match rng.below(20) {
            0 => 0,
            1 => settled_at,
            _ => settled_at - 1 - rng.below(100_000),
        };
        let curated = rng.chance(90);
        let bonded = rng.chance(90);
        let on_time = rng.chance(90);
        history.push(SettlementRecord {
            // Each service has its own owner, drawn from nothing, so these
            // cases give the same answers whether credit counts services or
            // their owners, and the TypeScript generator needs no change.
            owner_did: Some(format!("owner of {service_id}")),
            service_id,
            denom,
            amount: Uint128::from(amount),
            settled_at,
            first_delivery_at,
            curated,
            bonded,
            on_time,
        });
    }
    let bond_count = rng.below(services + 1);
    let mut bonds: Vec<BondEntry> = Vec::new();
    for i in 0..bond_count {
        let service_id = match bonds.last() {
            Some(last) if rng.chance(2) => last.service_id.clone(),
            _ => format!("s{i}"),
        };
        let denom = denom(rng);
        let amount = rng.amount();
        bonds.push(BondEntry {
            service_id,
            denom,
            amount: Uint128::from(amount),
        });
    }
    Case {
        history,
        bonds,
        params: LimitParams {
            denom: "umec".to_string(),
            person_did: "person".to_string(),
            terms: CreditTerms {
                baseline: Uint128::from(baseline),
                ceiling: Uint128::from(ceiling),
            },
            growth_factor_bps: growth_factor_bps as u32,
            ramp_secs,
            evaluated_at: EVALUATED_AT,
            min_counterparty_contribution: Uint128::from(min_counterparty_contribution),
        },
    }
}

/// A cheap fingerprint of a case: record and Bond counts and the sums of
/// every amount and time, so a generator that drifted fails loudly.
fn fingerprint(c: &Case) -> String {
    let amounts: u128 = c.history.iter().map(|r| r.amount.u128()).sum::<u128>()
        + c.bonds.iter().map(|b| b.amount.u128()).sum::<u128>();
    let times: u128 = c
        .history
        .iter()
        .map(|r| u128::from(r.settled_at) + u128::from(r.first_delivery_at))
        .sum();
    format!(
        "{}/{}/{}/{}/{}/{}",
        c.history.len(),
        c.bonds.len(),
        amounts,
        times,
        c.params.terms.baseline,
        c.params.ramp_secs
    )
}

fn answer(c: &Case) -> String {
    match credit_limit(&c.history, &c.bonds, &c.params) {
        Ok(limit) => limit.to_string(),
        Err(e) => format!("error:{}", e.code()),
    }
}

fn render(seed: u64, count: u64) -> String {
    let mut rng = Rng(seed);
    let mut lines = Vec::new();
    for _ in 0..count {
        let c = case(&mut rng);
        lines.push(format!("    [\"{}\", \"{}\"]", fingerprint(&c), answer(&c)));
    }
    format!(
        "{{\n  \"schema\": \"tab-limit random cases v1\",\n  \"generated_by\": \"TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test random\",\n  \"generator\": \"SplitMix64; draw order in contracts/packages/tab-limit/tests/random.rs and apps/sim/src/agree.ts\",\n  \"seed\": \"{seed}\",\n  \"count\": {count},\n  \"cases\": [\n{}\n  ]\n}}\n",
        lines.join(",\n")
    )
}

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name).ok().map(|v| {
        v.parse()
            .unwrap_or_else(|_| panic!("{name} must be a u64, got {v}"))
    })
}

#[test]
fn random_cases_match_the_tracked_file() {
    // A one-off run for another seed writes its answers where asked and
    // leaves the tracked file alone.
    if let Some(out) = std::env::var_os("TAB_LIMIT_RANDOM_OUT") {
        let seed = env_u64("TAB_LIMIT_RANDOM_SEED").unwrap_or(SEED);
        let count = env_u64("TAB_LIMIT_RANDOM_CASES").unwrap_or(CASES);
        std::fs::write(out, render(seed, count)).unwrap();
        return;
    }
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("random.json");
    let fresh = render(SEED, CASES);
    serde_json::from_str::<serde_json::Value>(&fresh).expect("rendered cases are valid JSON");
    if std::env::var_os("TAB_LIMIT_WRITE_GOLDEN").is_some() {
        std::fs::write(&path, &fresh).unwrap();
        return;
    }
    let tracked = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        tracked == fresh,
        "{} is missing or out of date; regenerate with TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test random",
        path.display()
    );
}

#[test]
fn random_cases_reach_every_outcome() {
    let mut rng = Rng(SEED);
    let cases: Vec<Case> = (0..CASES).map(|_| case(&mut rng)).collect();
    let answers: Vec<String> = cases.iter().map(answer).collect();
    for code in [
        "history_too_long",
        "too_many_counterparties",
        "invalid_ramp",
        "invalid_growth_factor",
        "duplicate_bond",
    ] {
        let hits = answers
            .iter()
            .filter(|a| *a == &format!("error:{code}"))
            .count();
        assert!(hits >= 1, "no case ends in {code}");
    }
    // Enough cases must take the growth path, above the baseline and below
    // the ceiling, so the concentration cap is exercised and not only the floor.
    let growing = cases
        .iter()
        .zip(&answers)
        .filter(|(c, a)| {
            a.parse::<u128>().is_ok_and(|limit| {
                limit > c.params.terms.baseline.u128() && limit < c.params.terms.ceiling.u128()
            })
        })
        .count();
    assert!(growing >= 40, "only {growing} cases grow below the ceiling");
}
