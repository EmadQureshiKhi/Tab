//! Merkle mode on the ME harness: a sealed root, claims with proofs, the
//! per-leaf ME ID checks, double claims, tampered proofs, wrong roots, the
//! deadlines, pool exhaustion attempts and randomized trees up to 5,000 leaves.

mod common;

use common::*;
use cosmwasm_std::{coins, Addr, HexBinary, Uint128};
use cw_multi_test::Executor;
use tab_merkle::{self as merkle, MAX_TREE_LINES};
use tab_rounds::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, OTHER_REGION, UMEC};
use tab_types::common::MigrateMsg;
use tab_types::rounds::{
    ClaimInput, ClaimStateResponse, ExecuteMsg, LineState, QueryMsg, RoundMode, RoundStatus,
    SkipReason, MAX_CLAIMS_PER_CALL,
};

const FEE_COLLECTOR: &str = "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2";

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

fn all(n: u32) -> Vec<u32> {
    (0..n).collect()
}

fn claim_err(r: &mut Rounds, id: u64, claims: Vec<ClaimInput>) -> ContractError {
    contract_err(r.claim_inputs(id, claims).unwrap_err())
}

// ------------------------------------------------------------------ the full round

#[test]
fn a_merkle_round_pays_every_leaf_by_claim() {
    let mut r = setup();
    let payees: Vec<(Addr, u128)> = (1..=7).map(|i| (r.payee(1), i * ONE)).collect();
    let id = r.create_merkle(30 * ONE);
    let created = r.round(id);
    assert_eq!(created.mode, RoundMode::Merkle);
    assert_eq!(created.root, None);

    let leaves = r.leaves(&payees);
    let hash = r.draft_tree(id, leaves);
    let sealed = r.round(id);
    assert_eq!(sealed.status, RoundStatus::Sealed);
    assert_eq!(sealed.root, Some(r.tree(id).root_hex()));
    assert_eq!((sealed.line_count, sealed.total.u128()), (7, 28 * ONE));
    assert_eq!(sealed.split_hash, Some(hash.clone()));
    r.approve_quorum(id, &hash);

    let before: Vec<u128> = payees.iter().map(|(a, _)| r.balance(a)).collect();
    let res = r.claim(id, &all(7)).unwrap();
    let result = claim_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.processed,
            result.done
        ),
        (7, 0, 7, true)
    );
    assert_eq!(result.paid_amount.u128(), 28 * ONE);
    assert_eq!(tab_events(&res, "tab_line_paid").len(), 7);
    assert_eq!(only_attr(&res, "tab_round_claimed", "processed"), "7");
    for (i, (address, amount)) in payees.iter().enumerate() {
        assert_eq!(r.balance(address), before[i] + amount);
    }
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.cursor), (28 * ONE, 0));
    r.assert_books();

    // Every leaf paid and none skipped: the round closes before pay_by.
    let refund_before = r.balance(&r.refund_to.clone());
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + 2 * ONE);
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

#[test]
fn create_round_reports_its_mode_and_defaults_to_lines() {
    let mut r = setup();
    let creator = r.creator.clone();
    let (merkle_args, lines_args) = (r.merkle_args(), r.args());
    let res = r
        .try_create(&creator, &merkle_args, &coins(ONE, UMEC))
        .unwrap();
    assert_eq!(only_attr(&res, "tab_round_mode", "mode"), "merkle");
    let res = r
        .try_create(&creator, &lines_args, &coins(ONE, UMEC))
        .unwrap();
    assert_eq!(only_attr(&res, "tab_round_mode", "mode"), "lines");
    let explicit = RoundArgs {
        mode: Some(RoundMode::Lines),
        ..r.args()
    };
    let res = r
        .try_create(&creator, &explicit, &coins(ONE, UMEC))
        .unwrap();
    assert_eq!(only_attr(&res, "tab_round_mode", "mode"), "lines");
    assert_eq!(r.round(2).mode, RoundMode::Lines);
}

#[test]
fn a_one_leaf_tree_has_its_leaf_as_root_and_an_empty_proof() {
    let mut r = setup();
    let payee = r.payee(1);
    let id = r.approved_tree(5 * ONE, &[(payee.clone(), 5 * ONE)]);
    let tree = r.tree(id).clone();
    assert_eq!(
        tree.root,
        leaf_hash_of(id, 1, 0, &tree.leaves[0]),
        "one leaf is its own root"
    );
    let claim = tree.claim(0);
    assert!(claim.proof.is_empty());
    let before = r.balance(&payee);
    r.claim_inputs(id, vec![claim]).unwrap();
    assert_eq!(r.balance(&payee), before + 5 * ONE);
    r.assert_books();
}

// ------------------------------------------------------------------ modes

#[test]
fn each_mode_refuses_the_other_modes_messages() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let merkle_id = r.approved_tree(2 * ONE, &payees);
    let mode_err = |action: &str, mode: &str| ContractError::WrongMode {
        action: action.into(),
        mode: mode.into(),
    };
    let err = r.pay(merkle_id, None).unwrap_err();
    assert_eq!(contract_err(err), mode_err("pay", "merkle"));
    let err = r.pay_lines(merkle_id, &[0]).unwrap_err();
    assert_eq!(contract_err(err), mode_err("pay lines of", "merkle"));

    let other = r.create_merkle(ONE);
    r.propose(other).unwrap();
    let err = r.append(other, line_inputs(&payees)).unwrap_err();
    assert_eq!(contract_err(err), mode_err("append lines to", "merkle"));
    let err = r.seal(other).unwrap_err();
    assert_eq!(contract_err(err), mode_err("seal lines of", "merkle"));

    let lines_id = r.create(2 * ONE);
    let hash = r.draft(lines_id, &payees);
    r.approve_quorum(lines_id, &hash);
    let err = r
        .seal_tree(lines_id, HexBinary::from([1u8; 32]), 2, ONE)
        .unwrap_err();
    assert_eq!(contract_err(err), mode_err("seal a tree for", "lines"));
    let claim = r.tree(merkle_id).claim(0);
    let err = claim_err(&mut r, lines_id, vec![claim]);
    assert_eq!(err, mode_err("claim from", "lines"));
    let err = r
        .chain
        .app
        .wrap()
        .query_wasm_smart::<ClaimStateResponse>(
            &r.addr,
            &QueryMsg::ClaimState {
                round_id: lines_id,
                index: 0,
            },
        )
        .unwrap_err();
    assert!(err.to_string().contains("lines mode"), "{err}");
    r.assert_books();
}

// ------------------------------------------------------------------ seal_tree

#[test]
fn seal_tree_checks_its_fields_and_window() {
    let mut r = setup();
    let id = r.create_merkle(10 * ONE);
    let root = HexBinary::from([7u8; 32]);

    // Before propose_split the round is open, not drafting.
    let err = r.seal_tree(id, root.clone(), 3, ONE).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidStatus {
            action: "seal".into(),
            status: "open".into()
        }
    );
    r.propose(id).unwrap();

    let stranger = r.approvers[0].clone();
    let err = r
        .exec(
            &stranger,
            &ExecuteMsg::SealTree {
                round_id: id,
                root: root.clone(),
                line_count: 3,
                total: Uint128::new(ONE),
            },
            &[],
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCreator);

    let cases: Vec<(&str, HexBinary, u32, u128, ContractError)> = vec![
        (
            "short root",
            HexBinary::from([7u8; 31]),
            3,
            ONE,
            ContractError::InvalidHash {
                field: "root".into(),
            },
        ),
        (
            "no lines",
            root.clone(),
            0,
            ONE,
            ContractError::InvalidTreeSize {
                got: 0,
                max: MAX_TREE_LINES,
            },
        ),
        (
            "too many lines",
            root.clone(),
            MAX_TREE_LINES + 1,
            ONE,
            ContractError::InvalidTreeSize {
                got: MAX_TREE_LINES + 1,
                max: MAX_TREE_LINES,
            },
        ),
        ("zero total", root.clone(), 3, 0, ContractError::ZeroTotal),
        (
            "total above the pool",
            root.clone(),
            3,
            10 * ONE + 1,
            ContractError::SplitExceedsPool {
                total: Uint128::new(10 * ONE + 1),
                pool: Uint128::new(10 * ONE),
            },
        ),
    ];
    for (name, root, count, total, want) in cases {
        let err = r.seal_tree(id, root, count, total).unwrap_err();
        assert_eq!(contract_err(err), want, "{name}");
    }

    // The largest tree and the whole pool are fine.
    r.seal_tree(id, root.clone(), MAX_TREE_LINES, 10 * ONE)
        .unwrap();
    assert_eq!(r.round(id).line_count, MAX_TREE_LINES);
    // Sealed: no second seal without a new proposal.
    let err = r.seal_tree(id, root.clone(), 3, ONE).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidStatus { .. }
    ));

    // A new proposal clears the root, cheaply even for 65,536 lines; then the window closes.
    r.propose(id).unwrap();
    let round = r.round(id);
    assert_eq!(
        (round.root, round.line_count, round.split_version),
        (None, 0, 2)
    );
    let approve_by = round.approve_by;
    r.at(approve_by);
    let err = r.seal_tree(id, root, 3, ONE).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ApprovalWindowClosed { approve_by }
    );
    r.assert_books();
}

#[test]
fn approvers_approve_the_tree_split_hash_of_root_count_and_total() {
    let mut r = setup();
    let payees = r.payees(4, ONE);
    let id = r.create_merkle(10 * ONE);
    let leaves = r.leaves(&payees);
    let hash = r.draft_tree(id, leaves);
    let tree = r.tree(id).clone();
    let approver = r.approvers[0].clone();
    // A hash over another count, total or root is not the sealed split.
    for wrong in [
        merkle::tree_split_hash(id, 1, &tree.root, 5, Uint128::new(4 * ONE)),
        merkle::tree_split_hash(id, 1, &tree.root, 4, Uint128::new(4 * ONE + 1)),
        merkle::tree_split_hash(id, 1, &[0u8; 32], 4, Uint128::new(4 * ONE)),
        merkle::tree_split_hash(id, 2, &tree.root, 4, Uint128::new(4 * ONE)),
        tree.root,
    ] {
        let err = r
            .approve(id, &approver, &HexBinary::from(wrong))
            .unwrap_err();
        assert_eq!(contract_err(err), ContractError::SplitHashMismatch);
    }
    r.approve(id, &approver, &hash).unwrap();
    assert_eq!(r.round(id).approvals, 1);
}

// ------------------------------------------------------------------ proofs

#[test]
fn tampered_proofs_and_fields_fail_the_whole_claim() {
    let mut r = setup();
    let payees = r.payees(6, ONE);
    let id = r.approved_tree(6 * ONE, &payees);
    let tree = r.tree(id).clone();
    let good = tree.claim(2);
    let other = r.payee(1);

    let mut cases: Vec<(&str, ClaimInput, ContractError)> = Vec::new();
    let invalid = || ContractError::InvalidProof { index: 2 };
    let mut c = good.clone();
    c.proof[0] = HexBinary::from([0u8; 32]);
    cases.push(("wrong sibling", c, invalid()));
    let mut c = good.clone();
    let mut flipped = c.proof[1].to_vec();
    flipped[31] ^= 1;
    c.proof[1] = HexBinary::from(flipped);
    cases.push(("one bit flipped", c, invalid()));
    let mut c = good.clone();
    c.proof.pop();
    cases.push(("short proof", c, invalid()));
    let mut c = good.clone();
    c.proof.push(HexBinary::from([0u8; 32]));
    cases.push(("long proof", c, invalid()));
    let mut c = good.clone();
    c.proof.swap(0, 1);
    cases.push(("siblings out of order", c, invalid()));
    let mut c = good.clone();
    c.proof[0] = HexBinary::from([1u8; 31]);
    cases.push(("31-byte sibling", c, invalid()));
    let mut c = good.clone();
    c.amount = Uint128::new(ONE + 1);
    cases.push(("more than the leaf", c, invalid()));
    let mut c = good.clone();
    c.address = other.to_string();
    cases.push(("another payee", c, invalid()));
    let mut c = good.clone();
    c.did = "999".into();
    cases.push(("another DID", c, invalid()));
    let mut c = good.clone();
    c.note_hash = HexBinary::from([9u8; 32]);
    cases.push(("another note", c, invalid()));
    let mut c = good.clone();
    c.index = 3;
    cases.push(("another index", c, ContractError::InvalidProof { index: 3 }));
    let mut c = good.clone();
    c.note_hash = HexBinary::from([9u8; 31]);
    cases.push((
        "short note hash",
        c,
        ContractError::InvalidHash {
            field: "note_hash".into(),
        },
    ));
    let mut c = good.clone();
    c.amount = Uint128::zero();
    cases.push((
        "zero amount",
        c,
        ContractError::ZeroAmount {
            address: good.address.clone(),
        },
    ));
    let mut c = good.clone();
    c.did = " ".into();
    cases.push((
        "blank DID",
        c,
        ContractError::InvalidDid { index: 2, max: 128 },
    ));
    let mut c = good.clone();
    c.index = 6;
    cases.push((
        "past the last leaf",
        c,
        ContractError::LineNotFound { index: 6 },
    ));

    for (name, bad, want) in cases {
        // Alone, and after an honest claim in the same batch: nothing is paid either way.
        assert_eq!(claim_err(&mut r, id, vec![bad.clone()]), want, "{name}");
        let honest = tree.claim(0);
        assert_eq!(
            claim_err(&mut r, id, vec![honest, bad]),
            want,
            "{name} in a batch"
        );
    }
    // An address not in the chain's normal form is refused before any hashing.
    let mut c = good.clone();
    c.address = good.address.to_uppercase();
    assert!(matches!(
        claim_err(&mut r, id, vec![c]),
        ContractError::InvalidAddress { address, .. } if address == good.address.to_uppercase()
    ));
    assert_eq!(r.round(id).processed, 0);
    assert!(r.claims(id).is_empty());
    r.claim(id, &[2]).unwrap();
    r.assert_books();
}

#[test]
fn a_proof_for_another_round_split_or_root_never_pays() {
    let mut r = setup();
    let payees = r.payees(5, ONE);
    let first = r.approved_tree(5 * ONE, &payees);
    let second = r.create_merkle(5 * ONE);
    let leaves = r.leaves(&payees);
    // The second round's first tree is replaced before approval: version 2.
    r.draft_tree(second, leaves.clone());
    let stale = r.tree(second).clone();
    let hash = r.draft_tree(second, leaves);
    r.approve_quorum(second, &hash);
    assert_eq!(r.round(second).split_version, 2);

    for index in 0..5 {
        // The first round's proof (same payees, amounts and notes) is bound to round 1.
        let crossed = r.tree(first).claim(index);
        assert_eq!(
            claim_err(&mut r, second, vec![crossed]),
            ContractError::InvalidProof { index }
        );
        // The replaced version's proof is bound to version 1.
        assert_eq!(
            claim_err(&mut r, second, vec![stale.claim(index)]),
            ContractError::InvalidProof { index }
        );
    }
    // A tree with the same leaves under a root nobody approved.
    let rogue = Tree::new(second, 2, r.leaves(&payees[..4]));
    assert_eq!(
        claim_err(&mut r, second, vec![rogue.claim(0)]),
        ContractError::InvalidProof { index: 0 }
    );
    r.claim(second, &all(5)).unwrap();
    r.assert_books();
}

#[test]
fn padding_and_leaves_past_the_count_cannot_be_claimed() {
    let mut r = setup();
    // Five real lines, a depth-3 tree padded to eight.
    let payees = r.payees(6, ONE);
    let id = r.create_merkle(6 * ONE);
    r.propose(id).unwrap();
    let leaves = r.leaves(&payees);
    // Seal only the first five, then try the sixth leaf with a proof from a six-leaf tree.
    let five = Tree::new(id, 1, leaves[..5].to_vec());
    let six = Tree::new(id, 1, leaves.clone());
    r.seal_tree(id, five.root_hex(), 5, 5 * ONE).unwrap();
    let hash = five.split_hash();
    r.trees.insert(id, five.clone());
    r.approve_quorum(id, &hash);
    for index in 5..8 {
        let mut c = six.claim(5);
        c.index = index;
        assert_eq!(
            claim_err(&mut r, id, vec![c]),
            ContractError::LineNotFound { index }
        );
    }
    r.claim(id, &all(5)).unwrap();
    r.assert_books();
}

// ------------------------------------------------------------------ double claims

#[test]
fn a_leaf_is_never_paid_twice() {
    let mut r = setup();
    let payees = r.payees(4, ONE);
    let id = r.approved_tree(4 * ONE, &payees);
    let payee = payees[1].0.clone();
    let before = r.balance(&payee);

    r.claim(id, &[1]).unwrap();
    assert_eq!(r.balance(&payee), before + ONE);
    // The same leaf again: passed over, and a call of nothing but paid leaves fails.
    assert_eq!(
        contract_err(r.claim(id, &[1]).unwrap_err()),
        ContractError::NothingToPay
    );
    // Listed twice in one call.
    assert_eq!(
        contract_err(r.claim(id, &[2, 2]).unwrap_err()),
        ContractError::DuplicateIndex { index: 2 }
    );
    // Mixed with new leaves: the paid one is passed over and the rest are paid.
    let res = r.claim(id, &[0, 1, 2]).unwrap();
    let result = claim_result(&res);
    assert_eq!((result.paid_count, result.processed), (2, 3));
    assert_eq!(r.balance(&payee), before + ONE);
    let state: ClaimStateResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(
            &r.addr,
            &QueryMsg::ClaimState {
                round_id: id,
                index: 1,
            },
        )
        .unwrap();
    assert_eq!(state.state, LineState::Paid);
    let pending: ClaimStateResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(
            &r.addr,
            &QueryMsg::ClaimState {
                round_id: id,
                index: 3,
            },
        )
        .unwrap();
    assert_eq!(pending.state, LineState::Pending);
    let past = r
        .chain
        .app
        .wrap()
        .query_wasm_smart::<ClaimStateResponse>(
            &r.addr,
            &QueryMsg::ClaimState {
                round_id: id,
                index: 4,
            },
        )
        .unwrap_err();
    assert!(past.to_string().contains("no line 4"), "{past}");
    r.assert_books();
}

#[test]
fn a_did_listed_twice_is_paid_once() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(10 * ONE);
    let mut leaves = r.leaves(&payees);
    // The same person again at leaf 3, with another amount and note.
    let mut twice = leaves[0].clone();
    twice.amount = 2 * ONE;
    twice.note_hash = HexBinary::from([5u8; 32]);
    leaves.push(twice.clone());
    // And the same DID from another address the person later moved to.
    let moved = r.payee(1);
    let did = leaves[0].did.clone();
    r.chain
        .dids
        .found(&moved, DidRecord::active(&did, 1, HOME_REGION));
    leaves.push(Leaf {
        address: moved.to_string(),
        did: did.clone(),
        amount: ONE,
        note_hash: note_hash(&moved),
    });
    let hash = r.draft_tree(id, leaves);
    r.approve_quorum(id, &hash);

    r.claim(id, &[0, 1, 2]).unwrap();
    for index in [3u32, 4] {
        let err = contract_err(r.claim(id, &[index]).unwrap_err());
        assert!(
            matches!(&err, ContractError::DuplicatePayee { did: d, line: 0, .. } if *d == did),
            "{index}: {err:?}"
        );
    }
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.processed), (3 * ONE, 3));
    r.assert_books();
}

// ------------------------------------------------------------------ deadlines

#[test]
fn claims_run_only_after_quorum_and_before_pay_by() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(3 * ONE);
    let leaves = r.leaves(&payees);
    let hash = r.draft_tree(id, leaves);
    let claim = r.tree(id).claim(0);
    assert_eq!(
        claim_err(&mut r, id, vec![claim.clone()]),
        ContractError::InvalidStatus {
            action: "claim from".into(),
            status: "sealed".into()
        }
    );
    r.approve_quorum(id, &hash);
    r.claim(id, &[0]).unwrap();
    let pay_by = r.round(id).pay_by;
    r.at(pay_by - 1);
    r.claim(id, &[1]).unwrap();
    r.at(pay_by);
    assert_eq!(
        contract_err(r.claim(id, &[2]).unwrap_err()),
        ContractError::PayWindowClosed { pay_by }
    );
    // The unclaimed leaf returns at close.
    let refund_before = r.balance(&r.refund_to.clone());
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        ONE.to_string()
    );
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + ONE);
    assert_eq!(
        contract_err(r.claim(id, &[2]).unwrap_err()),
        ContractError::InvalidStatus {
            action: "claim from".into(),
            status: "closed".into()
        }
    );
    r.assert_books();
}

#[test]
fn claim_counts_are_bounded() {
    let mut r = setup();
    let payees = r.payees(MAX_CLAIMS_PER_CALL + 1, ONE);
    let id = r.approved_tree(60 * ONE, &payees);
    assert_eq!(
        claim_err(&mut r, id, vec![]),
        ContractError::InvalidClaimCount {
            got: 0,
            max: MAX_CLAIMS_PER_CALL
        }
    );
    assert_eq!(
        contract_err(r.claim(id, &all(51)).unwrap_err()),
        ContractError::InvalidClaimCount {
            got: 51,
            max: MAX_CLAIMS_PER_CALL
        }
    );
    let res = r.claim(id, &all(50)).unwrap();
    assert_eq!(claim_result(&res).paid_count, 50);
    r.claim(id, &[50]).unwrap();
    r.assert_books();
}

// ------------------------------------------------------------------ eligibility

#[test]
fn region_kyc_status_and_did_changes_skip_a_leaf_until_it_qualifies() {
    let mut r = setup();
    let mut args = r.merkle_args();
    args.min_kyc = Some(2);
    let id = r.create_with(&args, 10 * ONE);
    let payees: Vec<(Addr, u128)> = (0..5).map(|_| (r.payee(2), ONE)).collect();
    let leaves = r.leaves(&payees);
    let hash = r.draft_tree(id, leaves);
    r.approve_quorum(id, &hash);

    let [moved, demoted, inactive, gone, other_did] = [0, 1, 2, 3, 4].map(|i| payees[i].0.clone());
    r.chain
        .dids
        .update(&moved, |rec| rec.region_id = OTHER_REGION.into());
    r.chain.dids.set_level(&demoted, 1);
    r.chain.dids.deactivate(&inactive);
    r.chain.dids.not_found(&gone);
    r.chain
        .dids
        .found(&other_did, DidRecord::active("777", 2, HOME_REGION));

    let res = r.claim(id, &all(5)).unwrap();
    let result = claim_result(&res);
    assert_eq!((result.paid_count, result.skipped_count), (0, 5));
    let reasons: Vec<String> = tab_events(&res, "tab_line_skipped")
        .iter()
        .map(|e| attr(e, "reason"))
        .collect();
    assert_eq!(reasons, ["region", "kyc", "inactive", "no_id", "no_id"]);
    let states: Vec<LineState> = r.claims(id).into_iter().map(|c| c.state).collect();
    assert_eq!(
        states[0],
        LineState::Skipped {
            reason: SkipReason::Region
        }
    );
    let round = r.round(id);
    assert_eq!((round.skipped.u128(), round.processed), (5 * ONE, 5));
    r.assert_books();

    // A skipped payee cannot be closed out before pay_by.
    assert!(matches!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));

    // Two qualify again and are paid; skipped moves to paid.
    r.chain
        .dids
        .update(&moved, |rec| rec.region_id = HOME_REGION.into());
    r.chain.dids.set_level(&demoted, 3);
    let before = r.balance(&moved);
    let res = r.claim(id, &[0, 1, 2]).unwrap();
    let result = claim_result(&res);
    assert_eq!((result.paid_count, result.skipped_count), (2, 1));
    assert_eq!(r.balance(&moved), before + ONE);
    let round = r.round(id);
    assert_eq!(
        (round.paid.u128(), round.skipped.u128(), round.processed),
        (2 * ONE, 3 * ONE, 5)
    );
    r.assert_books();

    // After pay_by the skips are final and return.
    let pay_by = round.pay_by;
    r.at(pay_by);
    let refund_before = r.balance(&r.refund_to.clone());
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "skipped"),
        (3 * ONE).to_string()
    );
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + 8 * ONE);
    r.assert_books();
}

#[test]
fn an_unreadable_id_fails_the_claim_and_the_others_claim_around_it() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.approved_tree(3 * ONE, &payees);
    r.chain.dids.fail(&payees[1].0, INVALID_ADDRESS_ERROR);
    assert!(matches!(
        contract_err(r.claim(id, &all(3)).unwrap_err()),
        ContractError::MeId(_)
    ));
    assert_eq!(r.round(id).processed, 0);
    r.claim(id, &[0, 2]).unwrap();
    assert_eq!(r.round(id).processed, 2);
    r.assert_books();
}

#[test]
fn a_blocked_module_account_leaf_fails_its_claim() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let id = r.create_merkle(3 * ONE);
    let mut leaves = r.leaves(&payees);
    leaves.push(Leaf {
        address: FEE_COLLECTOR.into(),
        did: "4242".into(),
        amount: ONE,
        note_hash: HexBinary::from([4u8; 32]),
    });
    let hash = r.draft_tree(id, leaves);
    r.approve_quorum(id, &hash);
    assert_eq!(
        contract_err(r.claim(id, &[0, 2]).unwrap_err()),
        ContractError::BlockedRecipient {
            address: FEE_COLLECTOR.into()
        }
    );
    r.claim(id, &[0, 1]).unwrap();
    r.assert_books();
}

// ------------------------------------------------------------------ the pool

#[test]
fn an_over_allocated_tree_never_pays_past_its_total_or_the_pool() {
    let mut r = setup();
    // Leaves add up to 12 MEC; the creator seals a total of 8 (all the pool).
    let payees: Vec<(Addr, u128)> = (0..4).map(|_| (r.payee(1), 3 * ONE)).collect();
    let id = r.create_merkle(8 * ONE);
    r.propose(id).unwrap();
    let tree = Tree::new(id, 1, r.leaves(&payees));
    assert_eq!(tree.total, 12 * ONE);
    // A total above the pool is refused outright.
    assert!(matches!(
        contract_err(r.seal_tree(id, tree.root_hex(), 4, 12 * ONE).unwrap_err()),
        ContractError::SplitExceedsPool { .. }
    ));
    r.seal_tree(id, tree.root_hex(), 4, 8 * ONE).unwrap();
    let hash = HexBinary::from(merkle::tree_split_hash(
        id,
        1,
        &tree.root,
        4,
        Uint128::new(8 * ONE),
    ));
    r.trees.insert(id, tree);
    r.approve_quorum(id, &hash);

    r.claim(id, &[0, 1]).unwrap();
    // A third leaf would take paid to 9 MEC > 8: the call fails and changes nothing.
    assert_eq!(
        contract_err(r.claim(id, &[2]).unwrap_err()),
        ContractError::ClaimsExceedTotal {
            total: Uint128::new(8 * ONE)
        }
    );
    // Skips count against the total too, so they can never push past it either.
    r.chain.dids.deactivate(&payees[3].0);
    assert_eq!(
        contract_err(r.claim(id, &[3]).unwrap_err()),
        ContractError::ClaimsExceedTotal {
            total: Uint128::new(8 * ONE)
        }
    );
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.skipped.u128()), (6 * ONE, 0));
    assert_eq!(r.balance(&r.addr.clone()), 2 * ONE);
    r.assert_books();

    // The rest still has its exit after pay_by.
    let pay_by = round.pay_by;
    r.at(pay_by);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.addr.clone()), 0);
    r.assert_books();
}

#[test]
fn repeated_skips_never_grow_what_a_round_holds_back() {
    let mut r = setup();
    let payees = r.payees(3, 2 * ONE);
    let id = r.approved_tree(6 * ONE, &payees);
    r.chain.dids.deactivate(&payees[0].0);
    for _ in 0..5 {
        r.claim(id, &[0]).unwrap();
    }
    let round = r.round(id);
    assert_eq!((round.skipped.u128(), round.processed), (2 * ONE, 1));
    r.claim(id, &[1, 2]).unwrap();
    r.assert_books();
    let pay_by = round.pay_by;
    r.at(pay_by);
    let refund_before = r.balance(&r.refund_to.clone());
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + 2 * ONE);
    r.assert_books();
}

#[test]
fn a_merkle_round_without_quorum_or_claims_still_returns_its_pool() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    // Cancelled while sealed.
    let cancelled = r.create_merkle(3 * ONE);
    let leaves = r.leaves(&payees);
    r.draft_tree(cancelled, leaves);
    let creator = r.creator.clone();
    r.cancel(cancelled, &creator).unwrap();
    // Never approved: closes from approve_by.
    let unapproved = r.create_merkle(4 * ONE);
    let leaves = r.leaves(&payees);
    r.draft_tree(unapproved, leaves);
    // Approved but never claimed: closes from pay_by.
    let unclaimed = r.approved_tree(5 * ONE, &payees);
    let round = r.round(unclaimed);
    r.at(round.approve_by);
    r.close(unapproved).unwrap();
    assert!(matches!(
        contract_err(r.close(unclaimed).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));
    r.at(round.pay_by);
    r.close(unclaimed).unwrap();
    assert_eq!(r.balance(&r.addr.clone()), 0);
    r.assert_books();
}

// ------------------------------------------------------------------ randomized trees

/// Random trees of 1 to 5,000 leaves: every leaf's proof from the tree's own
/// builder verifies, and a random tampering never does.
#[test]
fn random_trees_up_to_five_thousand_leaves_verify_only_honest_proofs() {
    let mut rng = Lcg::new(2026);
    let mut sizes: Vec<u32> = vec![1, 2, 3, 4, 5, 7, 8, 9, 255, 256, 257, 4_096, 4_097, 5_000];
    sizes.extend((0..16).map(|_| 1 + rng.below(5_000) as u32));
    for count in sizes {
        let leaves: Vec<Leaf> = (0..count)
            .map(|i| Leaf {
                address: format!("me1payee{i}"),
                did: format!("2612{i:08}"),
                amount: 1 + rng.below(1_000_000) as u128,
                note_hash: HexBinary::from([(i % 251) as u8; 32]),
            })
            .collect();
        let tree = Tree::new(9, 1, leaves);
        assert_eq!(tree.levels.len() as u32, merkle::depth(count) + 1);
        for _ in 0..40 {
            let index = rng.below(count as u64) as u32;
            let leaf = leaf_hash_of(9, 1, index, &tree.leaves[index as usize]);
            let proof = merkle::proof(&tree.levels, index).unwrap();
            assert!(
                merkle::verify(&tree.root, count, &leaf, index, &proof),
                "{count}/{index}"
            );
            if !proof.is_empty() {
                let mut tampered = proof.clone();
                let at = rng.below(proof.len() as u64) as usize;
                tampered[at][rng.below(32) as usize] ^= 1 << rng.below(8);
                assert!(!merkle::verify(&tree.root, count, &leaf, index, &tampered));
                let wrong_index = (index + 1 + rng.below(count as u64 - 1) as u32) % count;
                assert!(!merkle::verify(
                    &tree.root,
                    count,
                    &leaf,
                    wrong_index,
                    &proof
                ));
            }
            let mut tweaked = tree.leaves[index as usize].clone();
            tweaked.amount += 1;
            let forged = leaf_hash_of(9, 1, index, &tweaked);
            assert!(!merkle::verify(&tree.root, count, &forged, index, &proof));
        }
    }
}

/// On the harness: seeded random rounds (sizes up to 300) with random ME ID
/// changes, random batches, tampered claims and repeats; after every call the
/// books balance and no payee ever gets more than its leaf.
#[test]
fn random_claim_mixes_keep_the_books() {
    for seed in 1..=12u64 {
        let mut rng = Lcg::new(seed);
        let mut r = setup();
        let count = 1 + rng.below(300) as usize;
        let payees: Vec<(Addr, u128)> = (0..count)
            .map(|_| {
                let amount = (1 + rng.below(20) as u128) * ONE / 10;
                (r.payee(1), amount)
            })
            .collect();
        let total: u128 = payees.iter().map(|(_, a)| a).sum();
        let id = r.approved_tree(total + rng.below(3) as u128 * ONE, &payees);
        let starting: Vec<u128> = payees.iter().map(|(a, _)| r.balance(a)).collect();
        for _ in 0..30 {
            // Change some IDs.
            for _ in 0..rng.below(4) {
                let who = &payees[rng.below(count as u64) as usize].0;
                match rng.below(3) {
                    0 => r.chain.dids.deactivate(who),
                    1 => r.chain.dids.update(who, |rec| {
                        rec.status = "DID_STATUS_ACTIVE".into();
                        rec.region_id = HOME_REGION.into();
                    }),
                    _ => r
                        .chain
                        .dids
                        .update(who, |rec| rec.region_id = OTHER_REGION.into()),
                }
            }
            let size = 1 + rng.below(count.min(MAX_CLAIMS_PER_CALL) as u64) as usize;
            let mut indices: Vec<u32> = (0..size).map(|_| rng.below(count as u64) as u32).collect();
            indices.sort_unstable();
            indices.dedup();
            let mut claims: Vec<ClaimInput> =
                indices.iter().map(|&i| r.tree(id).claim(i)).collect();
            let tamper = rng.below(5) == 0 && !claims.is_empty();
            if tamper {
                let at = rng.below(claims.len() as u64) as usize;
                claims[at].amount += Uint128::new(1);
            }
            let processed = r.round(id).processed;
            match r.claim_inputs(id, claims) {
                Ok(res) => {
                    assert!(!tamper, "seed {seed}: a tampered claim was paid");
                    let result = claim_result(&res);
                    let paid: u128 = tab_events(&res, "tab_line_paid")
                        .iter()
                        .map(|e| attr(e, "amount").parse::<u128>().unwrap())
                        .sum();
                    assert_eq!(result.paid_amount.u128(), paid, "seed {seed}");
                }
                Err(err) => {
                    let err = contract_err(err);
                    assert!(
                        tamper && matches!(err, ContractError::InvalidProof { .. })
                            || matches!(err, ContractError::NothingToPay),
                        "seed {seed}: {err:?}"
                    );
                    assert_eq!(r.round(id).processed, processed);
                }
            }
            r.assert_books();
            for (i, (who, amount)) in payees.iter().enumerate() {
                assert!(r.balance(who) <= starting[i] + amount, "seed {seed}");
            }
        }
        let pay_by = r.round(id).pay_by;
        r.at(pay_by);
        r.close(id).unwrap();
        r.assert_books();
        assert_eq!(r.balance(&r.addr.clone()), 0, "seed {seed}");
    }
}

/// A 5,000-leaf round paid in full on the harness, 50 claims per call.
#[test]
fn five_thousand_leaves_are_claimed_in_full() {
    let mut r = setup();
    let payees: Vec<(Addr, u128)> = (0..5_000).map(|_| (r.payee(1), 1_000)).collect();
    let id = r.approved_tree(5_000 * 1_000, &payees);
    assert_eq!(merkle::depth(5_000), 13);
    assert_eq!(r.tree(id).claim(4_999).proof.len(), 13);
    let mut calls = 0;
    for start in (0..5_000u32).step_by(MAX_CLAIMS_PER_CALL) {
        let indices: Vec<u32> = (start..start + MAX_CLAIMS_PER_CALL as u32).collect();
        r.claim(id, &indices).unwrap();
        calls += 1;
    }
    assert_eq!(calls, 100);
    let round = r.round(id);
    assert_eq!((round.processed, round.paid.u128()), (5_000, 5_000_000));
    assert_eq!(r.balance(&r.addr.clone()), 0);
    r.close(id).unwrap();
    r.assert_books();
}

// ------------------------------------------------------------------ migration

/// A round stored by 0.2.0 (no `mode`, no `root`) reads as a lines round after
/// migrating to this code, and pays and closes as before.
#[test]
fn rounds_stored_by_0_2_0_keep_working_after_migration() {
    use cosmwasm_std::to_json_vec;

    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create(3 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.pay(id, Some(1)).unwrap();
    let open = r.create(ONE);

    let addr = r.addr.clone();
    {
        let mut storage = r.chain.app.contract_storage_mut(&addr);
        for round_id in [id, open] {
            let round = tab_rounds::state::ROUNDS
                .load(storage.as_ref(), round_id)
                .unwrap();
            let json = String::from_utf8(to_json_vec(&round).unwrap()).unwrap();
            let old = json.replace(",\"mode\":\"lines\",\"root\":null", "");
            assert_ne!(old, json, "the 0.3.0 fields were there to remove");
            storage
                .as_mut()
                .set(&tab_rounds::state::ROUNDS.key(round_id), old.as_bytes());
        }
        cw2::set_contract_version(storage.as_mut(), "tab-rounds", "0.2.0").unwrap();
    }
    let (admin, code_id) = (r.admin.clone(), r.code_id);
    r.chain
        .app
        .migrate_contract(admin, addr.clone(), &MigrateMsg {}, code_id)
        .unwrap();
    let info = cw2::query_contract_info(&r.chain.app.wrap(), &addr).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));

    let round = r.round(id);
    assert_eq!((round.mode, round.root), (RoundMode::Lines, None));
    r.pay(id, None).unwrap();
    assert_eq!(r.round(id).processed, 3);
    r.close(id).unwrap();
    let creator = r.creator.clone();
    r.cancel(open, &creator).unwrap();
    r.assert_books();
}
