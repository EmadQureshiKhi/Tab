//! The bond cap over many Bonds: the Kani harness in src/proofs.rs proves it
//! for one Bond of any amount; these properties cover up to 32 Bonds of any
//! 128-bit amounts, whose sum can pass 128 bits.

use cosmwasm_std::{Uint128, Uint256};
use proptest::prelude::*;
use tab_limit::{bond_cap, BondEntry, LimitError};

fn config() -> ProptestConfig {
    let mut config = ProptestConfig::default();
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = 5_000;
    }
    config
}

fn amount() -> impl Strategy<Value = u128> {
    prop_oneof![0u128..=1_000, 0u128..=u128::from(u64::MAX), any::<u128>()]
}

fn bonds(denom: &'static str, prefix: &'static str) -> impl Strategy<Value = Vec<BondEntry>> {
    prop::collection::vec(amount(), 0..=32).prop_map(move |amounts| {
        amounts
            .into_iter()
            .enumerate()
            .map(|(i, amount)| BondEntry {
                service_id: format!("{prefix}{i}"),
                denom: denom.into(),
                amount: Uint128::new(amount),
            })
            .collect()
    })
}

fn sum(bonds: &[BondEntry]) -> Uint256 {
    bonds
        .iter()
        .fold(Uint256::zero(), |acc, b| acc + Uint256::from(b.amount))
}

proptest! {
    #![proptest_config(config())]

    #[test]
    fn the_cap_is_strictly_below_a_positive_sum(bonds in bonds("umec", "s")) {
        let cap = bond_cap(&bonds, "umec").unwrap();
        let total = sum(&bonds);
        prop_assert!(cap <= total);
        if !total.is_zero() {
            prop_assert!(cap < total);
        }
        // 95% rounded down, exactly: cap * 10000 <= total * 9500 < (cap + 1) * 10000.
        let scaled = total * Uint256::from(9_500u32);
        prop_assert!(cap * Uint256::from(10_000u32) <= scaled);
        prop_assert!(scaled < (cap + Uint256::one()) * Uint256::from(10_000u32));
    }

    #[test]
    fn a_larger_bond_never_lowers_the_cap(
        mut bonds in bonds("umec", "s"),
        pick in any::<prop::sample::Index>(),
        extra in any::<u128>(),
    ) {
        prop_assume!(!bonds.is_empty());
        let before = bond_cap(&bonds, "umec").unwrap();
        let i = pick.index(bonds.len());
        bonds[i].amount = Uint128::new(bonds[i].amount.u128().saturating_add(extra));
        prop_assert!(bond_cap(&bonds, "umec").unwrap() >= before);
    }

    #[test]
    fn bonds_in_another_denom_are_ignored(
        ours in bonds("umec", "s"),
        theirs in bonds("uusdt", "s"),
    ) {
        let mut mixed = ours.clone();
        mixed.extend(theirs);
        prop_assert_eq!(bond_cap(&mixed, "umec").unwrap(), bond_cap(&ours, "umec").unwrap());
    }

    #[test]
    fn a_repeated_service_in_the_denom_is_refused(
        mut bonds in bonds("umec", "s"),
        pick in any::<prop::sample::Index>(),
    ) {
        prop_assume!(!bonds.is_empty());
        let copy = bonds[pick.index(bonds.len())].clone();
        bonds.push(copy.clone());
        prop_assert_eq!(
            bond_cap(&bonds, "umec"),
            Err(LimitError::DuplicateBond { service_id: copy.service_id })
        );
    }
}
