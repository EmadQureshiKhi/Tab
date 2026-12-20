//! Disputes: escrow, the cap, every stage, every deadline and each terminal state.

mod common;

use common::*;
use cosmwasm_std::{coin, HexBinary, Uint128};
use cw_utils::PaymentError;
use tab_book::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, UMEC};
use tab_types::book::{
    DeliveryState, DisputeResolver, DisputeStatus, DisputesResponse, ExecuteMsg, QueryMsg,
    ServiceStatsResponse,
};
use tab_types::events::{key as k, kind};

fn hash(byte: u8) -> HexBinary {
    HexBinary::from([byte; 32])
}

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

fn open_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: hash(7),
    }
}

fn accept_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::AcceptDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
    }
}

fn contest_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::ContestDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: hash(9),
    }
}

fn escalate_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::EscalateDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
    }
}

fn rule_msg(seq: u64, for_owner: bool) -> ExecuteMsg {
    ExecuteMsg::RuleDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
        for_owner,
    }
}

fn expire_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::ResolveExpired {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
    }
}

/// The standard person with `n` deliveries of one call each.
fn with_deliveries(n: u64) -> (Book, Agent) {
    let (mut t, a) = Book::ready();
    let mut nonce = 1;
    let mut left = n;
    while left > 0 {
        let batch = left.min(50);
        let items = (0..batch)
            .map(|i| t.item(&a, SERVICE, 1, PRICE, nonce + i))
            .collect();
        let (_, result) = t.record(items);
        assert!(result.rejected.is_empty());
        nonce += batch;
        left -= batch;
    }
    (t, a)
}

fn open(t: &mut Book, seq: u64) -> cw_multi_test::AppResponse {
    let owner = t.owner_two();
    t.ok_with(&owner, open_msg(seq), &umec(PRICE))
}

fn stats(t: &Book) -> ServiceStatsResponse {
    t.query(&QueryMsg::ServiceStats {
        service_id: SERVICE.into(),
    })
}

// ------------------------------------------------------------------ open_dispute

#[test]
fn open_dispute_escrows_the_amount_and_takes_it_out_of_open_and_due() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    // Disputing never reads ME ID.
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    t.chain.dids.reset_reads();
    let before = t.balance(&owner);
    let res = open(&mut t, 3);
    assert_eq!(t.chain.dids.reads(), 0);
    assert_eq!(before - t.balance(&owner), PRICE);
    let deadline = t.now() + RESPONSE_WINDOW;
    let e = one(&res, kind::DISPUTE_OPENED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(e, k::DENOM), UMEC);
    assert_eq!(attr(e, k::SEQ), "3");
    assert_eq!(attr(e, k::AMOUNT), PRICE.to_string());
    assert_eq!(attr(e, k::REASON_HASH), hash(7).to_hex());
    assert_eq!(attr(e, k::DEADLINE), deadline.to_string());

    assert_eq!(t.escrow(UMEC), PRICE);
    assert_eq!(t.balance(&t.book.clone()), PRICE);
    let d = t.dispute(DID_TWO, SERVICE, 3);
    assert_eq!(d.status, DisputeStatus::Open);
    assert_eq!(d.amount.u128(), PRICE);
    assert_eq!(d.deadline, deadline);
    assert_eq!(d.opened_at, t.now());
    assert!(!d.financed);
    assert_eq!(d.resolved_by, None);
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[2].state,
        DeliveryState::Disputed
    );
    assert_eq!(t.tab(DID_TWO, SERVICE).open.u128(), 9 * PRICE);
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    assert_eq!(t.headroom(DID_TWO).open.u128(), 9 * PRICE);
    let due = t.due(DID_TWO, SERVICE, 10);
    assert_eq!(
        (due.total.u128(), due.disputed.u128(), due.due.u128()),
        (10 * PRICE, PRICE, 9 * PRICE)
    );
    assert_eq!(stats(&t).open_disputes, 1);
    t.check_invariants();
}

#[test]
fn open_dispute_refusals() {
    let (mut t, a) = with_deliveries(10);
    let owner = t.owner_two();
    t.chain.fund(&a.addr, MEC, UMEC);
    assert!(matches!(
        t.err_with(&a.addr, open_msg(1), &umec(PRICE)),
        ContractError::Unauthorized { .. }
    ));
    let stranger = t.chain.people.level_two_b.clone();
    assert!(matches!(
        t.err_with(&stranger, open_msg(1), &umec(PRICE)),
        ContractError::Unauthorized { .. }
    ));
    let mut bad = open_msg(1);
    if let ExecuteMsg::OpenDispute { reason_hash, .. } = &mut bad {
        *reason_hash = HexBinary::from([1u8; 31]);
    }
    assert_eq!(
        t.err_with(&owner, bad, &umec(PRICE)),
        ContractError::InvalidHash {}
    );
    assert_eq!(
        t.err_with(&owner, open_msg(1), &umec(PRICE - 1)),
        ContractError::FundsMismatch {
            denom: UMEC.into(),
            expected: Uint128::new(PRICE),
            got: Uint128::new(PRICE - 1)
        }
    );
    assert_eq!(
        t.err(&owner, open_msg(1)),
        ContractError::FundsMismatch {
            denom: UMEC.into(),
            expected: Uint128::new(PRICE),
            got: Uint128::zero()
        }
    );
    t.chain.fund(&owner, MEC, "uusdt");
    assert!(matches!(
        t.err_with(&owner, open_msg(1), &[coin(PRICE, "uusdt")]),
        ContractError::Payment(PaymentError::MissingDenom(_))
    ));
    assert_eq!(
        t.err_with(&owner, open_msg(0), &umec(PRICE)),
        ContractError::DeliveryUnknown { seq: 0 }
    );
    assert_eq!(
        t.err_with(&owner, open_msg(11), &umec(PRICE)),
        ContractError::DeliveryUnknown { seq: 11 }
    );
    assert!(matches!(
        t.err_with(
            &owner,
            ExecuteMsg::OpenDispute {
                did: "404".into(),
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                seq: 1,
                reason_hash: hash(1),
            },
            &umec(PRICE)
        ),
        ContractError::OwnerUnknown { .. }
    ));
    assert!(matches!(
        t.err_with(
            &owner,
            ExecuteMsg::OpenDispute {
                did: DID_TWO.into(),
                service_id: SERVICE_B.into(),
                denom: UMEC.into(),
                seq: 1,
                reason_hash: hash(1),
            },
            &umec(PRICE)
        ),
        ContractError::TabUnknown { .. }
    ));
    open(&mut t, 1);
    assert_eq!(
        t.err_with(&owner, open_msg(1), &umec(PRICE)),
        ContractError::DisputeExists { seq: 1 }
    );
    t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    assert_eq!(
        t.err_with(&owner, open_msg(2), &umec(PRICE)),
        ContractError::DeliverySettled { seq: 2 }
    );
    let dispute_by = t.deliveries(DID_TWO, SERVICE)[2].dispute_by;
    t.advance(DISPUTE_WINDOW + 1);
    assert_eq!(
        t.err_with(&owner, open_msg(3), &umec(PRICE)),
        ContractError::DisputeWindowClosed { seq: 3, dispute_by }
    );
}

/// A delivery partly paid from (legacy) prepaid credit is disputed for its
/// cash part only; a refund returns the cash and gives the credit part back
/// as credit.
#[test]
fn a_delivery_partly_paid_from_credit_is_disputed_for_its_cash_part() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, PRICE);
    t.deliver_ok(&a, SERVICE, 3);
    assert_eq!(t.deliveries(DID_TWO, SERVICE)[1].from_prepaid.u128(), PRICE);
    assert_eq!(
        t.err_with(&owner, open_msg(2), &umec(3 * PRICE)),
        ContractError::FundsMismatch {
            denom: UMEC.into(),
            expected: Uint128::new(2 * PRICE),
            got: Uint128::new(3 * PRICE),
        }
    );
    let before = t.balance(&owner);
    let res = t.ok_with(&owner, open_msg(2), &umec(2 * PRICE));
    let e = one(&res, kind::DISPUTE_OPENED);
    assert_eq!(attr(e, k::AMOUNT), (2 * PRICE).to_string());
    assert_eq!(attr(e, k::CREDIT), PRICE.to_string());
    let d = t.dispute(DID_TWO, SERVICE, 2);
    assert_eq!((d.amount.u128(), d.credit.u128()), (2 * PRICE, PRICE));
    assert_eq!(t.balance(&t.book.clone()), 2 * PRICE);
    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.open.u128(), tab.prepaid.u128()), (0, 0));
    assert_eq!(t.due(DID_TWO, SERVICE, 2).due.u128(), 0);
    t.check_invariants();

    let operator = t.operator.clone();
    t.ok(&operator, accept_msg(2));
    assert_eq!(t.balance(&owner), before, "the cash part came back");
    assert_eq!(t.balance(&t.book.clone()), 0);
    assert_eq!(
        t.tab(DID_TWO, SERVICE).prepaid.u128(),
        PRICE,
        "the credit part is credit again"
    );
    // Nothing is due for the refunded delivery; the credit pays the next call.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 2, 0);
    assert_eq!(result.settlements[0].due.u128(), 0);
    t.deliver_ok(&a, SERVICE, 1);
    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.open.u128(), tab.prepaid.u128()), (0, 0));
    t.check_invariants();
}

/// A delivery paid entirely from credit escrows nothing; a release leaves
/// the credit spent, a refund returns it.
#[test]
fn a_delivery_paid_entirely_from_credit_is_disputed_with_no_escrow() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let operator = t.operator.clone();
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 2 * PRICE);
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    assert!(matches!(
        t.err_with(&owner, open_msg(2), &umec(1)),
        ContractError::FundsMismatch { .. }
    ));
    let res = t.ok(&owner, open_msg(2));
    assert_eq!(attr(one(&res, kind::DISPUTE_OPENED), k::AMOUNT), "0");
    assert_eq!(
        attr(one(&res, kind::DISPUTE_OPENED), k::CREDIT),
        PRICE.to_string()
    );
    t.ok(&owner, open_msg(3));
    assert_eq!(t.balance(&t.book.clone()), 0);

    // Refunded: the credit returns.
    t.ok(&operator, accept_msg(3));
    assert_eq!(
        t.dispute(DID_TWO, SERVICE, 3).status,
        DisputeStatus::Refunded
    );
    assert_eq!(t.tab(DID_TWO, SERVICE).prepaid.u128(), PRICE);
    // Released to the service: the credit stays spent and no coin moves.
    let collection = t.collection.clone();
    let paid_before = t.balance(&collection);
    t.ok(&operator, contest_msg(2));
    t.advance(ESCALATION_WINDOW + 1);
    t.ok(&operator, expire_msg(2));
    assert_eq!(t.dispute(DID_TWO, SERVICE, 2).status, DisputeStatus::Upheld);
    assert_eq!(t.balance(&collection), paid_before);
    assert_eq!(t.tab(DID_TWO, SERVICE).prepaid.u128(), PRICE);
    t.check_invariants();
}

#[test]
fn the_cap_is_a_share_of_the_unsettled_value() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    // 20% of 10 calls: two disputes of one call each.
    open(&mut t, 3);
    open(&mut t, 7);
    assert_eq!(
        t.err_with(&owner, open_msg(8), &umec(PRICE)),
        ContractError::DisputeCapExceeded {
            disputed: Uint128::new(3 * PRICE),
            unsettled: Uint128::new(10 * PRICE),
            cap_bps: 2_000
        }
    );
    // Settling 1 to 5 leaves 6 to 10 unsettled, with one dispute in it: full.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 5, 4 * PRICE);
    assert_eq!(result.settlements[0].due.u128(), 4 * PRICE);
    assert_eq!(
        t.err_with(&owner, open_msg(8), &umec(PRICE)),
        ContractError::DisputeCapExceeded {
            disputed: Uint128::new(2 * PRICE),
            unsettled: Uint128::new(5 * PRICE),
            cap_bps: 2_000
        }
    );
    t.check_invariants();
}

#[test]
fn at_most_sixteen_open_disputes_per_tab() {
    let (mut t, _) = with_deliveries(100);
    let owner = t.owner_two();
    for seq in 1..=16 {
        open(&mut t, seq);
    }
    assert_eq!(
        t.err_with(&owner, open_msg(17), &umec(PRICE)),
        ContractError::TooManyOpenDisputes { max: 16 }
    );
    let operator = t.operator.clone();
    t.ok(&operator, accept_msg(1));
    open(&mut t, 17);
    assert_eq!(t.escrow(UMEC), 16 * PRICE);
    t.check_invariants();
}

// ------------------------------------------------------------------ the service answers

#[test]
fn accept_refunds_the_owner_and_counts_a_lost_dispute() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    open(&mut t, 2);
    open(&mut t, 4);
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(&stranger, accept_msg(2)),
        ContractError::Unauthorized { .. }
    ));
    assert_eq!(
        t.err(&t.operator.clone(), accept_msg(5)),
        ContractError::DisputeUnknown { seq: 5 }
    );

    let before = t.balance(&owner);
    let operator = t.operator.clone();
    let res = t.ok(&operator, accept_msg(2));
    assert_eq!(t.balance(&owner) - before, PRICE);
    let e = one(&res, kind::DISPUTE_ACCEPTED);
    assert_eq!(attr(e, k::SEQ), "2");
    assert_eq!(attr(e, k::AMOUNT), PRICE.to_string());
    let d = t.dispute(DID_TWO, SERVICE, 2);
    assert_eq!(d.status, DisputeStatus::Refunded);
    assert_eq!(d.resolved_by, Some(DisputeResolver::Service));
    assert_eq!(d.resolved_at, Some(t.now()));
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[1].state,
        DeliveryState::Refunded
    );
    // The service's owner may answer too.
    let service_owner = t.service_owner.clone();
    t.ok(&service_owner, accept_msg(4));
    let s = stats(&t);
    assert_eq!(
        (s.lost_disputes, s.upheld_disputes, s.open_disputes),
        (2, 0, 0)
    );
    assert_eq!(t.escrow(UMEC), 0);
    assert_eq!(
        t.err(&operator, accept_msg(2)),
        ContractError::DisputeStatus {
            status: "refunded".into(),
            expected: "open".into()
        }
    );
    t.check_invariants();
}

#[test]
fn the_service_answers_only_within_the_response_window() {
    let (mut t, _) = with_deliveries(10);
    open(&mut t, 1);
    let deadline = t.now() + RESPONSE_WINDOW;
    t.advance(RESPONSE_WINDOW + 1);
    let operator = t.operator.clone();
    assert_eq!(
        t.err(&operator, accept_msg(1)),
        ContractError::DisputeDeadlinePassed { deadline }
    );
    assert_eq!(
        t.err(&operator, contest_msg(1)),
        ContractError::DisputeDeadlinePassed { deadline }
    );
}

#[test]
fn contest_escalate_and_rule_for_the_owner() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    open(&mut t, 5);
    let operator = t.operator.clone();
    let res = t.ok(&operator, contest_msg(5));
    let escalate_by = t.now() + ESCALATION_WINDOW;
    let e = one(&res, kind::DISPUTE_CONTESTED);
    assert_eq!(attr(e, k::REASON_HASH), hash(9).to_hex());
    assert_eq!(attr(e, k::DEADLINE), escalate_by.to_string());
    let d = t.dispute(DID_TWO, SERVICE, 5);
    assert_eq!(d.status, DisputeStatus::Contested);
    assert_eq!(d.contest_hash, Some(hash(9)));
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[4].state,
        DeliveryState::Contested
    );

    t.advance(ESCALATION_WINDOW);
    let res = t.ok(&owner, escalate_msg(5));
    let rule_by = t.now() + RULING_WINDOW;
    assert_eq!(
        attr(one(&res, kind::DISPUTE_ESCALATED), k::DEADLINE),
        rule_by.to_string()
    );
    assert_eq!(
        t.dispute(DID_TWO, SERVICE, 5).status,
        DisputeStatus::Escalated
    );
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[4].state,
        DeliveryState::Escalated
    );

    let curation = t.curation.clone();
    let before = t.balance(&owner);
    let res = t.ok(&curation, rule_msg(5, true));
    let e = one(&res, kind::DISPUTE_RULED);
    assert_eq!(attr(e, k::FOR_OWNER), "true");
    assert_eq!(attr(e, k::AMOUNT), PRICE.to_string());
    assert_eq!(attr(e, k::TO), owner.as_str());
    assert_eq!(t.balance(&owner) - before, PRICE);
    let d = t.dispute(DID_TWO, SERVICE, 5);
    assert_eq!(d.status, DisputeStatus::Refunded);
    assert_eq!(d.resolved_by, Some(DisputeResolver::Curation));
    assert_eq!(stats(&t).lost_disputes, 1);
    t.check_invariants();
}

#[test]
fn rule_for_the_service_releases_the_escrow_minus_the_fee() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    open(&mut t, 5);
    let operator = t.operator.clone();
    t.ok(&operator, contest_msg(5));
    t.ok(&owner, escalate_msg(5));
    let curation = t.curation.clone();
    let collection = t.collection.clone();
    let treasury = t.treasury.clone();
    let before = (t.balance(&collection), t.balance(&treasury));
    let res = t.ok(&curation, rule_msg(5, false));
    let e = one(&res, kind::DISPUTE_RULED);
    assert_eq!(attr(e, k::FOR_OWNER), "false");
    assert_eq!(attr(e, k::TO), collection.as_str());
    assert_eq!(t.balance(&collection) - before.0, PRICE - fee(PRICE));
    assert_eq!(t.balance(&treasury) - before.1, fee(PRICE));
    assert_eq!(t.dispute(DID_TWO, SERVICE, 5).status, DisputeStatus::Upheld);
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[4].state,
        DeliveryState::Upheld
    );
    let s = stats(&t);
    assert_eq!(
        (s.lost_disputes, s.upheld_disputes, s.open_disputes),
        (0, 1, 0)
    );
    // An upheld delivery stays out of `due`: the escrow paid it.
    let due = t.due(DID_TWO, SERVICE, 10);
    assert_eq!((due.disputed.u128(), due.due.u128()), (PRICE, 9 * PRICE));
    t.settle(&owner, DID_TWO, SERVICE, 10, 9 * PRICE);
    t.check_invariants();
}

#[test]
fn stage_refusals() {
    let (mut t, a) = with_deliveries(10);
    let owner = t.owner_two();
    open(&mut t, 1);
    let operator = t.operator.clone();
    let curation = t.curation.clone();
    let stranger = t.chain.account("stranger");
    // Contest: the service only, a 32-byte hash, while open.
    assert!(matches!(
        t.err(&stranger, contest_msg(1)),
        ContractError::Unauthorized { .. }
    ));
    let mut bad = contest_msg(1);
    if let ExecuteMsg::ContestDispute { reason_hash, .. } = &mut bad {
        *reason_hash = HexBinary::from(vec![1u8; 33]);
    }
    assert_eq!(t.err(&operator, bad), ContractError::InvalidHash {});
    // Escalate and rule need the right stage.
    assert_eq!(
        t.err(&owner, escalate_msg(1)),
        ContractError::DisputeStatus {
            status: "open".into(),
            expected: "contested".into()
        }
    );
    assert_eq!(
        t.err(&curation, rule_msg(1, true)),
        ContractError::DisputeStatus {
            status: "open".into(),
            expected: "escalated".into()
        }
    );
    t.ok(&operator, contest_msg(1));
    assert!(matches!(
        t.err(&operator, contest_msg(1)),
        ContractError::DisputeStatus { .. }
    ));
    // Only the owner's main address escalates, within the window.
    assert!(matches!(
        t.err(&a.addr, escalate_msg(1)),
        ContractError::Unauthorized { .. }
    ));
    assert!(matches!(
        t.err(&operator, escalate_msg(1)),
        ContractError::Unauthorized { .. }
    ));
    let deadline = t.now() + ESCALATION_WINDOW;
    t.advance(ESCALATION_WINDOW + 1);
    assert_eq!(
        t.err(&owner, escalate_msg(1)),
        ContractError::DisputeDeadlinePassed { deadline }
    );
    // A second dispute reaches curation; only curation rules, within the window.
    open(&mut t, 2);
    t.ok(&operator, contest_msg(2));
    let escalate2 = ExecuteMsg::EscalateDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq: 2,
    };
    t.ok(&owner, escalate2);
    assert!(matches!(
        t.err(&operator, rule_msg(2, false)),
        ContractError::Unauthorized { .. }
    ));
    assert!(matches!(
        t.err(&owner, rule_msg(2, true)),
        ContractError::Unauthorized { .. }
    ));
    let deadline = t.now() + RULING_WINDOW;
    t.advance(RULING_WINDOW + 1);
    assert_eq!(
        t.err(&curation, rule_msg(2, true)),
        ContractError::DisputeDeadlinePassed { deadline }
    );
    t.chain.fund(&operator, MEC, UMEC);
    assert_eq!(
        t.err_with(&operator, accept_msg(2), &umec(1)),
        ContractError::Payment(PaymentError::NonPayable {})
    );
}

// ------------------------------------------------------------------ deadlines

#[test]
fn silence_favours_the_payer() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let keeper = t.chain.account("keeper");
    let collection = t.collection.clone();
    open(&mut t, 1); // the service stays silent
    open(&mut t, 2); // the owner stays silent after a contest
    t.ok(&operator, contest_msg(2));
    assert_eq!(
        t.err(&keeper, expire_msg(1)),
        ContractError::DisputeNotExpired {
            deadline: t.now() + RESPONSE_WINDOW
        }
    );
    t.advance(RESPONSE_WINDOW + 1);
    let before = t.balance(&owner);
    let res = t.ok(&keeper, expire_msg(1));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "refunded");
    assert_eq!(attr(e, k::TO), owner.as_str());
    assert_eq!(attr(e, k::AMOUNT), PRICE.to_string());
    assert_eq!(t.balance(&owner) - before, PRICE);
    let d = t.dispute(DID_TWO, SERVICE, 1);
    assert_eq!(d.status, DisputeStatus::Refunded);
    assert_eq!(d.resolved_by, Some(DisputeResolver::Deadline));

    let before = t.balance(&collection);
    let res = t.ok(&keeper, expire_msg(2));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "upheld");
    assert_eq!(attr(e, k::TO), collection.as_str());
    assert_eq!(t.balance(&collection) - before, PRICE - fee(PRICE));
    assert_eq!(t.dispute(DID_TWO, SERVICE, 2).status, DisputeStatus::Upheld);

    // Curation stays silent after an escalation.
    let (mut t, _) = with_deliveries(10);
    open(&mut t, 3);
    let operator = t.operator.clone();
    let owner = t.owner_two();
    t.ok(&operator, contest_msg(3));
    t.ok(&owner, escalate_msg(3));
    t.advance(RULING_WINDOW);
    assert!(matches!(
        t.err(&keeper, expire_msg(3)),
        ContractError::DisputeNotExpired { .. }
    ));
    t.advance(1);
    let res = t.ok(&keeper, expire_msg(3));
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), k::OUTCOME),
        "refunded"
    );
    assert_eq!(
        t.err(&keeper, expire_msg(3)),
        ContractError::DisputeStatus {
            status: "refunded".into(),
            expected: "open, contested or escalated".into()
        }
    );
    assert_eq!(
        t.err(&keeper, expire_msg(4)),
        ContractError::DisputeUnknown { seq: 4 }
    );
    t.check_invariants();
}

#[test]
fn a_dispute_reaches_each_terminal_state() {
    let (mut t, _) = with_deliveries(100);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let curation = t.curation.clone();
    let keeper = t.chain.account("keeper");
    for seq in 1..=6 {
        open(&mut t, seq);
    }
    t.ok(&operator, accept_msg(1)); // refunded by the service
    for seq in 2..=6 {
        t.ok(&operator, contest_msg(seq));
    }
    for seq in [2, 3, 5] {
        t.ok(&owner, escalate_msg(seq));
    }
    t.ok(&curation, rule_msg(2, true)); // refunded by curation
    t.ok(&curation, rule_msg(3, false)); // upheld by curation
    t.advance(ESCALATION_WINDOW + 1);
    t.ok(&keeper, expire_msg(4)); // upheld: the owner was silent
    t.advance(RULING_WINDOW);
    t.ok(&keeper, expire_msg(5)); // refunded: curation was silent
    t.ok(&keeper, expire_msg(6)); // upheld: the owner was silent

    let all: DisputesResponse = t.query(&QueryMsg::Disputes {
        did: DID_TWO.into(),
        start_after: None,
        limit: None,
    });
    let outcomes: Vec<(u64, DisputeStatus, Option<DisputeResolver>)> = all
        .disputes
        .iter()
        .map(|d| (d.seq, d.status.clone(), d.resolved_by.clone()))
        .collect();
    use DisputeResolver::*;
    use DisputeStatus::*;
    assert_eq!(
        outcomes,
        vec![
            (1, Refunded, Some(Service)),
            (2, Refunded, Some(Curation)),
            (3, Upheld, Some(Curation)),
            (4, Upheld, Some(Deadline)),
            (5, Refunded, Some(Deadline)),
            (6, Upheld, Some(Deadline)),
        ]
    );
    let s = stats(&t);
    assert_eq!(
        (s.lost_disputes, s.upheld_disputes, s.open_disputes),
        (3, 3, 0)
    );
    assert_eq!(t.escrow(UMEC), 0);
    assert_eq!(t.balance(&t.book.clone()), 0);
    assert!(t.tab(DID_TWO, SERVICE).open.u128() == 94 * PRICE);
    t.check_invariants();
}

// ------------------------------------------------------------------ with settlement and the vault

#[test]
fn the_rest_of_a_tab_settles_past_an_open_dispute() {
    let (mut t, _) = with_deliveries(5);
    let owner = t.owner_two();
    open(&mut t, 2);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 5, 4 * PRICE);
    let s = &result.settlements[0];
    assert_eq!(s.due.u128(), 4 * PRICE);
    assert!(s.on_time);
    assert_eq!(t.tab(DID_TWO, SERVICE).open.u128(), 0);
    // The dispute resolves on its own afterwards.
    let operator = t.operator.clone();
    t.ok(&operator, accept_msg(2));
    assert_eq!(t.escrow(UMEC), 0);
    t.check_invariants();
}

#[test]
fn a_disputed_delivery_never_starts_the_delinquency_clock() {
    let (mut t, _) = with_deliveries(5);
    open(&mut t, 1);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    assert_eq!(
        t.err(
            &keeper,
            ExecuteMsg::MarkDelinquent {
                did: DID_TWO.into(),
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                seq: 1
            }
        ),
        ContractError::DeliveryNotOpen { seq: 1 }
    );
    // The undisputed delivery runs the clock as normal.
    t.ok(
        &keeper,
        ExecuteMsg::MarkDelinquent {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 2,
        },
    );
}

#[test]
fn on_time_looks_at_the_oldest_undisputed_delivery() {
    let (mut t, a) = with_deliveries(1);
    let owner = t.owner_two();
    t.advance(DISPUTE_WINDOW - 10);
    for _ in 0..4 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    open(&mut t, 1);
    // Delivery 1 is now past its window but disputed; 2 to 5 are fresh.
    t.advance(SETTLEMENT_WINDOW - DISPUTE_WINDOW + 20);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 5, 4 * PRICE);
    assert!(result.settlements[0].on_time);
}

#[test]
fn releasing_a_financed_delivery_pays_the_vault_in_full() {
    let (mut t, _) = with_deliveries(10);
    let owner = t.owner_two();
    t.set_vault();
    let vault = t.vault.clone();
    t.ok(
        &vault,
        ExecuteMsg::SetFinanced {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            through_seq: 3,
        },
    );
    open(&mut t, 1);
    open(&mut t, 10);
    assert!(t.dispute(DID_TWO, SERVICE, 1).financed);
    assert!(!t.dispute(DID_TWO, SERVICE, 10).financed);
    // A disputed financed delivery is out of the vault's share of `due`.
    assert_eq!(t.due(DID_TWO, SERVICE, 10).financed.u128(), 2 * PRICE);
    let operator = t.operator.clone();
    t.ok(&operator, contest_msg(1));
    t.advance(ESCALATION_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    let res = t.ok(&keeper, expire_msg(1));
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), k::TO),
        vault.as_str()
    );
    assert_eq!(t.vault_received(DID_TWO, SERVICE, UMEC), PRICE);
    let calls = t.vault_calls();
    assert_eq!((calls[0].through_seq, calls[0].amount.u128()), (1, PRICE));
    // Settling the rest pays the vault its other two financed deliveries.
    t.settle(&owner, DID_TWO, SERVICE, 10, 8 * PRICE);
    assert_eq!(t.vault_received(DID_TWO, SERVICE, UMEC), 3 * PRICE);
    t.check_invariants();
}

#[test]
fn disputes_query_pages_by_key() {
    let (mut t, _) = with_deliveries(20);
    for seq in [2, 4, 6] {
        open(&mut t, seq);
    }
    let page: DisputesResponse = t.query(&QueryMsg::Disputes {
        did: DID_TWO.into(),
        start_after: None,
        limit: Some(2),
    });
    assert_eq!(
        page.disputes.iter().map(|d| d.seq).collect::<Vec<_>>(),
        vec![2, 4]
    );
    let page: DisputesResponse = t.query(&QueryMsg::Disputes {
        did: DID_TWO.into(),
        start_after: Some(tab_types::book::DisputeKey {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 4,
        }),
        limit: None,
    });
    assert_eq!(
        page.disputes.iter().map(|d| d.seq).collect::<Vec<_>>(),
        vec![6]
    );
    assert!(t
        .query_err(&QueryMsg::Dispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 3
        })
        .contains("no dispute"));
}

// ------------------------------------------------------------------ curation as a multisig

#[test]
fn curation_as_a_two_of_three_multisig_rules_a_dispute() {
    use cosmwasm_std::{to_json_binary, CosmosMsg, WasmMsg};
    use cw3::Vote;
    use cw3_fixed_multisig::msg::{ExecuteMsg as Multisig, InstantiateMsg as MultisigInit, Voter};
    use cw_multi_test::{ContractWrapper, Executor};
    use cw_utils::{Duration, Threshold};

    // The registry names a 2-of-3 multisig of stewards as curation.
    let mut t = Book::new();
    let stewards: Vec<_> = (0..3)
        .map(|i| t.chain.account(&format!("steward {i}")))
        .collect();
    let code = t
        .chain
        .app
        .store_code(Box::new(ContractWrapper::new_with_empty(
            cw3_fixed_multisig::contract::execute,
            cw3_fixed_multisig::contract::instantiate,
            cw3_fixed_multisig::contract::query,
        )));
    let deployer = t.chain.account("deployer");
    let multisig = t
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &MultisigInit {
                voters: stewards
                    .iter()
                    .map(|s| Voter {
                        addr: s.to_string(),
                        weight: 1,
                    })
                    .collect(),
                threshold: Threshold::AbsoluteCount { weight: 2 },
                max_voting_period: Duration::Time(3_600),
            },
            &[],
            "curation",
            None,
        )
        .unwrap();
    t.control_registry(common::doubles::RegistryControl::SetCuration {
        curation: multisig.to_string(),
    });
    let former = t.curation.clone();
    t.curation = multisig.clone();

    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    t.add_agent(&owner, &a, 100 * MEC);
    t.authorise(&a, SERVICE, 100 * MEC);
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    open(&mut t, 1);
    let operator = t.operator.clone();
    t.ok(&operator, contest_msg(1));
    t.ok(&owner, escalate_msg(1));

    // One steward alone is not curation, nor is the curation the registry replaced.
    assert!(matches!(
        t.err(&stewards[0], rule_msg(1, true)),
        ContractError::Unauthorized { .. }
    ));
    assert!(matches!(
        t.err(&former, rule_msg(1, true)),
        ContractError::Unauthorized { .. }
    ));
    // A proposal with two votes rules.
    let rule = CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: t.book.to_string(),
        msg: to_json_binary(&rule_msg(1, true)).unwrap(),
        funds: vec![],
    });
    t.chain
        .app
        .execute_contract(
            stewards[0].clone(),
            multisig.clone(),
            &Multisig::Propose {
                title: "refund delivery 1".into(),
                description: "the service did not deliver".into(),
                msgs: vec![rule],
                latest: None,
            },
            &[],
        )
        .unwrap();
    t.chain
        .app
        .execute_contract(
            stewards[1].clone(),
            multisig.clone(),
            &Multisig::Vote {
                proposal_id: 1,
                vote: Vote::Yes,
            },
            &[],
        )
        .unwrap();
    let before = t.balance(&owner);
    let res = t
        .chain
        .app
        .execute_contract(
            stewards[2].clone(),
            multisig,
            &Multisig::Execute { proposal_id: 1 },
            &[],
        )
        .unwrap();
    check_events(&res);
    let e = one(&res, kind::DISPUTE_RULED);
    assert_eq!(attr(e, k::FOR_OWNER), "true");
    assert_eq!(attr(e, k::TO), owner.as_str());
    assert_eq!(t.balance(&owner) - before, PRICE);
    let d = t.dispute(DID_TWO, SERVICE, 1);
    assert_eq!(d.status, DisputeStatus::Refunded);
    assert_eq!(d.resolved_by, Some(DisputeResolver::Curation));
    t.check_invariants();
}
