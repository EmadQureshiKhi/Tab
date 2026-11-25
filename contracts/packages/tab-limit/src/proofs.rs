//! Kani proof harnesses for the credit-limit arithmetic.
//!
//! Compiled only by the Kani model checker (`cfg(kani)`), never by cargo build,
//! test or the wasm build. Run from contracts/:
//!
//! ```text
//! cargo kani -p tab-limit
//! ```
//!
//! Each harness states, for every input of the types involved (or every input
//! inside the stated bounds), that the function does not panic or overflow and
//! that its result obeys the bound or ordering the crate documentation claims.
//! SECURITY.md lists which harnesses are proved and the exact limits.

use super::*;

/// The age weight is always inside the documented ramp, 0.25x to 1.00x, for
/// every settlement time, evaluation time and step length; nothing panics.
#[kani::proof]
fn age_weight_is_within_the_ramp() {
    let settled_at: u64 = kani::any();
    let evaluated_at: u64 = kani::any();
    let step_secs: u64 = kani::any();
    let weight = age_weight_bps(settled_at, evaluated_at, step_secs);
    assert!(weight >= MIN_WEIGHT_BPS);
    assert!(weight <= MAX_WEIGHT_BPS);
}

/// The age weight never falls as the evaluation time moves forward, for every
/// settlement time and pair of evaluation times, at one step length.
fn monotonic_in_evaluation_time(step_secs: u64) {
    let settled_at: u64 = kani::any();
    let earlier: u64 = kani::any();
    let later: u64 = kani::any();
    kani::assume(earlier <= later);
    assert!(
        age_weight_bps(settled_at, earlier, step_secs)
            <= age_weight_bps(settled_at, later, step_secs)
    );
}

/// An older settlement never weighs less than a newer one at the same
/// evaluation time, for every pair of settlement times, at one step length.
fn monotonic_in_age(step_secs: u64) {
    let older: u64 = kani::any();
    let newer: u64 = kani::any();
    let evaluated_at: u64 = kani::any();
    kani::assume(older <= newer);
    assert!(
        age_weight_bps(newer, evaluated_at, step_secs)
            <= age_weight_bps(older, evaluated_at, step_secs)
    );
}

// The step is `ramp_secs / 30`. A symbolic step makes both divisions symbolic,
// which the solver did not finish within 30 minutes, so monotonicity is
// proved at the production step (a 30-day ramp, 86,400 s) and the testnet step
// (a 30-minute ramp, 60 s); tests/age_weight.rs checks it for any step.

#[kani::proof]
fn age_weight_is_monotonic_in_evaluation_time_production_step() {
    monotonic_in_evaluation_time(DEFAULT_RAMP_SECS / RAMP_STEPS);
}

#[kani::proof]
fn age_weight_is_monotonic_in_evaluation_time_testnet_step() {
    monotonic_in_evaluation_time(1_800 / RAMP_STEPS);
}

#[kani::proof]
fn age_weight_is_monotonic_in_age_production_step() {
    monotonic_in_age(DEFAULT_RAMP_SECS / RAMP_STEPS);
}

#[kani::proof]
fn age_weight_is_monotonic_in_age_testnet_step() {
    monotonic_in_age(1_800 / RAMP_STEPS);
}

/// Any settlement 30 or more whole steps old weighs exactly 1.00x, and any
/// settlement evaluated at or before its own time weighs exactly 0.25x.
#[kani::proof]
fn age_weight_end_points() {
    let settled_at: u64 = kani::any();
    let evaluated_at: u64 = kani::any();
    let step_secs: u64 = kani::any();
    kani::assume(step_secs > 0);
    let weight = age_weight_bps(settled_at, evaluated_at, step_secs);
    if evaluated_at <= settled_at {
        assert!(weight == MIN_WEIGHT_BPS);
    } else if (evaluated_at - settled_at) / step_secs >= RAMP_STEPS {
        assert!(weight == MAX_WEIGHT_BPS);
    }
}

/// The ramp step is accepted exactly for positive multiples of 30 and then
/// divides the ramp evenly; nothing panics.
#[kani::proof]
fn ramp_step_accepts_exactly_positive_multiples_of_thirty() {
    let ramp_secs: u64 = kani::any();
    match ramp_step_secs(ramp_secs) {
        Ok(step) => {
            assert!(ramp_secs > 0 && ramp_secs % RAMP_STEPS == 0);
            assert!(step > 0);
            assert!(step * RAMP_STEPS == ramp_secs);
        }
        Err(_) => assert!(ramp_secs == 0 || ramp_secs % RAMP_STEPS != 0),
    }
}

/// The default minimum contribution is 10% of the baseline, rounded down, for
/// every 128-bit baseline.
#[kani::proof]
fn default_min_contribution_is_a_tenth_rounded_down() {
    let baseline: u128 = kani::any();
    let min = default_min_contribution(Uint128::new(baseline)).u128();
    assert!(min <= baseline);
    assert!(min * 10 <= baseline);
    assert!(baseline - min * 10 < 10);
}

/// Tiers 0 and 1 get no credit; tier 2 and above get the tier-two terms.
#[kani::proof]
fn tier_terms() {
    let tier: u8 = kani::any();
    let terms = CreditTerms {
        baseline: Uint128::new(kani::any()),
        ceiling: Uint128::new(kani::any()),
    };
    let got = terms_for_tier(tier, &terms);
    if tier < 2 {
        assert!(got.baseline.is_zero() && got.ceiling.is_zero());
    } else {
        assert!(got == terms);
    }
}

fn bond_entry(service_id: &str, amount: u128) -> BondEntry {
    BondEntry {
        service_id: service_id.into(),
        denom: "umec".into(),
        amount: Uint128::new(amount),
    }
}

/// For one Bond of any 128-bit amount, the bond cap is the 95% share rounded
/// down: at most the Bond, strictly below it when it is positive, and no
/// arithmetic panics.
#[kani::proof]
#[kani::unwind(8)]
fn bond_cap_one_bond_is_strictly_below_the_bond() {
    let amount: u128 = kani::any();
    let bonds = [bond_entry("a", amount)];
    let cap = bond_cap(&bonds, "umec").unwrap();
    let bond = Uint256::from(amount);
    assert!(cap <= bond);
    if amount > 0 {
        assert!(cap < bond);
    }
}

// Not harnessed here: the bond cap over two or more Bonds, the concentration
// cap and the whole `credit_limit`. Harnesses for a two-Bond cap, the
// concentration cap over up to four counterparties and the limit over three
// counterparties each reached a 20-minute CBMC timeout without a result; each
// divides a 256-bit value built from several symbolic 128-bit inputs.
// tests/bond_cap.rs, tests/properties.rs and tests/golden.rs cover them;
// SECURITY.md records the runs.
