//! Adversarial checks of Merkle mode: one payment per address (MR-1),
//! front-running, resealing after approvals, leaves that can never be
//! processed, an over-allocated tree next to another round, and the JSON
//! transport of DIDs.

mod common;

use common::*;
use cosmwasm_std::{from_json, Addr, HexBinary, Uint128};
use tab_merkle as merkle;
use tab_rounds::ContractError;
use tab_testing::{DidRecord, HOME_REGION};
use tab_types::rounds::{ExecuteMsg, LineState, RoundStatus, SkipReason};

const FEE_COLLECTOR: &str = "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2";

fn claim_err(r: &mut Rounds, id: u64, indices: &[u32]) -> ContractError {
    contract_err(r.claim(id, indices).unwrap_err())
}

// ------------------------------------------------------------------ one payment per address

/// MR-1: lines mode keeps a payee address unique in the split
/// (`PAYEE_ADDRESSES`); Merkle mode keeps DIDs unique (`PAID_DIDS`) and
/// addresses too (`PAID_ADDRESSES`). A tree that lists one address twice under
/// two DIDs pays that address once, even after the ME ID on it changes between
/// claims: the second leaf is passed over and stays skipped.
#[test]
fn an_address_listed_at_two_leaves_is_paid_at_most_once() {
    let mut r = setup();
    let payees = r.payees(2, ONE);
    let id = r.create_merkle(3 * ONE);
    let address = payees[0].0.clone();
    let first_did = r.did_of(&address);
    let second_did = "2612149999999".to_string();
    let mut leaves = r.leaves(&payees);
    leaves.push(Leaf {
        address: address.to_string(),
        did: second_did.clone(),
        amount: ONE,
        note_hash: HexBinary::from([6u8; 32]),
    });
    let hash = r.draft_tree(id, leaves);
    r.approve_quorum(id, &hash);
    let before = r.balance(&address);

    // Leaf 0 pays the address under its first DID; leaf 2 is skipped (other DID).
    let res = r.claim(id, &[0, 1, 2]).unwrap();
    assert_eq!(claim_result(&res).paid_count, 2);
    assert_eq!(r.balance(&address), before + ONE);

    // The ME ID on the address changes (a re-issued ID, for example); leaf 2 is retried.
    r.chain
        .dids
        .found(&address, DidRecord::active(&second_did, 1, HOME_REGION));
    assert_ne!(first_did, second_did);
    let _ = r.claim(id, &[2]);
    assert_eq!(
        r.balance(&address),
        before + ONE,
        "the same address was paid for two leaves of one round"
    );
    // Passed over: a claim of nothing else pays nothing, and the leaf stays skipped.
    assert_eq!(claim_err(&mut r, id, &[2]), ContractError::NothingToPay);
    let round = r.round(id);
    assert_eq!(
        (round.paid.u128(), round.skipped.u128(), round.processed),
        (2 * ONE, ONE, 3)
    );
    assert!(matches!(
        r.claims(id)[2].state,
        LineState::Skipped {
            reason: SkipReason::NoId
        }
    ));
    r.assert_books();

    // The pool still leaves in full at `pay_by`: the unpaid leaf's MEC goes back.
    let refund_before = r.balance(&r.refund_to.clone());
    r.at(round.pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        ONE.to_string()
    );
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + ONE);
    r.assert_books();
}

/// MR-1, a leaf never claimed before: when the address's second leaf is first
/// claimed after the ME ID changed, it is passed over while still pending, in
/// a batch with other leaves as well as alone, and the rest of the batch pays.
#[test]
fn a_pending_leaf_for_an_address_already_paid_is_passed_over() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(5 * ONE);
    let address = payees[0].0.clone();
    let second_did = "2612148888888".to_string();
    let mut leaves = r.leaves(&payees);
    leaves.push(Leaf {
        address: address.to_string(),
        did: second_did.clone(),
        amount: 2 * ONE,
        note_hash: HexBinary::from([7u8; 32]),
    });
    let hash = r.draft_tree(id, leaves);
    r.approve_quorum(id, &hash);
    let before = r.balance(&address);
    r.claim(id, &[0, 1]).unwrap();

    r.chain
        .dids
        .found(&address, DidRecord::active(&second_did, 1, HOME_REGION));
    let res = r.claim(id, &[3, 2]).unwrap();
    let result = claim_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.processed,
            result.done
        ),
        (1, 0, 3, false)
    );
    assert_eq!(tab_events(&res, "tab_line_paid").len(), 1);
    assert_eq!(only_attr(&res, "tab_line_paid", "index"), "2");
    assert!(tab_events(&res, "tab_line_skipped").is_empty());
    assert_eq!(claim_err(&mut r, id, &[3]), ContractError::NothingToPay);
    assert_eq!(r.balance(&address), before + ONE);
    let round = r.round(id);
    assert_eq!(
        (round.paid.u128(), round.skipped.u128(), round.processed),
        (3 * ONE, 0, 3)
    );
    assert_eq!(r.claims(id).len(), 3, "leaf 3 stays pending");
    r.assert_books();

    // Never processed, so no early close; at `pay_by` the pool leaves in full.
    assert!(matches!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));
    r.at(round.pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (2 * ONE).to_string()
    );
    r.assert_books();
}

// ------------------------------------------------------------------ invariants

/// Anyone may send `claim`, so someone can claim leaves before the keeper,
/// even at a moment a payee does not qualify. The outcome is the same as the
/// keeper alone: a skipped leaf is retried, a paid one is passed over, and the
/// money goes only to the leaves' own addresses.
#[test]
fn front_running_claims_change_only_who_sends_them() {
    let mut r = setup();
    let payees: Vec<(Addr, u128)> = (1..=6).map(|i| (r.payee(1), i * ONE)).collect();
    let id = r.approved_tree(21 * ONE, &payees);
    let stranger = r.chain.account("front-runner");
    let stranger_before = r.balance(&stranger);
    let befores: Vec<u128> = payees.iter().map(|(a, _)| r.balance(a)).collect();

    // The stranger claims leaves 1 and 4 while payee 4 is briefly inactive.
    let did4 = r.did_of(&payees[4].0);
    r.chain.dids.deactivate(&payees[4].0);
    let claims = vec![r.tree(id).claim(1), r.tree(id).claim(4)];
    let res = r
        .exec(
            &stranger,
            &ExecuteMsg::Claim {
                round_id: id,
                claims,
            },
            &[],
        )
        .unwrap();
    let result = claim_result(&res);
    assert_eq!((result.paid_count, result.skipped_count), (1, 1));
    assert_eq!(r.round(id).skipped.u128(), 5 * ONE);

    // Payee 4 qualifies again; the keeper's batch over every leaf goes through.
    r.chain
        .dids
        .found(&payees[4].0, DidRecord::active(&did4, 1, HOME_REGION));
    let res = r.claim(id, &(0..6).collect::<Vec<_>>()).unwrap();
    let result = claim_result(&res);
    assert_eq!(
        (result.paid_count, result.processed, result.done),
        (5, 6, true)
    );

    for (i, (address, amount)) in payees.iter().enumerate() {
        assert_eq!(r.balance(address), befores[i] + amount, "payee {i}");
    }
    assert_eq!(r.balance(&stranger), stranger_before);
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.skipped.u128()), (21 * ONE, 0));
    // Everything is paid and nothing skipped: the round closes at once with nothing left.
    let res = r.close(id).unwrap();
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "0");
    r.assert_books();
}

/// What approvers approved cannot change under them: a sealed tree cannot be
/// resealed, a new proposal drops every approval and raises the version (so an
/// approval of the old hash no longer counts), and after quorum the creator
/// can neither propose, seal nor cancel.
#[test]
fn the_root_approvers_approved_is_the_root_claims_are_checked_against() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(5 * ONE);
    let first = r.draft_tree(id, r.leaves(&payees));
    let first_root = r.round(id).root;
    r.approve(id, &r.approvers[0].clone(), &first).unwrap();

    // Sealed with one approval: no second seal, even with the same count and total.
    let other_root = HexBinary::from([9u8; 32]);
    assert!(matches!(
        contract_err(r.seal_tree(id, other_root.clone(), 3, 3 * ONE).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert_eq!(r.round(id).root, first_root);

    // A new proposal clears the approval; the old hash is no longer the split.
    let mut bigger = payees.clone();
    bigger[0].1 = 3 * ONE;
    let second = r.draft_tree(id, r.leaves(&bigger));
    assert_ne!(first, second);
    let round = r.round(id);
    assert_eq!((round.split_version, round.approvals), (2, 0));
    assert!(r.approvals(id).approvals.is_empty());
    let err = r.approve(id, &r.approvers[1].clone(), &first).unwrap_err();
    assert_eq!(contract_err(err), ContractError::SplitHashMismatch);

    r.approve_quorum(id, &second);
    let approved = r.round(id);
    let creator = r.creator.clone();
    assert!(matches!(
        contract_err(r.propose(id).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert!(matches!(
        contract_err(r.seal_tree(id, other_root, 3, ONE).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert!(matches!(
        contract_err(r.cancel(id, &creator).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert_eq!(r.round(id), approved);

    // The first version's proofs never pay; the approved version's do.
    let stale = Tree::new(id, 1, r.leaves(&payees));
    assert_eq!(
        contract_err(r.claim_inputs(id, vec![stale.claim(0)]).unwrap_err()),
        ContractError::InvalidProof { index: 0 }
    );
    r.claim(id, &[0, 1, 2]).unwrap();
    assert_eq!(r.round(id).paid.u128(), 5 * ONE);
    r.assert_books();
}

/// Leaves whose claim fails the message (a blocked module account, a DID
/// already paid at another leaf, a leaf past the sealed total) are never
/// processed: `done` stays false and there is no early close, but the pool
/// still leaves in full through `close_round` at `pay_by`.
#[test]
fn leaves_that_can_never_be_processed_still_let_the_pool_out_at_pay_by() {
    let mut r = setup();
    let payees = r.payees(3, ONE);
    let id = r.create_merkle(10 * ONE);
    let mut leaves = r.leaves(&payees);
    leaves.push(Leaf {
        address: FEE_COLLECTOR.into(),
        did: "4242".into(),
        amount: ONE,
        note_hash: HexBinary::from([4u8; 32]),
    });
    let mut again = leaves[0].clone();
    again.note_hash = HexBinary::from([5u8; 32]);
    leaves.push(again);
    // Seven MEC of leaves; the creator seals a total of 4: the fifth paid leaf would pass it.
    let extra = r.payee(1);
    leaves.extend(r.leaves(&[(extra.clone(), 2 * ONE)]));
    r.propose(id).unwrap();
    let tree = Tree::new(id, 1, leaves);
    r.seal_tree(id, tree.root_hex(), tree.count(), 4 * ONE)
        .unwrap();
    let hash = HexBinary::from(merkle::tree_split_hash(
        id,
        1,
        &tree.root,
        tree.count(),
        Uint128::new(4 * ONE),
    ));
    r.trees.insert(id, tree);
    r.approve_quorum(id, &hash);

    let res = r.claim(id, &[0, 1, 2]).unwrap();
    assert!(!claim_result(&res).done);
    assert!(matches!(
        claim_err(&mut r, id, &[3]),
        ContractError::BlockedRecipient { .. }
    ));
    assert!(matches!(
        claim_err(&mut r, id, &[4]),
        ContractError::DuplicatePayee { line: 0, .. }
    ));
    assert!(matches!(
        claim_err(&mut r, id, &[5]),
        ContractError::ClaimsExceedTotal { .. }
    ));
    let round = r.round(id);
    assert_eq!((round.processed, round.line_count), (3, 6));
    assert!(matches!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));

    let refund_before = r.balance(&r.refund_to.clone());
    r.at(round.pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (7 * ONE).to_string()
    );
    assert_eq!(r.balance(&r.refund_to.clone()), refund_before + 7 * ONE);
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

/// An over-allocated tree (approved by mistake) spends only its own round's
/// total, never another round's money held by the same contract, and skips
/// that reserve part of the total are released at close. In such a tree
/// whoever claims first decides who is paid, and one skipped leaf can hold the
/// total against every eligible leaf until `pay_by`.
#[test]
fn an_over_allocated_tree_never_touches_another_rounds_pool() {
    let mut r = setup();
    let lines_payees = r.payees(3, 2 * ONE);
    let lines_id = r.create(6 * ONE);
    let lines_hash = r.draft(lines_id, &lines_payees);
    r.approve_quorum(lines_id, &lines_hash);

    let tree_payees: Vec<(Addr, u128)> = (0..5).map(|_| (r.payee(1), 3 * ONE)).collect();
    let id = r.create_merkle(5 * ONE);
    r.propose(id).unwrap();
    let tree = Tree::new(id, 1, r.leaves(&tree_payees));
    r.seal_tree(id, tree.root_hex(), 5, 5 * ONE).unwrap();
    let hash = HexBinary::from(merkle::tree_split_hash(
        id,
        1,
        &tree.root,
        5,
        Uint128::new(5 * ONE),
    ));
    r.trees.insert(id, tree);
    r.approve_quorum(id, &hash);

    // Leaf 0 is skipped (3 of the 5 reserved), leaf 1 would pass the total.
    let did0 = r.did_of(&tree_payees[0].0);
    r.chain.dids.deactivate(&tree_payees[0].0);
    r.claim(id, &[0]).unwrap();
    for index in 1..5 {
        assert!(matches!(
            claim_err(&mut r, id, &[index]),
            ContractError::ClaimsExceedTotal { .. }
        ));
    }
    // The skipped payee qualifies again and is paid; still nothing past the total.
    r.chain
        .dids
        .found(&tree_payees[0].0, DidRecord::active(&did0, 1, HOME_REGION));
    r.claim(id, &[0]).unwrap();
    assert!(matches!(
        claim_err(&mut r, id, &[1]),
        ContractError::ClaimsExceedTotal { .. }
    ));
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.skipped.u128()), (3 * ONE, 0));
    r.assert_books();

    // The lines round still pays in full from the same contract.
    r.pay(lines_id, None).unwrap();
    for (address, _) in &lines_payees {
        assert!(r.balance(address) >= 2 * ONE);
    }
    r.assert_books();
    r.at(round.pay_by);
    r.close(id).unwrap();
    r.close(lines_id).unwrap();
    assert_eq!(r.balance(&r.addr.clone()), 0);
    r.assert_books();
}

/// A skipped leaf keeps its reason and amount until paid; skipping it again
/// with another reason never counts it twice.
#[test]
fn a_leaf_skipped_for_several_reasons_is_held_back_once() {
    let mut r = setup();
    let payees = r.payees(2, 2 * ONE);
    let id = r.approved_tree(4 * ONE, &payees);
    let payee = payees[0].0.clone();
    let did = r.did_of(&payee);
    r.chain.dids.not_found(&payee);
    r.claim(id, &[0]).unwrap();
    r.chain
        .dids
        .found(&payee, DidRecord::active(&did, 1, "elsewhere"));
    r.claim(id, &[0]).unwrap();
    r.chain.dids.deactivate(&payee);
    r.claim(id, &[0]).unwrap();
    let states = r.claims(id);
    assert_eq!(
        states[0].state,
        LineState::Skipped {
            reason: SkipReason::Inactive
        }
    );
    let round = r.round(id);
    assert_eq!(
        (round.processed, round.skipped.u128(), round.paid.u128()),
        (1, 2 * ONE, 0)
    );
    r.chain
        .dids
        .found(&payee, DidRecord::active(&did, 1, HOME_REGION));
    r.claim(id, &[0, 1]).unwrap();
    let round = r.round(id);
    assert_eq!(
        (round.processed, round.skipped.u128(), round.paid.u128()),
        (2, 0, 4 * ONE)
    );
    r.close(id).unwrap();
    r.assert_books();
}

/// The chain's JSON decoder refuses a lone UTF-16 surrogate, so the claim
/// `@tabai/shared` builds for a DID holding one cannot be sent as built (see
/// MR-3). The leaf itself hashes U+FFFD in its place, and that spelling is
/// accepted, so the leaf stays claimable by a sender who rewrites it.
#[test]
fn a_lone_surrogate_did_is_refused_in_json_but_its_replacement_is_not() {
    let msg = r#"{"claim":{"round_id":1,"claims":[{"index":0,"address":"me1a","did":"26\ud800","amount":"1","note_hash":"00","proof":[]}]}}"#;
    assert!(from_json::<ExecuteMsg>(msg.as_bytes()).is_err());
    let replaced = msg.replace("\\ud800", "\\ufffd");
    let ExecuteMsg::Claim { claims, .. } = from_json::<ExecuteMsg>(replaced.as_bytes()).unwrap()
    else {
        panic!("a claim")
    };
    assert_eq!(claims[0].did, "26\u{fffd}");
    assert!(tab_types::common::is_valid_text(&claims[0].did, 128));
}
