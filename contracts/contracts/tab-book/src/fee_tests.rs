//! The fee split over many amounts and every fee rate from 0 to 10000
//! (instantiation and terms changes accept at most 500).
//!
//! `fee_of` divides a 256-bit product, which the Kani model checker did not
//! finish within its time box (see SECURITY.md), so these tests check its
//! properties by enumeration instead: conservation and exact floor rounding
//! at every rate from 0 to 10000 on ten key amounts, at eight rates on 36
//! edge amounts and at ten rates on 20,000 pseudo-random amounts across the
//! whole 128-bit range, monotonicity in the amount, both end rates, and no
//! fee when the treasury cannot be paid. Floor division is checked through
//! multiplication only (`fee * 10000 <= amount * bps < (fee + 1) * 10000`),
//! so the check does not reuse the division under test.

use cosmwasm_std::testing::MockApi;
use cosmwasm_std::{Addr, Uint128, Uint256};

use crate::settlement::fee_of;
use crate::state::Config;

/// The fee with a payable treasury (not the book, not a listed contract).
fn fee_at(c: &Config, amount: Uint128) -> Uint128 {
    fee_of(
        &MockApi::default(),
        c,
        &Addr::unchecked("book"),
        &[],
        amount,
    )
}

fn config(protocol_fee_bps: u16) -> Config {
    Config {
        registry: Addr::unchecked("registry"),
        bond: Addr::unchecked("bond"),
        treasury: Addr::unchecked("treasury"),
        vault: None,
        protocol_fee_bps,
        cover_share_bps: 0,
        claim_max_age_secs: 0,
        response_window_secs: 0,
        escalation_window_secs: 0,
        ruling_window_secs: 0,
        dispute_cap_bps: 0,
        max_open_disputes: 0,
        lost_dispute_cooldown_secs: 0,
        credit: vec![],
        growth_factor_bps: 0,
        ramp_secs: 0,
        min_settlement_window_secs: 0,
        min_dispute_window_secs: 0,
    }
}

fn check(c: &Config, amount: u128) {
    let bps = c.protocol_fee_bps;
    let fee = fee_at(c, Uint128::new(amount));
    // Conservation: the service's share cannot underflow and the two add up.
    assert!(
        fee.u128() <= amount,
        "fee {fee} above amount {amount} at {bps}"
    );
    let to_service = Uint128::new(amount) - fee;
    assert_eq!(fee + to_service, Uint128::new(amount));
    // Rounded down, exactly.
    let product = Uint256::from(amount) * Uint256::from(bps);
    let ten_thousand = Uint256::from(10_000u32);
    let fee_wide = Uint256::from(fee);
    assert!(fee_wide * ten_thousand <= product, "{amount} at {bps}");
    assert!(
        product < (fee_wide + Uint256::one()) * ten_thousand,
        "{amount} at {bps}"
    );
}

/// xorshift64*, for amounts spread over every bit length.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn amount(&mut self) -> u128 {
        let wide = (u128::from(self.next()) << 64) | u128::from(self.next());
        wide >> (self.next() % 128)
    }
}

fn edge_amounts() -> Vec<u128> {
    let mut amounts = vec![0, 1, 2, 9_999, 10_000, 10_001, 19_999, 20_000];
    for shift in [32u32, 63, 64, 100, 114, 120, 126, 127] {
        let p = 1u128 << shift;
        amounts.extend([p - 1, p, p + 1]);
    }
    amounts.extend([u128::MAX / 10_000, u128::MAX / 2, u128::MAX - 1, u128::MAX]);
    amounts
}

#[test]
fn every_rate_splits_edge_amounts_exactly() {
    let key = [
        0,
        1,
        9_999,
        10_000,
        10_001,
        u128::from(u64::MAX),
        1 << 100,
        u128::MAX / 10_000,
        u128::MAX - 1,
        u128::MAX,
    ];
    for bps in 0..=10_000u16 {
        let c = config(bps);
        for amount in key {
            check(&c, amount);
        }
    }
    for bps in [0u16, 1, 49, 50, 51, 5_000, 9_999, 10_000] {
        for amount in edge_amounts() {
            check(&config(bps), amount);
        }
    }
}

#[test]
fn edge_rates_split_random_amounts_exactly() {
    let mut rng = Rng(0x0007_ab0f_fee5);
    let rates = [0u16, 1, 49, 50, 51, 100, 2_500, 5_000, 9_999, 10_000];
    for _ in 0..20_000 {
        let amount = rng.amount();
        for &bps in &rates {
            check(&config(bps), amount);
        }
    }
}

#[test]
fn the_fee_never_falls_as_the_amount_grows() {
    let mut rng = Rng(0x005e_ed0f_9a1e);
    for _ in 0..20_000 {
        let bps = (rng.next() % 10_001) as u16;
        let c = config(bps);
        let (a, b) = (rng.amount(), rng.amount());
        let (small, large) = if a <= b { (a, b) } else { (b, a) };
        assert!(fee_at(&c, Uint128::new(small)) <= fee_at(&c, Uint128::new(large)));
        // Neighbouring amounts as well, where a rounding slip would show.
        if large < u128::MAX {
            assert!(fee_at(&c, Uint128::new(large)) <= fee_at(&c, Uint128::new(large + 1)));
        }
    }
}

#[test]
fn zero_rate_charges_nothing_and_a_full_rate_everything() {
    let mut rng = Rng(0x000e_d6e5);
    let mut amounts = edge_amounts();
    amounts.extend((0..2_000).map(|_| rng.amount()));
    for amount in amounts {
        assert!(fee_at(&config(0), Uint128::new(amount)).is_zero());
        assert_eq!(fee_at(&config(10_000), Uint128::new(amount)).u128(), amount);
    }
}

#[test]
fn an_unpayable_treasury_takes_no_fee() {
    let api = MockApi::default();
    let mut c = config(10_000);
    let book = Addr::unchecked("book");
    let listed = [Addr::unchecked("listed")];
    for treasury in ["book", "registry", "bond", "listed"] {
        c.treasury = Addr::unchecked(treasury);
        for amount in edge_amounts() {
            assert!(fee_of(&api, &c, &book, &listed, Uint128::new(amount)).is_zero());
        }
    }
}
