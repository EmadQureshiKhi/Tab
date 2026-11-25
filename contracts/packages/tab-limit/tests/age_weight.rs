//! The age weight for any step length: the Kani harnesses in src/proofs.rs
//! prove bounds for every input and monotonicity at the production and testnet
//! steps; these properties cover every other step.

use proptest::prelude::*;
use tab_limit::{age_weight_bps, MAX_WEIGHT_BPS, MIN_WEIGHT_BPS, RAMP_STEPS};

fn config() -> ProptestConfig {
    let mut config = ProptestConfig::default();
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = 20_000;
    }
    config
}

/// Steps from one second to far past any real ramp, weighted toward small ones.
fn step() -> impl Strategy<Value = u64> {
    prop_oneof![1u64..=120, 1u64..=86_400 * 90, any::<u64>()]
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn later_evaluation_never_weighs_less(
        settled_at in any::<u64>(),
        a in any::<u64>(),
        b in any::<u64>(),
        step in step(),
    ) {
        let (earlier, later) = if a <= b { (a, b) } else { (b, a) };
        prop_assert!(age_weight_bps(settled_at, earlier, step) <= age_weight_bps(settled_at, later, step));
    }

    #[test]
    fn evaluation_near_the_settlement_never_weighs_less_later(
        settled_at in 0u64..(u64::MAX / 2),
        d1 in 0u64..(86_400 * 120),
        d2 in 0u64..(86_400 * 120),
        step in step(),
    ) {
        let (near, far) = if d1 <= d2 { (d1, d2) } else { (d2, d1) };
        let w_near = age_weight_bps(settled_at, settled_at + near, step);
        let w_far = age_weight_bps(settled_at, settled_at + far, step);
        prop_assert!(w_near <= w_far);
        prop_assert!((MIN_WEIGHT_BPS..=MAX_WEIGHT_BPS).contains(&w_near));
    }

    #[test]
    fn an_older_settlement_never_weighs_less(
        a in any::<u64>(),
        b in any::<u64>(),
        evaluated_at in any::<u64>(),
        step in step(),
    ) {
        let (older, newer) = if a <= b { (a, b) } else { (b, a) };
        prop_assert!(age_weight_bps(newer, evaluated_at, step) <= age_weight_bps(older, evaluated_at, step));
    }

    #[test]
    fn a_full_ramp_weighs_exactly_one(
        settled_at in 0u64..(u64::MAX / 4),
        step in 1u64..(86_400 * 90),
        extra in 0u64..(86_400 * 90),
    ) {
        let evaluated_at = settled_at + step * RAMP_STEPS + extra;
        prop_assert_eq!(age_weight_bps(settled_at, evaluated_at, step), MAX_WEIGHT_BPS);
        prop_assert_eq!(age_weight_bps(settled_at, settled_at, step), MIN_WEIGHT_BPS);
    }
}
