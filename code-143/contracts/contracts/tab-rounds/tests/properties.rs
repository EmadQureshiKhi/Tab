//! A seeded random mix of `pay`, `pay_lines` and ME ID changes: after every
//! call the books balance, no payee ever receives more than its line, the
//! line events match the call's result, and close settles exactly.

mod common;

use common::*;
use cosmwasm_std::Addr;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR};
use tab_types::rounds::LineState;

/// A small deterministic generator (64-bit LCG), so failures reproduce by seed.
struct Lcg(u64);

impl Lcg {
    fn new(seed: u64) -> Self {
        Self(
            seed.wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407),
        )
    }

    /// A number in `0..n`.
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

#[test]
fn a_random_mix_of_payouts_keeps_the_books() {
    for seed in 1..=40u64 {
        let mut rng = Lcg::new(seed);
        let mut r = setup();
        let n = 12usize;
        let id = r.create(200 * ONE);
        let payees: Vec<(Addr, u128)> = (0..n)
            .map(|i| (r.payee(1), (i as u128 + 1) * ONE))
            .collect();
        let hash = r.draft(id, &payees);
        r.approve_quorum(id, &hash);
        let dids: Vec<String> = r.lines(id).into_iter().map(|l| l.did).collect();

        for _ in 0..30 {
            // Change one payee's ME ID: inactive, active, unreadable or gone.
            let i = rng.below(n as u64) as usize;
            let who = payees[i].0.clone();
            let record = DidRecord::active(&dids[i], 1, HOME_REGION);
            match rng.below(4) {
                0 => r.chain.dids.found(&who, record.inactive()),
                1 => r.chain.dids.found(&who, record),
                2 => r.chain.dids.fail(&who, INVALID_ADDRESS_ERROR),
                _ => r.chain.dids.not_found(&who),
            }
            let res = if rng.below(2) == 0 {
                r.pay(id, Some(1 + rng.below(5) as u32))
            } else {
                let k = 1 + rng.below(4) as usize;
                let mut indices: Vec<u32> = (0..k).map(|_| rng.below(n as u64) as u32).collect();
                indices.sort_unstable();
                indices.dedup();
                r.pay_lines(id, &indices)
            };
            // A call may fail (an unreadable ME ID, nothing to pay); it must then change nothing.
            if let Ok(res) = &res {
                let result = pay_result(res);
                assert_eq!(
                    tab_events(res, "tab_line_paid").len() as u32,
                    result.paid_count,
                    "seed {seed}"
                );
                assert_eq!(
                    tab_events(res, "tab_line_skipped").len() as u32,
                    result.skipped_count,
                    "seed {seed}"
                );
            }
            r.assert_books();
            for (payee, amount) in &payees {
                assert!(r.balance(payee) <= *amount, "seed {seed}: overpaid");
            }
        }

        let pay_by = r.round(id).pay_by;
        r.at(pay_by);
        r.close(id).unwrap();
        r.assert_books();
        for (line, (payee, amount)) in r.lines(id).iter().zip(&payees) {
            let expected = if line.state == LineState::Paid {
                *amount
            } else {
                0
            };
            assert_eq!(
                r.balance(payee),
                expected,
                "seed {seed} line {}",
                line.index
            );
        }
        let round = r.round(id);
        assert_eq!(
            r.balance(&r.refund_to),
            round.skipped.u128() + round.refunded.u128(),
            "seed {seed}"
        );
    }
}
