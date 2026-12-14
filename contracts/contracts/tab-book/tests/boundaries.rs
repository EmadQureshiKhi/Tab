//! Exact boundaries that mutation testing showed no other test pinned: which
//! settlement history keeps a counterparty, and the last second a dispute may
//! open.

mod common;

use common::*;
use cosmwasm_std::HexBinary;
use tab_book::ContractError;
use tab_testing::UMEC;
use tab_types::book::{ExecuteMsg, SettleItem, MAX_SETTLE_BATCH};
use tab_types::events::{key as k, kind};

fn remove_msg(service_id: &str) -> ExecuteMsg {
    ExecuteMsg::RemoveCounterparty {
        denom: UMEC.into(),
        service_id: service_id.into(),
    }
}

fn open_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: HexBinary::from(vec![7u8; 32]),
    }
}

/// Stops the agent's live authorisation, the last thing other than history
/// that keeps a counterparty.
fn revoke(t: &mut Book, a: &Agent) {
    t.ok(
        &a.addr,
        ExecuteMsg::RevokeAuthorisation {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        },
    );
}

#[test]
fn a_late_settlement_with_a_curated_bonded_service_does_not_keep_it() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(SETTLEMENT_WINDOW + 1);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert!(!result.settlements[0].on_time);
    revoke(&mut t, &a);
    // Curated and bonded, but late: it can never count toward the limit.
    let res = t.ok(&owner, remove_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COUNTERPARTY_REMOVED), k::SERVICE_ID),
        SERVICE
    );
}

#[test]
fn a_settlement_in_the_second_of_its_delivery_does_not_keep_it() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    // Same block time: no delivery strictly before the settlement.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert!(result.settlements[0].on_time);
    let record = t.history(DID_TWO).records[0].record.clone();
    assert_eq!(record.first_delivery_at, record.settled_at);
    revoke(&mut t, &a);
    let res = t.ok(&owner, remove_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COUNTERPARTY_REMOVED), k::SERVICE_ID),
        SERVICE
    );
}

#[test]
fn a_settlement_one_second_after_its_delivery_keeps_it() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    revoke(&mut t, &a);
    match t.err(&owner, remove_msg(SERVICE)) {
        ContractError::CounterpartyInUse { reason, .. } => assert_eq!(
            reason,
            "the history holds a settlement that counts toward the limit"
        ),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_dispute_opens_in_the_last_second_of_its_window_and_not_after() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    let dispute_by = t.deliveries(DID_TWO, SERVICE)[0].dispute_by;
    let wait = dispute_by - t.now();
    t.advance(wait);
    assert_eq!(t.now(), dispute_by);
    let res = t.ok_with(&owner, open_msg(1), &umec(PRICE));
    assert_eq!(attr(one(&res, kind::DISPUTE_OPENED), k::SEQ), "1");
    t.advance(1);
    assert_eq!(
        t.err_with(&owner, open_msg(2), &umec(PRICE)),
        ContractError::DisputeWindowClosed {
            seq: 2,
            dispute_by: t.deliveries(DID_TWO, SERVICE)[1].dispute_by,
        }
    );
    t.check_invariants();
}

#[test]
fn history_records_whether_the_service_held_a_bond() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    // The service's free Bond is gone before the second settlement.
    t.set_free(SERVICE, UMEC, 0);
    t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    let records = t.history(DID_TWO).records;
    assert!(records[0].record.bonded);
    assert!(!records[1].record.bonded);
}

#[test]
fn financing_past_the_last_delivery_names_the_first_seq_still_open() {
    let (mut t, a) = Book::ready();
    for _ in 0..3 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.set_vault();
    // The vault pays the service for what it finances in the same message.
    t.finance(DID_TWO, SERVICE, 2)
        .expect("financing through 2 succeeds");
    assert_eq!(
        t.finance(DID_TWO, SERVICE, 4)
            .expect_err("financing past the last delivery is refused")
            .downcast::<ContractError>()
            .expect("a contract error"),
        ContractError::InvalidRange {
            from_seq: 3,
            through_seq: 4,
            last_seq: 3,
        }
    );
}

#[test]
fn a_batch_of_exactly_the_maximum_settles() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for _ in 0..MAX_SETTLE_BATCH {
        t.deliver_ok(&a, SERVICE, 1);
    }
    let items: Vec<SettleItem> = (1..=MAX_SETTLE_BATCH as u64)
        .map(|seq| SettleItem {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            through_seq: seq,
        })
        .collect();
    let total = PRICE * MAX_SETTLE_BATCH as u128;
    let res = t.ok_with(&owner, ExecuteMsg::SettleBatch { items }, &umec(total));
    assert_eq!(events_of(&res, kind::SETTLED).len(), MAX_SETTLE_BATCH);
    t.check_invariants();
}
