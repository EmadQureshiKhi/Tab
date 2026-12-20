//! Settlement, prepay, delinquency, the limit cache and the vault hooks.

mod common;

use common::*;
use cosmwasm_std::{coin, Addr, Uint128};
use cw_utils::PaymentError;
use tab_book::state::{HISTORY, HISTORY_COUNT, LIMIT_CACHE};
use tab_book::ContractError;
use tab_limit::SettlementRecord;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, UMEC};
use tab_types::book::{ExecuteMsg, HistoryResponse, QueryMsg, SettleItem, SettleResult};
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};
use tab_types::registry::{CollectionInfo, ServiceTier};

use common::doubles::RegistryControl;

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

fn settle_msg(did: &str, service_id: &str, through_seq: u64) -> ExecuteMsg {
    ExecuteMsg::Settle {
        did: did.to_string(),
        service_id: service_id.to_string(),
        denom: UMEC.to_string(),
        through_seq,
    }
}

// ------------------------------------------------------------------ settle

#[test]
fn settle_pays_the_service_and_the_treasury_and_records_history() {
    let (mut t, a) = Book::ready();
    let first_at = t.now();
    for _ in 0..3 {
        t.deliver_ok(&a, SERVICE, 2);
    }
    t.advance(60);
    let payer = t.chain.account("a friend");
    t.chain.fund(&payer, MEC, UMEC);
    let due = 6 * PRICE;
    let before = (
        t.balance(&t.collection.clone()),
        t.balance(&t.treasury.clone()),
    );
    let (res, result) = t.settle(&payer, DID_TWO, SERVICE, 3, due);

    assert_eq!(t.balance(&t.collection.clone()) - before.0, due - fee(due));
    assert_eq!(t.balance(&t.treasury.clone()) - before.1, fee(due));
    assert_eq!(t.balance(&t.book.clone()), 0);
    assert_eq!(t.balance(&payer), MEC - due);

    let s = &result.settlements[0];
    assert_eq!((s.from_seq, s.through_seq), (1, 3));
    assert_eq!(s.due.u128(), due);
    assert_eq!(s.to_service.u128(), due - fee(due));
    assert_eq!(s.fee.u128(), fee(due));
    assert_eq!((s.to_vault.u128(), s.to_prepaid.u128()), (0, 0));
    assert!(s.on_time);

    let e = one(&res, kind::SETTLED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::FROM_SEQ), "1");
    assert_eq!(attr(e, k::THROUGH_SEQ), "3");
    assert_eq!(attr(e, k::DUE), due.to_string());
    assert_eq!(attr(e, k::TO_SERVICE), (due - fee(due)).to_string());
    assert_eq!(attr(e, k::FEE), fee(due).to_string());
    assert_eq!(attr(e, k::TO_VAULT), "0");
    assert_eq!(attr(e, k::TO_PREPAID), "0");
    assert_eq!(attr(e, k::ON_TIME), "true");
    assert_eq!(attr(e, k::PAYER), payer.as_str());
    let refreshed = one(&res, kind::LIMIT_REFRESHED);
    assert_eq!(attr(refreshed, k::TIER), "credit");

    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.settled_seq, tab.open.u128()), (3, 0));
    assert!(t.deliveries(DID_TWO, SERVICE).iter().all(|d| d.settled));
    assert_eq!(t.headroom(DID_TWO).open.u128(), 0);

    let history = t.history(DID_TWO);
    assert_eq!(history.records.len(), 1);
    let record = &history.records[0].record;
    assert_eq!(
        record,
        &SettlementRecord {
            service_id: SERVICE.into(),
            owner_did: Some(service_owner_did(SERVICE)),
            denom: UMEC.into(),
            amount: Uint128::new(due),
            settled_at: t.now(),
            first_delivery_at: first_at,
            curated: true,
            bonded: true,
            on_time: true,
        }
    );
    t.check_invariants();
}

#[test]
fn settle_in_parts_by_anyone_without_reading_me_id() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for units in [1, 2, 3] {
        t.deliver_ok(&a, SERVICE, units);
    }
    // Even with the owner's ME ID unreadable, paying works.
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    t.chain.dids.reset_reads();
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert_eq!(result.settlements[0].due.u128(), PRICE);
    t.chain.fund(&a.addr, MEC, UMEC);
    let (_, result) = t.settle(&a.addr, DID_TWO, SERVICE, 3, 5 * PRICE);
    assert_eq!(result.settlements[0].from_seq, 2);
    assert_eq!(result.settlements[0].due.u128(), 5 * PRICE);
    assert_eq!(t.chain.dids.reads(), 0);
    assert_eq!(t.history(DID_TWO).records.len(), 2);
    t.check_invariants();
}

#[test]
fn a_settle_above_or_below_the_due_is_refused_and_nothing_becomes_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    let before = t.balance(&owner);
    for paid in [PRICE + 1, 10 * PRICE, PRICE - 1] {
        assert_eq!(
            t.err_with(&owner, settle_msg(DID_TWO, SERVICE, 1), &umec(paid)),
            ContractError::FundsMismatch {
                denom: UMEC.into(),
                expected: Uint128::new(PRICE),
                got: Uint128::new(paid),
            }
        );
    }
    assert_eq!(t.balance(&owner), before);
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    let s = &result.settlements[0];
    assert_eq!(s.to_prepaid.u128(), 0);
    assert_eq!(s.fee.u128(), fee(PRICE));
    assert_eq!(s.to_service.u128(), PRICE - fee(PRICE));
    assert_eq!(attr(one(&res, kind::SETTLED), k::TO_PREPAID), "0");
    assert_eq!(t.tab(DID_TWO, SERVICE).prepaid.u128(), 0);
    assert_eq!(before - t.balance(&owner), PRICE);
    t.check_invariants();
}

/// Credit a settle surplus left before 0.4.0 stays spendable, first.
#[test]
fn legacy_prepaid_credit_is_spent_before_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 9 * PRICE);
    assert_eq!(t.tab(DID_TWO, SERVICE).prepaid.u128(), 9 * PRICE);

    // Fully from prepaid credit: nothing opens.
    t.deliver_ok(&a, SERVICE, 5);
    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.prepaid.u128(), tab.open.u128()), (4 * PRICE, 0));
    // Partly: the shortfall opens.
    let operator = t.operator.clone();
    let item = t.item(&a, SERVICE, 6, PRICE, 3);
    let (res, result) = t.record_as(&operator, vec![item]);
    assert_eq!(result.recorded[0].from_prepaid.u128(), 4 * PRICE);
    assert_eq!(
        attr(one(&res, kind::DELIVERY_RECORDED), k::FROM_PREPAID),
        (4 * PRICE).to_string()
    );
    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.prepaid.u128(), tab.open.u128()), (0, 2 * PRICE));

    let due = t.due(DID_TWO, SERVICE, 3);
    assert_eq!((due.from_seq, due.through_seq), (2, 3));
    assert_eq!(due.total.u128(), 11 * PRICE);
    assert_eq!(due.prepaid.u128(), 9 * PRICE);
    assert_eq!(due.due.u128(), 2 * PRICE);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 3, 2 * PRICE);
    assert_eq!(result.settlements[0].due.u128(), 2 * PRICE);
    t.check_invariants();
}

fn return_credit_msg() -> ExecuteMsg {
    ExecuteMsg::ReturnCredit {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
    }
}

/// Legacy credit has an exit in coins: the service pays exactly the credit
/// and the book forwards it to the owner's main address at once.
#[test]
fn the_service_pays_legacy_credit_back_to_the_owner() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 3 * PRICE);
    let operator = t.operator.clone();
    let service_owner = t.service_owner.clone();
    t.chain.fund(&operator, MEC, UMEC);
    t.chain.fund(&service_owner, MEC, UMEC);

    // Nobody else may pay it, and only exactly the credit.
    let stranger = t.chain.account("stranger");
    t.chain.fund(&stranger, MEC, UMEC);
    assert!(matches!(
        t.err_with(&stranger, return_credit_msg(), &umec(3 * PRICE)),
        ContractError::Unauthorized { .. }
    ));
    for got in [3 * PRICE - 1, 3 * PRICE + 1] {
        assert_eq!(
            t.err_with(&operator, return_credit_msg(), &umec(got)),
            ContractError::FundsMismatch {
                denom: UMEC.into(),
                expected: Uint128::new(3 * PRICE),
                got: Uint128::new(got),
            }
        );
    }
    assert!(matches!(
        t.err(&operator, return_credit_msg()),
        ContractError::Payment(PaymentError::NoFunds {})
    ));

    let before = t.balance(&owner);
    let res = t.ok_with(&operator, return_credit_msg(), &umec(3 * PRICE));
    assert_eq!(t.balance(&owner) - before, 3 * PRICE);
    assert_eq!(t.tab(DID_TWO, SERVICE).prepaid.u128(), 0);
    assert_eq!(t.balance(&t.book.clone()), 0);
    let e = one(&res, kind::CREDIT_RETURNED);
    assert_eq!(attr(e, k::AMOUNT), (3 * PRICE).to_string());
    assert_eq!(attr(e, k::TO), owner.as_str());
    assert_eq!(attr(e, k::BY), operator.as_str());
    // Nothing is left to return; the service's owner may return later credit.
    assert_eq!(
        t.err_with(&service_owner, return_credit_msg(), &umec(PRICE)),
        ContractError::NoCredit {}
    );
    t.seed_credit(DID_TWO, SERVICE, PRICE);
    t.ok_with(&service_owner, return_credit_msg(), &umec(PRICE));
    assert_eq!(t.balance(&owner) - before, 4 * PRICE);
    t.check_invariants();
}

#[test]
fn a_tier_one_person_spends_prepaid_credit_but_no_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 3 * PRICE);
    t.chain.dids.set_level(&owner, 1);
    assert_eq!(t.deliver(&a, SERVICE, 3), 0);
    assert_eq!(
        t.deliver(&a, SERVICE, 1),
        RejectCode::LimitExceeded.as_u16()
    );
}

#[test]
fn settle_refusals() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 2);
    let due = 2 * PRICE;
    for got in [due - 1, 0, due + 1] {
        let funds = if got == 0 { vec![] } else { umec(got) };
        assert_eq!(
            t.err_with(&owner, settle_msg(DID_TWO, SERVICE, 1), &funds),
            ContractError::FundsMismatch {
                denom: UMEC.into(),
                expected: Uint128::new(due),
                got: Uint128::new(got),
            }
        );
    }
    t.chain.fund(&owner, MEC, "uusdt");
    assert!(matches!(
        t.err_with(
            &owner,
            settle_msg(DID_TWO, SERVICE, 1),
            &[coin(due, "uusdt")]
        ),
        ContractError::Payment(PaymentError::MissingDenom(_))
    ));
    assert!(matches!(
        t.err_with(
            &owner,
            settle_msg(DID_TWO, SERVICE, 1),
            &[coin(due, "uusdt"), coin(due, UMEC)]
        ),
        ContractError::Payment(PaymentError::MultipleDenoms {})
    ));
    assert_eq!(
        t.err_with(&owner, settle_msg(DID_TWO, SERVICE, 2), &umec(due)),
        ContractError::InvalidRange {
            from_seq: 1,
            through_seq: 2,
            last_seq: 1
        }
    );
    t.settle(&owner, DID_TWO, SERVICE, 1, due);
    assert_eq!(
        t.err_with(&owner, settle_msg(DID_TWO, SERVICE, 1), &umec(due)),
        ContractError::InvalidRange {
            from_seq: 2,
            through_seq: 1,
            last_seq: 1
        }
    );
    assert_eq!(
        t.err_with(&owner, settle_msg(DID_TWO, SERVICE_B, 1), &umec(due)),
        ContractError::TabUnknown {
            did: DID_TWO.into(),
            service_id: SERVICE_B.into(),
            denom: UMEC.into()
        }
    );
}

#[test]
fn a_late_settlement_is_recorded_as_late() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(SETTLEMENT_WINDOW);
    t.deliver_ok(&a, SERVICE, 1);
    // Exactly at `settle_by` of the oldest is still on time.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert!(result.settlements[0].on_time);
    t.advance(SETTLEMENT_WINDOW + 1);
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    assert!(!result.settlements[0].on_time);
    assert_eq!(attr(one(&res, kind::SETTLED), k::ON_TIME), "false");
    let history = t.history(DID_TWO);
    assert!(history.records[0].record.on_time);
    assert!(!history.records[1].record.on_time);
}

#[test]
fn settlement_records_the_service_tier_and_bond_at_payment() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.control_registry(RegistryControl::SetTier {
        service_id: SERVICE.into(),
        tier: ServiceTier::Permissionless,
    });
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.set_free(SERVICE, UMEC, BOND);
    t.deliver_ok(&a, SERVICE, 1);
    t.set_free(SERVICE, UMEC, 0);
    t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    let history = t.history(DID_TWO);
    let first = &history.records[0].record;
    let second = &history.records[1].record;
    assert!(!first.curated && first.bonded);
    assert!(!second.curated && !second.bonded);
}

#[test]
fn a_service_without_a_collection_for_the_denom_is_paid_at_its_owner() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 2);
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![],
    });
    let service_owner = t.service_owner.clone();
    let before = t.balance(&service_owner);
    t.settle(&owner, DID_TWO, SERVICE, 1, 2 * PRICE);
    assert_eq!(
        t.balance(&service_owner) - before,
        2 * PRICE - fee(2 * PRICE)
    );
    t.check_invariants();
}

// ------------------------------------------------------------------ the minimum Bond

/// A settlement counts as bonded only when the service holds at least the
/// denom's minimum free Bond when it is paid: exactly the minimum counts, one
/// base unit less does not.
#[test]
fn a_settlement_is_bonded_only_at_the_minimum_bond() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let frees = [MIN_BOND, MIN_BOND - 1, 1, 0, BOND];
    for _ in frees {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.advance(5);
    let mut bonded = vec![];
    for (seq, free) in (1u64..).zip(frees) {
        // The Bond the service holds when it is paid is what counts.
        t.set_free(SERVICE, UMEC, free);
        let (res, result) = t.settle(&owner, DID_TWO, SERVICE, seq, PRICE);
        assert_eq!(result.settlements.len(), 1);
        let history: HistoryResponse = t.query(&QueryMsg::History {
            did: DID_TWO.into(),
            denom: UMEC.into(),
            start_after: None,
            limit: None,
        });
        let last = history.records.last().unwrap();
        // The event after tab_settled says what was recorded, for indexers.
        let event = events_of(&res, kind::HISTORY_RECORDED);
        assert_eq!(event.len(), 1);
        assert_eq!(attr(event[0], k::INDEX), last.index.to_string());
        assert_eq!(attr(event[0], k::BONDED), last.record.bonded.to_string());
        assert_eq!(attr(event[0], k::CURATED), last.record.curated.to_string());
        bonded.push(last.record.bonded);
    }
    assert_eq!(bonded, [true, false, false, false, true]);
}

// ------------------------------------------------------------------ settle_own and settle_batch_own

fn settle_own_msg(did: &str, service_id: &str, through_seq: u64) -> ExecuteMsg {
    ExecuteMsg::SettleOwn {
        did: did.to_string(),
        service_id: service_id.to_string(),
        denom: UMEC.to_string(),
        through_seq,
    }
}

/// Two registered people with a tab each at `tab.demo.a`.
fn two_people() -> (Book, Addr, Addr) {
    let (mut t, a) = Book::ready();
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    let b = agent("second person's agent");
    t.add_agent(&other, &b, 100 * MEC);
    t.authorise(&b, SERVICE, 100 * MEC);
    t.deliver_ok(&a, SERVICE, 2);
    t.deliver_ok(&b, SERVICE, 3);
    let owner = t.owner_two();
    t.chain.fund(&owner, MEC, UMEC);
    t.chain.fund(&other, MEC, UMEC);
    (t, owner, other)
}

#[test]
fn settle_own_pays_only_the_senders_own_tab() {
    let (mut t, owner, other) = two_people();
    // Someone else's tab: refused, whoever pays it and however much.
    assert_eq!(
        t.err_with(
            &owner,
            settle_own_msg(DID_TWO_B, SERVICE, 1),
            &umec(3 * PRICE)
        ),
        ContractError::NotOwnTab {
            did: DID_TWO_B.into()
        }
    );
    // An address that is no registered owner has no own tabs.
    let stranger = t.chain.account("stranger");
    t.chain.fund(&stranger, MEC, UMEC);
    assert_eq!(
        t.err_with(
            &stranger,
            settle_own_msg(DID_TWO, SERVICE, 1),
            &umec(2 * PRICE)
        ),
        ContractError::NotOwner {
            address: stranger.to_string()
        }
    );
    // The owner's own tab: exactly as settle.
    let res = t.ok_with(
        &owner,
        settle_own_msg(DID_TWO, SERVICE, 1),
        &umec(2 * PRICE),
    );
    let result: SettleResult = cosmwasm_std::from_json(res.data.as_ref().unwrap()).unwrap();
    assert_eq!(result.settlements[0].due.u128(), 2 * PRICE);
    let settled = events_of(&res, kind::SETTLED);
    assert_eq!(settled.len(), 1);
    assert_eq!(attr(settled[0], k::PAYER), owner.to_string());
    // The other person settles theirs with `settle_own`.
    t.ok_with(
        &other,
        settle_own_msg(DID_TWO_B, SERVICE, 1),
        &umec(3 * PRICE),
    );
    t.check_invariants();
}

#[test]
fn settle_batch_own_refuses_a_batch_with_anyone_elses_tab() {
    let (mut t, owner, _) = two_people();
    let item = |did: &str| SettleItem {
        did: did.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        through_seq: 1,
    };
    assert_eq!(
        t.err_with(
            &owner,
            ExecuteMsg::SettleBatchOwn {
                items: vec![item(DID_TWO), item(DID_TWO_B)]
            },
            &umec(5 * PRICE)
        ),
        ContractError::NotOwnTab {
            did: DID_TWO_B.into()
        }
    );
    assert_eq!(
        t.err(&owner, ExecuteMsg::SettleBatchOwn { items: vec![] }),
        ContractError::BatchSize {
            got: 0,
            max: tab_types::book::MAX_SETTLE_BATCH
        }
    );
    let res = t.ok_with(
        &owner,
        ExecuteMsg::SettleBatchOwn {
            items: vec![item(DID_TWO)],
        },
        &umec(2 * PRICE),
    );
    assert_eq!(events_of(&res, kind::SETTLED).len(), 1);
    // The plain batch still pays anyone's tabs.
    t.ok_with(
        &owner,
        ExecuteMsg::SettleBatch {
            items: vec![item(DID_TWO_B)],
        },
        &umec(3 * PRICE),
    );
    t.check_invariants();
}

// ------------------------------------------------------------------ settle_batch

#[test]
fn settle_batch_pays_several_tabs_and_refreshes_each_cache_once() {
    let (mut t, a) = Book::ready();
    let (_, collection_b) = t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 100 * MEC);
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    let b = agent("second person's agent");
    t.add_agent(&other, &b, 100 * MEC);
    t.authorise(&b, SERVICE, 100 * MEC);
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 2);
    t.deliver_ok(&a, SERVICE_B, 3);
    t.deliver_ok(&b, SERVICE, 4);

    let keeper = t.chain.account("keeper");
    t.chain.fund(&keeper, MEC, UMEC);
    let items = vec![
        SettleItem {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            through_seq: 2,
        },
        SettleItem {
            did: DID_TWO.into(),
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
            through_seq: 1,
        },
        SettleItem {
            did: DID_TWO_B.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            through_seq: 1,
        },
    ];
    let total = 10 * PRICE;
    let msg = ExecuteMsg::SettleBatch {
        items: items.clone(),
    };
    for wrong in [total - 1, total + 1] {
        assert_eq!(
            t.err_with(&keeper, msg.clone(), &umec(wrong)),
            ContractError::FundsMismatch {
                denom: UMEC.into(),
                expected: Uint128::new(total),
                got: Uint128::new(wrong)
            }
        );
    }
    t.chain.fund(&keeper, MEC, "uusdt");
    assert_eq!(
        t.err_with(&keeper, msg.clone(), &[coin(1, "uusdt"), coin(total, UMEC)]),
        ContractError::FundsMismatch {
            denom: "uusdt".into(),
            expected: Uint128::zero(),
            got: Uint128::new(1)
        }
    );

    let collection = t.collection.clone();
    let before = (t.balance(&collection), t.balance(&collection_b));
    let res = t.ok_with(&keeper, msg, &umec(total));
    let result: SettleResult = cosmwasm_std::from_json(res.data.as_ref().unwrap()).unwrap();
    assert_eq!(result.settlements.len(), 3);
    assert_eq!(events_of(&res, kind::SETTLED).len(), 3);
    // One refresh per person and denom, not per tab.
    assert_eq!(events_of(&res, kind::LIMIT_REFRESHED).len(), 2);
    assert_eq!(
        t.balance(&collection) - before.0,
        3 * PRICE - fee(3 * PRICE) + 4 * PRICE - fee(4 * PRICE)
    );
    assert_eq!(
        t.balance(&collection_b) - before.1,
        3 * PRICE - fee(3 * PRICE)
    );
    assert_eq!(t.balance(&t.book.clone()), 0);
    t.check_invariants();
}

#[test]
fn settle_batch_size_and_unknown_tabs() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    assert_eq!(
        t.err(&owner, ExecuteMsg::SettleBatch { items: vec![] }),
        ContractError::BatchSize { got: 0, max: 20 }
    );
    let item = SettleItem {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        through_seq: 1,
    };
    assert_eq!(
        t.err(
            &owner,
            ExecuteMsg::SettleBatch {
                items: vec![item.clone(); 21]
            }
        ),
        ContractError::BatchSize { got: 21, max: 20 }
    );
    assert!(matches!(
        t.err(
            &owner,
            ExecuteMsg::SettleBatch {
                items: vec![item.clone()]
            }
        ),
        ContractError::TabUnknown { .. }
    ));
    // The same tab twice in a batch settles in order.
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    let mut second = item.clone();
    second.through_seq = 2;
    t.ok_with(
        &owner,
        ExecuteMsg::SettleBatch {
            items: vec![item, second],
        },
        &umec(2 * PRICE),
    );
    assert_eq!(t.tab(DID_TWO, SERVICE).settled_seq, 2);
}

// ------------------------------------------------------------------ prepay

#[test]
fn prepay_forwards_minus_the_fee_and_stores_nothing() {
    let mut t = Book::new();
    let payer = t.chain.people.no_id.clone();
    let collection = t.collection.clone();
    let treasury = t.treasury.clone();
    let before = (t.balance(&collection), t.balance(&treasury));
    t.chain.dids.reset_reads();
    let res = t.ok_with(
        &payer,
        ExecuteMsg::Prepay {
            service_id: SERVICE.into(),
            reference: "x402:abc-1".into(),
        },
        &umec(MEC),
    );
    assert_eq!(t.chain.dids.reads(), 0);
    assert_eq!(t.balance(&collection) - before.0, MEC - fee(MEC));
    assert_eq!(t.balance(&treasury) - before.1, fee(MEC));
    assert_eq!(t.balance(&t.book.clone()), 0);
    let e = one(&res, kind::PREPAID);
    assert_eq!(attr(e, k::REF), "x402:abc-1");
    assert_eq!(attr(e, k::PAYER), payer.as_str());
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(e, k::DENOM), UMEC);
    assert_eq!(attr(e, k::AMOUNT), MEC.to_string());
    assert_eq!(attr(e, k::FEE), fee(MEC).to_string());
    // Outside credit history.
    assert!(t
        .query_err(&QueryMsg::Owner {
            did: DID_TWO.into()
        })
        .contains("no owner"));
}

#[test]
fn prepay_refusals() {
    let mut t = Book::new();
    let payer = t.owner_two();
    let prepay = |service: &str, reference: &str| ExecuteMsg::Prepay {
        service_id: service.to_string(),
        reference: reference.to_string(),
    };
    assert_eq!(
        t.err(&payer, prepay(SERVICE, "r1")),
        ContractError::Payment(PaymentError::NoFunds {})
    );
    assert_eq!(
        t.err_with(&payer, prepay(SERVICE, "a b"), &umec(1)),
        ContractError::InvalidRef {}
    );
    assert_eq!(
        t.err_with(&payer, prepay(SERVICE, ""), &umec(1)),
        ContractError::InvalidRef {}
    );
    assert_eq!(
        t.err_with(&payer, prepay("Nope", "r1"), &umec(1)),
        ContractError::InvalidServiceId {
            service_id: "Nope".into()
        }
    );
    assert_eq!(
        t.err_with(&payer, prepay("tab.nobody", "r1"), &umec(1)),
        ContractError::ServiceUnknown {
            service_id: "tab.nobody".into()
        }
    );
    t.chain.fund(&payer, MEC, "uusdt");
    assert_eq!(
        t.err_with(&payer, prepay(SERVICE, "r1"), &[coin(5, "uusdt")]),
        ContractError::DenomNotAccepted {
            service_id: SERVICE.into(),
            denom: "uusdt".into()
        }
    );
    assert_eq!(
        t.err_with(
            &payer,
            prepay(SERVICE, "r1"),
            &[coin(5, "uusdt"), coin(5, UMEC)]
        ),
        ContractError::Payment(PaymentError::MultipleDenoms {})
    );
    // A blocked module account as a collection address (the registry refuses it) is refused here too.
    let blocked = cosmwasm_std::Api::addr_humanize(
        &tab_testing::MeApi::new(),
        &tab_types::accounts::module_account_canonical("distribution"),
    )
    .unwrap();
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: blocked.clone(),
        }],
    });
    assert_eq!(
        t.err_with(&payer, prepay(SERVICE, "r1"), &umec(5)),
        ContractError::BlockedAddress {
            address: blocked.to_string()
        }
    );
}

// ------------------------------------------------------------------ delinquency

#[test]
fn a_default_blocks_every_agent_of_the_person_across_wallets_services_and_denoms() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    let b = agent("a second wallet's agent");
    t.add_agent(&owner, &b, 100 * MEC);
    t.authorise(&b, SERVICE_B, 100 * MEC);
    let seq = t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&b, SERVICE_B, 1);

    let keeper = t.chain.account("keeper");
    let mark = ExecuteMsg::MarkDelinquent {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
    };
    let settle_by = t.now() + SETTLEMENT_WINDOW;
    assert_eq!(
        t.err(&keeper, mark.clone()),
        ContractError::NotOverdue { seq, settle_by }
    );
    t.advance(SETTLEMENT_WINDOW + 1);
    t.chain.dids.reset_reads();
    let res = t.ok(&keeper, mark.clone());
    assert_eq!(t.chain.dids.reads(), 0);
    let e = one(&res, kind::DELINQUENT_MARKED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::SEQ), seq.to_string());
    assert_eq!(attr(e, k::BY), keeper.as_str());
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 1);
    assert_eq!(t.tab(DID_TWO, SERVICE).delinquent_seq, Some(seq));
    assert_eq!(
        t.err(&keeper, mark),
        ContractError::AlreadyDelinquent { seq }
    );

    // Every agent, every service, a brand-new agent key: all refused.
    let delinquent = RejectCode::PersonDelinquent.as_u16();
    assert_eq!(t.deliver(&a, SERVICE, 1), delinquent);
    assert_eq!(t.deliver(&b, SERVICE_B, 1), delinquent);
    let c = agent("a fresh key of the same person");
    t.add_agent(&owner, &c, 100 * MEC);
    t.authorise(&c, SERVICE_B, 100 * MEC);
    assert_eq!(t.deliver(&c, SERVICE_B, 1), delinquent);
    let limit = t.credit_limit(DID_TWO);
    assert!(limit.delinquent);
    assert_eq!(limit.effective, Uint128::zero());
    let headroom = t.headroom(DID_TWO);
    assert!(headroom.delinquent);
    assert_eq!(headroom.limit, Uint128::zero());
    // A fresh wallet without an ME ID cannot register at all.
    let fresh = t.chain.account("fresh wallet");
    t.chain.fund(&fresh, MEC, UMEC);
    assert!(matches!(
        t.err(&fresh, ExecuteMsg::RegisterOwner { guardian: None }),
        ContractError::NoMeId { .. }
    ));

    // Settling through the marked delivery clears it.
    let res = t.ok_with(&owner, settle_msg(DID_TWO, SERVICE, seq), &umec(PRICE));
    let e = one(&res, kind::DELINQUENT_CLEARED);
    assert_eq!(attr(e, k::SEQ), seq.to_string());
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 0);
    assert_eq!(t.tab(DID_TWO, SERVICE).delinquent_seq, None);
    assert_eq!(t.deliver(&c, SERVICE_B, 1), 0);
    t.check_invariants();
}

#[test]
fn settling_before_the_marked_delivery_keeps_the_mark() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::MarkDelinquent {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 2,
        },
    );
    let (res, _) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert!(events_of(&res, kind::DELINQUENT_CLEARED).is_empty());
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 1);
    let (res, _) = t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    assert_eq!(events_of(&res, kind::DELINQUENT_CLEARED).len(), 1);
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 0);
}

#[test]
fn mark_delinquent_refusals() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let keeper = t.chain.account("keeper");
    let mark = |seq: u64| ExecuteMsg::MarkDelinquent {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
    };
    assert!(matches!(
        t.err(&keeper, mark(1)),
        ContractError::TabUnknown { .. }
    ));
    t.deliver_ok(&a, SERVICE, 1);
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 2 * PRICE);
    t.deliver_ok(&a, SERVICE, 2);
    t.advance(SETTLEMENT_WINDOW + 1);
    assert_eq!(
        t.err(&keeper, mark(0)),
        ContractError::DeliveryUnknown { seq: 0 }
    );
    assert_eq!(
        t.err(&keeper, mark(3)),
        ContractError::DeliveryUnknown { seq: 3 }
    );
    assert_eq!(
        t.err(&keeper, mark(1)),
        ContractError::DeliverySettled { seq: 1 }
    );
    // Delivery 2 was paid entirely from prepaid credit: nothing is owed.
    assert_eq!(
        t.err(&keeper, mark(2)),
        ContractError::DeliveryPrepaid { seq: 2 }
    );
    t.chain.fund(&keeper, MEC, UMEC);
    assert_eq!(
        t.err_with(&keeper, mark(2), &umec(1)),
        ContractError::Payment(PaymentError::NonPayable {})
    );
}

// ------------------------------------------------------------------ the limit cache

#[test]
fn refresh_limit_reads_me_id_and_follows_the_tier() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    let keeper = t.chain.account("keeper");
    let refresh = ExecuteMsg::RefreshLimit {
        did: DID_TWO.into(),
        denom: UMEC.into(),
    };
    t.chain.dids.reset_reads();
    let res = t.ok(&keeper, refresh.clone());
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    let e = one(&res, kind::LIMIT_REFRESHED);
    assert_eq!(attr(e, k::TIER), "credit");
    assert_eq!(attr(e, k::LIMIT), BASELINE.to_string());

    t.chain.dids.set_level(&owner, 1);
    let res = t.ok(&keeper, refresh.clone());
    let e = one(&res, kind::LIMIT_REFRESHED);
    assert_eq!(attr(e, k::TIER), "verified");
    assert_eq!(attr(e, k::LIMIT), "0");
    t.chain.dids.not_found(&owner);
    let res = t.ok(&keeper, refresh.clone());
    assert_eq!(attr(one(&res, kind::LIMIT_REFRESHED), k::TIER), "refused");
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    assert!(matches!(t.err(&keeper, refresh), ContractError::MeId(_)));
    assert_eq!(
        t.err(
            &keeper,
            ExecuteMsg::RefreshLimit {
                did: "404".into(),
                denom: UMEC.into()
            }
        ),
        ContractError::OwnerUnknown { did: "404".into() }
    );
    assert_eq!(
        t.err(
            &keeper,
            ExecuteMsg::RefreshLimit {
                did: DID_TWO.into(),
                denom: "x".into()
            }
        ),
        ContractError::InvalidDenom { denom: "x".into() }
    );
}

#[test]
fn settling_never_fails_because_the_limit_refuses_its_input() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    let cache_before = t.credit_limit(DID_TWO).cached.unwrap();
    let now = t.now();
    // A history the limit refuses: 33 contributing counterparties.
    {
        let book = t.book.clone();
        let mut storage = t.chain.app.contract_storage_mut(&book);
        for i in 0..33u32 {
            let record = SettlementRecord {
                service_id: format!("ring-{i:02}"),
                owner_did: Some(format!("ring owner {i:02}")),
                denom: UMEC.into(),
                amount: Uint128::new(MEC),
                settled_at: now,
                first_delivery_at: now - 10,
                curated: true,
                bonded: true,
                on_time: true,
            };
            HISTORY
                .save(&mut *storage, (DID_TWO, UMEC, i), &record)
                .unwrap();
        }
        HISTORY_COUNT
            .save(&mut *storage, (DID_TWO, UMEC), &33)
            .unwrap();
    }
    t.advance(60);
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert_eq!(result.settlements[0].due.u128(), PRICE);
    // No refresh: the cache keeps its old value.
    assert!(events_of(&res, kind::LIMIT_REFRESHED).is_empty());
    let storage = t.chain.app.contract_storage(&t.book);
    let cache = LIMIT_CACHE.load(&*storage, (DID_TWO, UMEC)).unwrap();
    assert_eq!(cache, cache_before);
    drop(storage);
    // The full recomputation answers zero rather than failing.
    assert_eq!(t.credit_limit(DID_TWO).computed, Uint128::zero());
}

#[test]
fn history_is_a_ring_of_the_latest_512_records() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for n in 1..=514u64 {
        t.deliver_ok(&a, SERVICE, 1);
        t.settle(&owner, DID_TWO, SERVICE, n, PRICE);
        t.advance(1);
    }
    let storage = t.chain.app.contract_storage(&t.book);
    assert_eq!(HISTORY_COUNT.load(&*storage, (DID_TWO, UMEC)).unwrap(), 514);
    drop(storage);
    // Oldest first: ring indices 2..=511, then 0 and 1 (records 513 and 514).
    let mut all = vec![];
    let mut start_after = None;
    loop {
        let page: HistoryResponse = t.query(&QueryMsg::History {
            did: DID_TWO.into(),
            denom: UMEC.into(),
            start_after,
            limit: Some(100),
        });
        if page.records.is_empty() {
            break;
        }
        start_after = page.records.last().map(|r| r.index);
        all.extend(page.records);
    }
    assert_eq!(all.len(), 512);
    assert_eq!(all[0].index, 2);
    assert_eq!(all[509].index, 511);
    assert_eq!(all[510].index, 0);
    assert_eq!(all[511].index, 1);
    assert!(all
        .windows(2)
        .all(|w| w[0].record.settled_at < w[1].record.settled_at));
    // A full refresh over 512 records still works.
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::RefreshLimit {
            did: DID_TWO.into(),
            denom: UMEC.into(),
        },
    );
}

// ------------------------------------------------------------------ the vault

fn set_vault(t: &mut Book) {
    t.set_vault();
}

fn finance(t: &mut Book, through_seq: u64) -> anyhow::Result<cw_multi_test::AppResponse> {
    t.finance(DID_TWO, SERVICE, through_seq)
}

fn config(t: &Book) -> tab_types::book::ConfigResponse {
    t.query(&QueryMsg::Config {})
}

#[test]
fn the_vault_is_proposed_by_curation_and_accepted_after_the_bonds_wait() {
    let mut t = Book::new();
    let curation = t.curation.clone();
    let vault = t.vault.clone();
    let propose = |vault: &str| ExecuteMsg::SetVault {
        vault: vault.to_string(),
    };
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(&stranger, propose(vault.as_str())),
        ContractError::Unauthorized { .. }
    ));
    let blocked = cosmwasm_std::Api::addr_humanize(
        &tab_testing::MeApi::new(),
        &tab_types::accounts::module_account_canonical("gov"),
    )
    .unwrap();
    assert!(matches!(
        t.err(&curation, propose(blocked.as_str())),
        ContractError::BlockedAddress { .. }
    ));
    // Never the book itself or another Tab contract, and never a plain account.
    for tab_contract in [t.book.clone(), t.registry.clone(), t.bond.clone()] {
        assert_eq!(
            t.err(&curation, propose(tab_contract.as_str())),
            ContractError::TabContractDestination {
                address: tab_contract.to_string()
            }
        );
    }
    assert_eq!(
        t.err(&curation, propose(stranger.as_str())),
        ContractError::NotAContract {
            address: stranger.to_string()
        }
    );

    let res = t.ok(&curation, propose(vault.as_str()));
    let eta = t.now() + VAULT_DELAY;
    let e = one(&res, kind::VAULT_PROPOSED);
    assert_eq!(attr(e, k::VAULT), vault.as_str());
    assert_eq!(attr(e, k::ACCEPT_AFTER), eta.to_string());
    assert_eq!(attr(e, k::PROPOSED_BY), curation.as_str());
    let pending = config(&t).pending_vault.unwrap();
    assert_eq!((pending.vault, pending.eta), (vault.clone(), eta));
    assert_eq!(config(&t).vault, None);

    // Nobody can accept before the bond's wait (twice its notice plus one
    // second, longer than the registry's timelock) passes; anyone can after.
    t.advance(VAULT_DELAY - 1);
    assert_eq!(
        t.err(&stranger, ExecuteMsg::AcceptVault {}),
        ContractError::VaultNotReady { eta }
    );
    t.advance(1);
    let res = t.ok(&stranger, ExecuteMsg::AcceptVault {});
    assert_eq!(attr(one(&res, kind::VAULT_SET), k::VAULT), vault.as_str());
    let c = config(&t);
    assert_eq!((c.vault, c.pending_vault), (Some(vault.clone()), None));

    // The vault in force is not proposed again; a replacement waits the
    // same delay, and its proposal may not name the book's own peers.
    assert_eq!(
        t.err(&curation, propose(vault.as_str())),
        ContractError::VaultAlreadySet {}
    );
    assert_eq!(
        t.err(&stranger, ExecuteMsg::AcceptVault {}),
        ContractError::NoPendingVault {}
    );
    let successor = t.registry.clone();
    assert!(matches!(
        t.err(&curation, propose(successor.as_str())),
        ContractError::TabContractDestination { .. }
    ));
}

#[test]
fn curation_cancels_or_replaces_a_proposal_and_is_read_from_the_registry() {
    let mut t = Book::new();
    let curation = t.curation.clone();
    let vault = t.vault.to_string();
    t.ok(
        &curation,
        ExecuteMsg::SetVault {
            vault: vault.clone(),
        },
    );
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(&stranger, ExecuteMsg::CancelVault {}),
        ContractError::Unauthorized { .. }
    ));
    let res = t.ok(&curation, ExecuteMsg::CancelVault {});
    assert_eq!(
        attr(one(&res, kind::VAULT_PROPOSAL_CANCELLED), k::VAULT),
        vault.as_str()
    );
    assert_eq!(config(&t).pending_vault, None);
    assert_eq!(
        t.err(&curation, ExecuteMsg::CancelVault {}),
        ContractError::NoPendingVault {}
    );
    t.advance(REGISTRY_TIMELOCK);
    assert_eq!(
        t.err(&stranger, ExecuteMsg::AcceptVault {}),
        ContractError::NoPendingVault {}
    );

    // The registry names a new curation: the old one is no longer obeyed.
    let successor = t.chain.account("new curation");
    t.control_registry(RegistryControl::SetCuration {
        curation: successor.to_string(),
    });
    assert_eq!(config(&t).curation, successor);
    assert!(matches!(
        t.err(
            &curation,
            ExecuteMsg::SetVault {
                vault: vault.clone()
            }
        ),
        ContractError::Unauthorized { .. }
    ));
    t.ok(
        &successor,
        ExecuteMsg::SetVault {
            vault: vault.clone(),
        },
    );
    // A second proposal restarts the clock.
    t.advance(60);
    t.ok(&successor, ExecuteMsg::SetVault { vault });
    let eta = t.now() + VAULT_DELAY;
    assert_eq!(config(&t).pending_vault.unwrap().eta, eta);
    t.chain.fund(&successor, MEC, UMEC);
    assert_eq!(
        t.err_with(&successor, ExecuteMsg::CancelVault {}, &umec(1)),
        ContractError::Payment(PaymentError::NonPayable {})
    );
}

#[test]
fn set_financed_is_the_vaults_and_only_moves_forward() {
    let (mut t, a) = Book::ready();
    for _ in 0..3 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    assert_eq!(
        contract_err(finance(&mut t, 2).unwrap_err()),
        ContractError::VaultUnset {}
    );
    set_vault(&mut t);
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(
            &stranger,
            ExecuteMsg::SetFinanced {
                did: DID_TWO.into(),
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                through_seq: 2
            }
        ),
        ContractError::Unauthorized { .. }
    ));
    assert!(matches!(
        contract_err(finance(&mut t, 4).unwrap_err()),
        ContractError::InvalidRange { .. }
    ));
    let res = finance(&mut t, 2).unwrap();
    let e = one(&res, kind::FINANCED);
    assert_eq!(attr(e, k::THROUGH_SEQ), "2");
    assert_eq!(t.tab(DID_TWO, SERVICE).financed_seq, 2);
    assert_eq!(
        contract_err(finance(&mut t, 2).unwrap_err()),
        ContractError::FinanceRange {
            through_seq: 2,
            floor: 2
        }
    );
    let owner = t.owner_two();
    t.settle(&owner, DID_TWO, SERVICE, 3, 3 * PRICE);
    assert_eq!(
        contract_err(finance(&mut t, 3).unwrap_err()),
        ContractError::FinanceRange {
            through_seq: 3,
            floor: 3
        }
    );
}

#[test]
fn settling_a_financed_tab_pays_the_vault_its_face_value() {
    let (mut t, a) = Book::ready();
    for units in [1, 2, 3, 4] {
        t.deliver_ok(&a, SERVICE, units);
    }
    set_vault(&mut t);
    finance(&mut t, 2).unwrap();
    let due = t.due(DID_TWO, SERVICE, 4);
    assert_eq!(due.due.u128(), 10 * PRICE);
    assert_eq!(due.financed.u128(), 3 * PRICE);

    let owner = t.owner_two();
    let collection = t.collection.clone();
    let before = t.balance(&collection);
    // Through 1 first: all financed.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    let s = &result.settlements[0];
    assert_eq!(
        (s.to_vault.u128(), s.fee.u128(), s.to_service.u128()),
        (PRICE, 0, 0)
    );
    // Then the rest.
    let paid = 9 * PRICE;
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, 4, paid);
    let s = &result.settlements[0];
    assert_eq!(s.to_vault.u128(), 2 * PRICE);
    let gross = paid - 2 * PRICE;
    assert_eq!(s.fee.u128(), fee(gross));
    assert_eq!(s.to_service.u128(), gross - fee(gross));
    assert_eq!(s.to_prepaid.u128(), 0);
    assert_eq!(
        attr(one(&res, kind::SETTLED), k::TO_VAULT),
        (2 * PRICE).to_string()
    );

    assert_eq!(t.vault_received(DID_TWO, SERVICE, UMEC), 3 * PRICE);
    let calls = t.vault_calls();
    assert_eq!(calls.len(), 2);
    assert_eq!((calls[0].through_seq, calls[0].amount.u128()), (1, PRICE));
    // The hook names the last financed delivery paid (2), not the settlement's 4.
    assert_eq!(
        (calls[1].through_seq, calls[1].amount.u128()),
        (2, 2 * PRICE)
    );
    assert!(calls.iter().all(|c| c.hook == "on_settlement"));
    assert_eq!(
        t.balance(&collection) - before,
        (paid - 2 * PRICE) - fee(paid - 2 * PRICE)
    );
    assert_eq!(t.balance(&t.vault.clone()), 3 * PRICE);
    assert_eq!(t.balance(&t.book.clone()), 0);
    t.check_invariants();
}

#[test]
fn a_mark_survives_owner_key_loss_and_anyone_can_clear_it() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::MarkDelinquent {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
        },
    );
    // The owner's main address no longer answers; a friend settles.
    t.chain.dids.not_found(&owner);
    let friend = t.chain.account("friend");
    t.chain.fund(&friend, MEC, UMEC);
    let (res, _) = t.settle(&friend, DID_TWO, SERVICE, 1, PRICE);
    assert_eq!(events_of(&res, kind::DELINQUENT_CLEARED).len(), 1);
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    assert_eq!(t.deliver(&a, SERVICE, 1), 0);
}

#[test]
fn a_settled_delivery_cannot_be_settled_twice_and_balances_add_up() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let start = t.balance(&owner);
    t.deliver_ok(&a, SERVICE, 2);
    t.settle(&owner, DID_TWO, SERVICE, 1, 2 * PRICE);
    assert!(matches!(
        t.err_with(&owner, settle_msg(DID_TWO, SERVICE, 1), &umec(2 * PRICE)),
        ContractError::InvalidRange { .. }
    ));
    assert_eq!(start - t.balance(&owner), 2 * PRICE);
}

#[test]
fn on_time_skips_deliveries_paid_entirely_from_prepaid_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    // Two calls of legacy prepaid credit.
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 2 * PRICE);
    t.deliver_ok(&a, SERVICE, 2); // paid in full from prepaid credit
    t.advance(SETTLEMENT_WINDOW + 1);
    let seq = t.deliver_ok(&a, SERVICE, 1); // owed on credit, fresh
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, seq, PRICE);
    assert!(result.settlements[0].on_time);
    assert!(t.history(DID_TWO).records[1].record.on_time);
}

#[test]
fn a_partly_prepaid_delivery_still_runs_the_clock() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    // One call of legacy credit; the next delivery of two calls owes one.
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, PRICE);
    t.deliver_ok(&a, SERVICE, 2);
    t.advance(SETTLEMENT_WINDOW + 1);
    let seq = t.deliver_ok(&a, SERVICE, 1);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, seq, 2 * PRICE);
    assert!(!result.settlements[0].on_time);
}

#[test]
fn on_time_finds_the_oldest_owed_delivery_in_a_long_prepaid_run() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    // Forty calls of legacy prepaid credit, spent over forty deliveries.
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE, 40 * PRICE);
    for _ in 0..40 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    let first_owed = t.deliver_ok(&a, SERVICE, 1);
    t.advance(SETTLEMENT_WINDOW);
    let last = t.deliver_ok(&a, SERVICE, 1);
    // Exactly at the first owed delivery's `settle_by`: on time.
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, last, 2 * PRICE);
    assert!(result.settlements[0].on_time);
    assert_eq!(result.settlements[0].from_seq, 2);
    assert_eq!(first_owed, 42);
}
