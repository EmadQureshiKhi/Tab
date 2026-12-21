//! Version 2 Merkle trees (tab-rounds 0.4.0): every node commits to the sum
//! below it and the root to the total, so `seal_tree` checks the root against
//! the stated total and every claim checks the sums along its proof. A tree
//! whose leaves add up to more than its total pays nothing, a forged sum never
//! verifies, and the two versions' proofs never cross.

mod common;

use common::*;
use cosmwasm_std::{Addr, HexBinary, Uint128};
use tab_merkle::{self as merkle, v2, Hash, LeafLine};
use tab_rounds::ContractError;
use tab_types::rounds::{ClaimInput, ConfigResponse, QueryMsg, RoundStatus};

fn all(n: u32) -> Vec<u32> {
    (0..n).collect()
}

fn claim_err(r: &mut Rounds, id: u64, claims: Vec<ClaimInput>) -> ContractError {
    contract_err(r.claim_inputs(id, claims).unwrap_err())
}

/// A Merkle round over `payees`, proposed but not sealed, and its version 2 tree.
fn drafted_v2(r: &mut Rounds, pool: u128, payees: &[(Addr, u128)]) -> (u64, Tree) {
    let id = r.create_merkle(pool);
    r.propose(id).unwrap();
    let leaves = r.leaves(payees);
    let tree = Tree::new_v2(id, r.round(id).split_version, leaves);
    (id, tree)
}

#[test]
fn the_config_names_the_tree_versions_and_the_funder_cap() {
    let r = setup();
    let config: ConfigResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(&r.addr, &QueryMsg::Config {})
        .unwrap();
    assert_eq!(config.tree_versions, vec![1, 2]);
    assert_eq!(config.max_funders, Some(50));
}

#[test]
fn a_version_2_round_seals_claims_and_closes() {
    let mut r = setup();
    let payees: Vec<(Addr, u128)> = (1..=7).map(|i| (r.payee(1), i * ONE)).collect();
    let (id, tree) = drafted_v2(&mut r, 30 * ONE, &payees);
    let res = r.seal_built(&tree).unwrap();
    let kinds: Vec<&str> = res
        .events
        .iter()
        .filter(|e| e.ty.starts_with("wasm-tab_"))
        .map(|e| e.ty.as_str())
        .collect();
    assert_eq!(kinds, ["wasm-tab_tree_sealed", "wasm-tab_tree_version"]);
    assert_eq!(only_attr(&res, "tab_tree_version", "tree_version"), "2");
    assert_eq!(
        only_attr(&res, "tab_tree_version", "top_hash"),
        tree.top_hex().unwrap().to_hex()
    );
    let hash = HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash")).unwrap();
    assert_eq!(hash, tree.split_hash());
    // The version 2 split hash, never the version 1 one over the same root.
    assert_ne!(
        hash,
        HexBinary::from(merkle::tree_split_hash(
            id,
            1,
            &tree.root,
            7,
            Uint128::new(28 * ONE)
        ))
    );
    let sealed = r.round(id);
    assert_eq!(sealed.tree_version, Some(2));
    assert_eq!(sealed.root, Some(tree.root_hex()));
    r.trees.insert(id, tree);
    r.approve_quorum(id, &hash);

    let before: Vec<u128> = payees.iter().map(|(a, _)| r.balance(a)).collect();
    let res = r.claim(id, &all(7)).unwrap();
    assert_eq!(claim_result(&res).paid_amount.u128(), 28 * ONE);
    for (i, (address, amount)) in payees.iter().enumerate() {
        assert_eq!(r.balance(address), before[i] + amount);
    }
    r.assert_books();
    r.close(id).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

#[test]
fn a_one_line_version_2_tree_has_its_leaf_as_top() {
    let mut r = setup();
    let payee = r.payee(1);
    let id = r.approved_tree_version(5 * ONE, &[(payee.clone(), 5 * ONE)], 2);
    let tree = r.tree(id).clone();
    assert_eq!(
        tree.top,
        Some(leaf_value_of(id, 1, 0, &tree.leaves[0]).hash)
    );
    let claim = tree.claim(0);
    assert!(claim.proof.is_empty());
    let before = r.balance(&payee);
    r.claim_inputs(id, vec![claim]).unwrap();
    assert_eq!(r.balance(&payee), before + 5 * ONE);
    r.assert_books();
}

#[test]
fn seal_refuses_a_root_that_does_not_commit_to_the_stated_total() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let (id, tree) = drafted_v2(&mut r, 10 * ONE, &payees);
    let top = tree.top_hex();
    for total in [3 * ONE - 1, 3 * ONE + 1, 10 * ONE] {
        let err = r
            .seal_tree_as(id, tree.root_hex(), 3, total, Some(2), top.clone())
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::RootNotOverTotal {
                total: Uint128::new(total)
            },
            "{total}"
        );
    }
    // Another top hash under the right total.
    let err = r
        .seal_tree_as(
            id,
            tree.root_hex(),
            3,
            3 * ONE,
            Some(2),
            Some(HexBinary::from([7u8; 32])),
        )
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::RootNotOverTotal { .. }
    ));
    assert_eq!(r.round(id).status, RoundStatus::Drafting);
    r.seal_built(&tree).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Sealed);
}

#[test]
fn seal_checks_the_version_and_its_top_hash() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let (id, tree) = drafted_v2(&mut r, 10 * ONE, &payees);
    let root = tree.root_hex();
    let err = r
        .seal_tree_as(id, root.clone(), 2, 2 * ONE, Some(2), None)
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::MissingTopHash);
    for version in [None, Some(1)] {
        let err = r
            .seal_tree_as(id, root.clone(), 2, 2 * ONE, version, tree.top_hex())
            .unwrap_err();
        assert_eq!(contract_err(err), ContractError::UnexpectedTopHash);
    }
    for version in [0, 3, u32::MAX] {
        let err = r
            .seal_tree_as(id, root.clone(), 2, 2 * ONE, Some(version), tree.top_hex())
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::InvalidTreeVersion { version }
        );
    }
    let err = r
        .seal_tree_as(
            id,
            root.clone(),
            2,
            2 * ONE,
            Some(2),
            Some(HexBinary::from([1u8; 31])),
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidHash {
            field: "top_hash".into()
        }
    );
    // A version 1 seal states its version too, and reports it.
    let v1 = Tree::new(id, 1, r.leaves(&payees));
    let res = r
        .seal_tree_as(id, v1.root_hex(), 2, v1.total, Some(1), None)
        .unwrap();
    assert_eq!(only_attr(&res, "tab_tree_version", "tree_version"), "1");
    assert_eq!(only_attr(&res, "tab_tree_version", "top_hash"), "none");
    assert_eq!(r.round(id).tree_version, Some(1));
}

#[test]
fn a_new_split_version_clears_the_tree_version() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let id = r.create_merkle(5 * ONE);
    let leaves = r.leaves(&payees);
    r.draft_tree_version(id, leaves.clone(), 2);
    assert_eq!(r.round(id).tree_version, Some(2));
    r.propose(id).unwrap();
    let round = r.round(id);
    assert_eq!((round.tree_version, round.root.clone()), (None, None));
    // Sealed again as version 1 at split version 3, it pays as version 1.
    let hash = r.draft_tree(id, leaves);
    assert_eq!(r.round(id).tree_version, Some(1));
    r.approve_quorum(id, &hash);
    r.claim(id, &[0, 1]).unwrap();
    r.assert_books();
}

/// The approvers' hash binds the version: the version 1 hash of a version 2
/// root is refused.
#[test]
fn approvals_bind_the_tree_version() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let (id, tree) = drafted_v2(&mut r, 5 * ONE, &payees);
    r.seal_built(&tree).unwrap();
    let v1_hash = HexBinary::from(merkle::tree_split_hash(
        id,
        1,
        &tree.root,
        2,
        Uint128::new(2 * ONE),
    ));
    let approver = r.approvers[0].clone();
    let err = r.approve(id, &approver, &v1_hash).unwrap_err();
    assert_eq!(contract_err(err), ContractError::SplitHashMismatch);
    r.approve(id, &approver, &tree.split_hash()).unwrap();
}

#[test]
fn version_1_and_version_2_proofs_never_cross() {
    let mut r = setup();
    let payees = r.payees(4, ONE);
    let two = r.approved_tree_version(10 * ONE, &payees, 2);
    let one = r.approved_tree_version(10 * ONE, &payees, 1);
    // 32-byte proof elements in a version 2 round.
    let mut claim = r.tree(two).claim(1);
    claim.proof = r.tree(two).values[..2]
        .iter()
        .zip([0usize, 1])
        .map(|(level, i)| HexBinary::from(level[i].hash))
        .collect();
    assert_eq!(
        claim_err(&mut r, two, vec![claim]),
        ContractError::InvalidProof { index: 1 }
    );
    // 48-byte proof elements in a version 1 round.
    let mut claim = r.tree(one).claim(1);
    claim.proof = r.tree(two).claim(1).proof;
    assert_eq!(
        claim_err(&mut r, one, vec![claim]),
        ContractError::InvalidProof { index: 1 }
    );
    // The version 1 proof of the same lines, re-encoded with honest sums, in
    // the version 2 round: version 1 hashes never reach a version 2 root.
    let v1 = Tree::new(two, 1, r.tree(two).leaves.clone());
    let mut claim = r.tree(two).claim(0);
    claim.proof = merkle::proof(&v1.levels, 0)
        .unwrap()
        .into_iter()
        .zip([ONE, 2 * ONE])
        .map(|(hash, sum)| HexBinary::from(v2::Value { hash, sum }.to_bytes().as_slice()))
        .collect();
    assert_eq!(
        claim_err(&mut r, two, vec![claim]),
        ContractError::InvalidProof { index: 0 }
    );
    // Both rounds still pay honest claims.
    r.claim(two, &all(4)).unwrap();
    r.claim(one, &all(4)).unwrap();
    r.assert_books();
}

#[test]
fn a_forged_sum_or_amount_never_verifies() {
    let mut r = setup();
    let payees = r.payees(4, 5 * ONE);
    let id = r.approved_tree_version(20 * ONE, &payees, 2);
    let tree = r.tree(id).clone();
    // Shift value from the sibling to the claimant: the sibling's sum down, the amount up.
    let mut claim = tree.claim(0);
    let mut sibling = v2::Value::from_bytes(claim.proof[0].as_slice()).unwrap();
    sibling.sum = 0;
    claim.proof[0] = HexBinary::from(sibling.to_bytes().as_slice());
    claim.amount = Uint128::new(10 * ONE);
    assert_eq!(
        claim_err(&mut r, id, vec![claim]),
        ContractError::InvalidProof { index: 0 }
    );
    // Any sum changed by one, anywhere on the path.
    for level in 0..2 {
        let mut claim = tree.claim(3);
        let mut value = v2::Value::from_bytes(claim.proof[level].as_slice()).unwrap();
        value.sum += 1;
        claim.proof[level] = HexBinary::from(value.to_bytes().as_slice());
        assert_eq!(
            claim_err(&mut r, id, vec![claim]),
            ContractError::InvalidProof { index: 3 }
        );
    }
    // A sum that overflows on the way up.
    let mut claim = tree.claim(2);
    let mut value = v2::Value::from_bytes(claim.proof[0].as_slice()).unwrap();
    value.sum = u128::MAX;
    claim.proof[0] = HexBinary::from(value.to_bytes().as_slice());
    assert_eq!(
        claim_err(&mut r, id, vec![claim]),
        ContractError::InvalidProof { index: 2 }
    );
    // A proof element of the wrong length.
    let mut claim = tree.claim(2);
    claim.proof[1] = HexBinary::from([0u8; 47]);
    assert_eq!(
        claim_err(&mut r, id, vec![claim]),
        ContractError::InvalidProof { index: 2 }
    );
    r.claim(id, &all(4)).unwrap();
    r.assert_books();
}

/// A tree whose leaves add up to more than the pool, sealed with a root over
/// a total the pool can hold: every claim fails, so nothing is paid and the
/// whole pool returns. (A version 1 tree pays the first claims until the
/// sealed total runs out; a version 2 tree cannot be over-allocated at all.)
#[test]
fn an_over_allocated_version_2_tree_pays_nothing() {
    let mut r = setup();
    let payees = r.payees(5, ONE);
    let (id, tree) = drafted_v2(&mut r, 4 * ONE, &payees);
    let top = tree.top.unwrap();
    let total = Uint128::new(4 * ONE);
    let root = HexBinary::from(v2::root_of(&top, total));
    let res = r
        .seal_tree_as(id, root.clone(), 5, 4 * ONE, Some(2), tree.top_hex())
        .unwrap();
    let hash = HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash")).unwrap();
    r.approve_quorum(id, &hash);
    for index in 0..5 {
        assert_eq!(
            claim_err(&mut r, id, vec![tree.claim(index)]),
            ContractError::InvalidProof { index }
        );
    }
    let round = r.round(id);
    assert_eq!(round.paid.u128(), 0);
    r.at(round.pay_by);
    let before = r.balance(&r.refund_to);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to) - before, 4 * ONE);
}

/// The classic sum-shifting tree: two leaves of 5 MEC under a root that
/// commits to a total of 5. With a sum tree whose nodes committed only to
/// their own total, each leaf could claim the other held nothing and both
/// would verify, paying 10 against a total of 5. Here every node commits to
/// both children's sums, so neither claim verifies and nothing is paid.
#[test]
fn a_sum_shifting_tree_pays_nothing() {
    let mut r = setup();
    let payees = r.payees(2, 5 * ONE);
    let (id, tree) = drafted_v2(&mut r, 10 * ONE, &payees);
    let total = Uint128::new(5 * ONE);
    let root = HexBinary::from(v2::root_of(&tree.top.unwrap(), total));
    let res = r
        .seal_tree_as(id, root, 2, 5 * ONE, Some(2), tree.top_hex())
        .unwrap();
    let hash = HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash")).unwrap();
    r.approve_quorum(id, &hash);
    for index in 0..2u32 {
        let mut claim = tree.claim(index);
        let mut sibling = v2::Value::from_bytes(claim.proof[0].as_slice()).unwrap();
        sibling.sum = 0;
        claim.proof[0] = HexBinary::from(sibling.to_bytes().as_slice());
        assert_eq!(
            claim_err(&mut r, id, vec![claim]),
            ContractError::InvalidProof { index }
        );
    }
    assert_eq!(r.round(id).paid.u128(), 0);
}

/// The tree a dishonest creator could build: at random nodes the sum it
/// commits to for a child differs from that child's own sum. Whatever the
/// lies, the leaves that can be claimed with the creator's own proofs never
/// add up to more than the sealed total, and no claim panics.
#[test]
fn lying_sums_never_pay_past_the_total() {
    let mut seed = 0x1ee7_u64;
    let mut next = |n: u64| -> u64 {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % n
    };
    let (mut paid_claims, mut refused_claims) = (0, 0);
    for case in 0..40 {
        let mut r = setup();
        let count = 1 + next(12) as usize;
        let payees: Vec<(Addr, u128)> = (0..count)
            .map(|_| (r.payee(1), 1 + next(5) as u128 * ONE))
            .collect();
        let id = r.create_merkle(100 * ONE);
        r.propose(id).unwrap();
        let leaves = r.leaves(&payees);
        let note = |leaf: &Leaf| -> Hash { leaf.note_hash.as_slice().try_into().unwrap() };
        // Each level holds what a parent commits to for that node (its hash
        // and a possibly lying sum); a node's own hash is over those of its children.
        let lie = |next: &mut dyn FnMut(u64) -> u64, value: v2::Value| -> v2::Value {
            match next(12) {
                0 => v2::Value {
                    sum: value.sum + ONE,
                    ..value
                },
                1 => v2::Value {
                    sum: value.sum.saturating_sub(ONE),
                    ..value
                },
                _ => value,
            }
        };
        let mut level: Vec<v2::Value> = leaves
            .iter()
            .enumerate()
            .map(|(i, leaf)| {
                let honest = v2::leaf(&LeafLine {
                    round_id: id,
                    split_version: 1,
                    index: i as u32,
                    address: &leaf.address,
                    did: &leaf.did,
                    amount: Uint128::new(leaf.amount),
                    note_hash: &note(leaf),
                });
                lie(&mut next, honest)
            })
            .collect();
        let mut levels = vec![level.clone()];
        let mut pad = v2::empty();
        while level.len() > 1 {
            if level.len() % 2 == 1 {
                level.push(pad);
            }
            level = level
                .chunks(2)
                .map(|pair| lie(&mut next, v2::node(&pair[0], &pair[1]).unwrap()))
                .collect();
            pad = v2::node(&pad, &pad).unwrap();
            levels.push(level.clone());
        }
        let top = levels.last().unwrap()[0];
        // The creator states the top's committed sum, and the seal accepts it.
        let total = top.sum.max(1);
        let root = v2::root_of(&top.hash, Uint128::new(total));
        let res = r
            .seal_tree_as(
                id,
                HexBinary::from(root),
                count as u32,
                total,
                Some(2),
                Some(HexBinary::from(top.hash)),
            )
            .unwrap();
        let hash = HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash")).unwrap();
        r.approve_quorum(id, &hash);
        let mut paid = 0u128;
        for (index, leaf) in leaves.iter().enumerate() {
            let proof = v2::proof(&levels, index as u32)
                .unwrap()
                .into_iter()
                .map(|value| HexBinary::from(value.to_bytes().as_slice()))
                .collect();
            let claim = ClaimInput {
                index: index as u32,
                address: leaf.address.clone(),
                did: leaf.did.clone(),
                amount: Uint128::new(leaf.amount),
                note_hash: leaf.note_hash.clone(),
                proof,
            };
            match r.claim_inputs(id, vec![claim]) {
                Ok(_) => {
                    paid += leaf.amount;
                    paid_claims += 1;
                }
                Err(e) => {
                    assert!(
                        matches!(contract_err(e), ContractError::InvalidProof { .. }),
                        "case {case}"
                    );
                    refused_claims += 1;
                }
            }
        }
        assert!(paid <= total, "case {case}: paid {paid} of {total}");
        assert_eq!(r.round(id).paid.u128(), paid);
    }
    // The cases mix leaves that verify with leaves under a lie.
    assert!(
        paid_claims > 20 && refused_claims > 20,
        "{paid_claims} paid, {refused_claims} refused"
    );
}

#[test]
fn random_version_2_trees_pay_every_honest_claim_in_batches() {
    let mut seed = 0xb0b_u64;
    let mut next = |n: u64| -> u64 {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % n
    };
    let mut r = setup();
    for _ in 0..4 {
        let count = 1 + next(120) as u32;
        let payees: Vec<(Addr, u128)> = (0..count)
            .map(|_| (r.payee(1), 1 + next(1_000) as u128))
            .collect();
        let total: u128 = payees.iter().map(|(_, a)| a).sum();
        let id = r.approved_tree_version(total + next(1_000) as u128, &payees, 2);
        let mut indices: Vec<u32> = all(count);
        for i in (1..indices.len()).rev() {
            indices.swap(i, next(i as u64 + 1) as usize);
        }
        for batch in indices.chunks(1 + next(50) as usize) {
            r.claim(id, batch).unwrap();
        }
        assert_eq!(r.round(id).paid.u128(), total);
        r.close(id).unwrap();
    }
    r.assert_books();
}
