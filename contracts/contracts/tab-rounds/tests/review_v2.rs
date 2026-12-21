//! Independent review of tab-rounds 0.4.0 (contributions, pro rata returns,
//! version 2 trees) and its migration from 0.3.0.
//!
//! Each test states a property the review checked. They are probes of the
//! rules in `contracts/INTERFACES.md` (tab-rounds), written from the code
//! rather than from the existing tests.

mod common;

use common::*;
use cosmwasm_std::{coins, Addr, Uint128};
use cw_multi_test::Executor;
use tab_merkle::v2;
use tab_testing::UMEC;
use tab_types::common::MigrateMsg;
use tab_types::rounds::{ReturnRule, RoundStatus, MAX_FUNDERS};

/// A small deterministic generator, as `properties.rs` uses.
struct Lcg(u64);

impl Lcg {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

/// A fresh account holding `amount` base units, with no ME ID.
fn funder(r: &mut Rounds, name: &str, amount: u128) -> Addr {
    let address = r.chain.account(name);
    r.chain.fund(&address, amount, UMEC);
    address
}

/// Sets the stored version to 0.3.0 and migrates the contract to this code.
fn migrate_from_0_3_0(r: &mut Rounds) {
    let addr = r.addr.clone();
    {
        let mut storage = r.chain.app.contract_storage_mut(&addr);
        cw2::set_contract_version(storage.as_mut(), "tab-rounds", "0.3.0").unwrap();
    }
    let (admin, code_id) = (r.admin.clone(), r.code_id);
    let res = r
        .chain
        .app
        .migrate_contract(admin, addr, &MigrateMsg {}, code_id)
        .unwrap();
    check_events(&res);
}

/// Pro rata returns, over many mixes of funders, amounts and paid parts:
/// every funder other than the creator gets exactly
/// `floor(contribution * (pool - paid) / pool)` at its own address, never
/// more than it added, and `refund_to` gets the rest, which is at least the
/// creator's own floor share and at most that plus one unit per other funder.
#[test]
fn pro_rata_shares_are_exact_floors_for_many_mixes() {
    for seed in 1..=12u64 {
        let mut rng = Lcg(seed);
        let mut r = setup();
        let creator_pool = 1 + rng.below(50 * ONE as u64) as u128;
        let id = r.create(creator_pool);
        let count = if seed == 12 {
            MAX_FUNDERS as usize - 1
        } else {
            1 + rng.below(10) as usize
        };
        let mut funders: Vec<(Addr, u128)> = Vec::new();
        for i in 0..count {
            let amount = 1 + rng.below(20 * ONE as u64) as u128;
            let who = funder(&mut r, &format!("probe-funder-{seed}-{i}"), amount);
            r.fund(id, &who, &coins(amount, UMEC)).unwrap();
            funders.push((who, amount));
        }
        let pool = r.round(id).pool.u128();
        // A split of a random part of the pool, paid in part.
        let n = 1 + rng.below(4) as usize;
        let each = (pool / (n as u128 + 1)).max(1);
        let payees = r.payees(n, each);
        let hash = r.draft(id, &payees);
        r.approve_quorum(id, &hash);
        let paid_lines: Vec<u32> = (0..n as u32).filter(|_| rng.below(2) == 0).collect();
        if !paid_lines.is_empty() {
            r.pay_lines(id, &paid_lines).unwrap();
        }
        let pay_by = r.round(id).pay_by;
        r.at(pay_by);
        let before: Vec<u128> = funders.iter().map(|(a, _)| r.balance(a)).collect();
        let treasury_before = r.balance(&r.refund_to);
        r.close(id).unwrap();
        let round = r.round(id);
        let returned = round.pool.u128() - round.paid.u128();
        let mut others = 0u128;
        for ((who, amount), was) in funders.iter().zip(before) {
            let share = amount * returned / pool;
            assert_eq!(r.balance(who) - was, share, "seed {seed}: {who}");
            assert!(
                share <= *amount,
                "seed {seed}: a funder got more than it added"
            );
            others += share;
        }
        let creator_part = r.balance(&r.refund_to) - treasury_before;
        assert_eq!(creator_part, returned - others, "seed {seed}");
        let fair = creator_pool * returned / pool;
        assert!(
            creator_part >= fair,
            "seed {seed}: the creator lost its share"
        );
        assert!(
            creator_part <= fair + count as u128 + 1,
            "seed {seed}: the creator took more than the rounding"
        );
        r.assert_books();
    }
}

/// A version 2 seal proves that no claims can pass the total, not that the
/// leaves add up to it. A creator can hide value in the padding (or under a
/// line count shorter than the tree): the seal accepts it, every real leaf
/// verifies, the hidden part can never be claimed, and it comes back at
/// close. Nothing is overpaid or stranded; approvers still have to rebuild
/// the tree from its published lines to know the total is all paid out.
#[test]
fn a_version_2_seal_accepts_value_no_leaf_can_claim_and_it_returns_at_close() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(10 * ONE);
    r.propose(id).unwrap();
    let split_version = r.round(id).split_version;
    let leaves = r.leaves(&payees);
    let mut level0: Vec<v2::Value> = leaves
        .iter()
        .enumerate()
        .map(|(i, leaf)| leaf_value_of(id, split_version, i as u32, leaf))
        .collect();
    // Where the honest drafter puts the padding value (sum 0), a value of 2 MEC.
    let hidden = 2 * ONE;
    level0.push(v2::Value {
        hash: [0x5a; 32],
        sum: hidden,
    });
    let values = v2::levels(&level0).unwrap();
    let top = v2::top(&values).unwrap();
    let total = top.sum;
    assert_eq!(total, 3 * ONE + hidden);
    let tree = Tree {
        round_id: id,
        split_version,
        leaves,
        version: 2,
        levels: vec![],
        values,
        root: v2::root_of(&top.hash, Uint128::new(total)),
        top: Some(top.hash),
        total,
    };
    // Sealed with the three real lines and the inflated total: accepted.
    let res = r.seal_built(&tree).unwrap();
    let hash = cosmwasm_std::HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash"))
        .unwrap();
    r.trees.insert(id, tree);
    r.approve_quorum(id, &hash);
    // Every real leaf verifies and is paid.
    r.claim(id, &[0, 1, 2]).unwrap();
    for (payee, amount) in &payees {
        assert_eq!(r.balance(payee), *amount);
    }
    let round = r.round(id);
    assert_eq!(round.paid.u128(), 3 * ONE);
    assert_eq!(
        round.total.u128(),
        total,
        "the sealed total overstates what can be paid"
    );
    // Every line is processed, so the round closes at once, returning the rest.
    let treasury = r.balance(&r.refund_to);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to) - treasury, 10 * ONE - 3 * ONE);
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

/// A round created by 0.3.0 keeps the `refund_to` rule after the upgrade,
/// even when its creator redrafts it with a version 2 tree and a third party
/// funds it after the upgrade: the funder gets nothing back, as before.
#[test]
fn a_round_from_0_3_0_redrafted_with_a_version_2_tree_keeps_refund_to() {
    let mut r = setup();
    let id = r.create_merkle(4 * ONE);
    r.store_as_v030(&[id]);
    migrate_from_0_3_0(&mut r);
    assert_eq!(r.round(id).return_rule, ReturnRule::RefundTo);
    assert_eq!(r.round(id).funders, 0);

    let late = funder(&mut r, "late-funder", 3 * ONE);
    r.fund(id, &late, &coins(3 * ONE, UMEC)).unwrap();
    assert_eq!(r.round_response(id).contributions, None);

    let payees = r.payees(3, ONE);
    let leaves = r.leaves(&payees);
    let hash = r.draft_tree_version(id, leaves, 2);
    assert_eq!(r.round(id).tree_version, Some(2));
    r.approve_quorum(id, &hash);
    r.claim(id, &[0, 2]).unwrap();
    let pay_by = r.round(id).pay_by;
    r.at(pay_by);
    let treasury = r.balance(&r.refund_to);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to) - treasury, 7 * ONE - 2 * ONE);
    assert_eq!(
        r.balance(&late),
        0,
        "a refund_to round returns nothing to a funder"
    );
    r.assert_books();
}

/// Funding closes at quorum and at `approve_by`, so no contribution arrives
/// after paying opens: a funder cannot fund an approved round, and the pro
/// rata proportion is the same for everyone.
#[test]
fn no_one_funds_after_quorum_or_after_approve_by() {
    let mut r = setup();
    let id = r.create(3 * ONE);
    let payees = r.payees(2, ONE);
    let hash = r.draft(id, &payees);
    let a = funder(&mut r, "funder-before", ONE);
    r.fund(id, &a, &coins(ONE, UMEC)).unwrap();
    r.approve_quorum(id, &hash);
    let b = funder(&mut r, "funder-after", ONE);
    assert!(r.fund(id, &b, &coins(ONE, UMEC)).is_err());

    let other = r.create(ONE);
    let approve_by = r.round(other).approve_by;
    r.at(approve_by);
    assert!(r.fund(other, &b, &coins(ONE, UMEC)).is_err());
    r.assert_books();
}
