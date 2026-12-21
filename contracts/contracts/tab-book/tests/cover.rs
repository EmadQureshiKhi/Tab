//! The cover pool: a share of every protocol fee and `fund_cover` fill it;
//! `claim_cover` pays a service for a delinquent tab; the person's
//! settlements pay it back first.

mod common;

use common::*;
use cosmwasm_std::{coin, Uint128};
use cw_utils::PaymentError;
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::{ExecuteMsg, QueryMsg, SettleItem, Settlement};
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};
use tab_types::registry::{CollectionInfo, ServiceInfo, ServiceTier};

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

fn pool_part(fee: u128) -> u128 {
    fee - treasury_part(fee)
}

fn claim_msg(service_id: &str) -> ExecuteMsg {
    ExecuteMsg::ClaimCover {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
    }
}

fn mark_msg(service_id: &str, seq: u64) -> ExecuteMsg {
    ExecuteMsg::MarkDelinquent {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
    }
}

fn fund(t: &mut Book, amount: u128) -> cw_multi_test::AppResponse {
    let funder = t.chain.account("team");
    t.chain.fund(&funder, amount, UMEC);
    t.ok_with(&funder, ExecuteMsg::FundCover {}, &umec(amount))
}

/// Every part of a settlement, the cover pool's included, adds up to the due.
fn adds_up(s: &Settlement) {
    assert_eq!(
        s.due,
        s.to_service + s.fee + s.to_vault + s.to_cover,
        "{s:?}"
    );
}

/// A tab of `units` calls on SERVICE, overdue and marked delinquent at its
/// last delivery, and a pool of `pool`.
fn delinquent(units: u64, pool: u128) -> (Book, Agent, u64) {
    let (mut t, a) = Book::ready();
    if pool > 0 {
        fund(&mut t, pool);
    }
    let seq = t.deliver_ok(&a, SERVICE, units);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, seq));
    (t, a, seq)
}

// ------------------------------------------------------------------ filling the pool

#[test]
fn every_protocol_fee_fills_the_pool_by_its_share() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let treasury = t.treasury.clone();

    // A settlement: the pool keeps half the fee, the treasury the rest.
    let seq = t.deliver_ok(&a, SERVICE, 30);
    let due = 30 * PRICE;
    let before = t.balance(&treasury);
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, seq, due);
    adds_up(&result.settlements[0]);
    assert_eq!(result.settlements[0].fee.u128(), fee(due));
    assert_eq!(t.balance(&treasury) - before, treasury_part(fee(due)));
    assert_eq!(t.cover_pool(UMEC), pool_part(fee(due)));
    // The share is implied by the fee: no event of its own.
    assert!(events_of(&res, kind::COVER_FUNDED).is_empty());
    let mut pool = pool_part(fee(due));

    // A prepay.
    t.chain.fund(&owner, MEC, UMEC);
    let before = t.balance(&treasury);
    t.ok_with(
        &owner,
        ExecuteMsg::Prepay {
            service_id: SERVICE.into(),
            reference: "x402:cover".into(),
        },
        &umec(MEC),
    );
    pool += pool_part(fee(MEC));
    assert_eq!(t.balance(&treasury) - before, treasury_part(fee(MEC)));
    assert_eq!(t.cover_pool(UMEC), pool);

    // A dispute released to the service.
    let seq = t.deliver_ok(&a, SERVICE, 10);
    let target = |seq| {
        (
            DID_TWO.to_string(),
            SERVICE.to_string(),
            UMEC.to_string(),
            seq,
        )
    };
    let (did, service_id, denom, _) = target(seq);
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: did.clone(),
            service_id: service_id.clone(),
            denom: denom.clone(),
            seq,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        &umec(10 * PRICE),
    );
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::ContestDispute {
            did: did.clone(),
            service_id: service_id.clone(),
            denom: denom.clone(),
            seq,
            reason_hash: cosmwasm_std::HexBinary::from([2u8; 32]),
        },
    );
    t.advance(ESCALATION_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    let before = t.balance(&treasury);
    t.ok(
        &keeper,
        ExecuteMsg::ResolveExpired {
            did,
            service_id,
            denom,
            seq,
        },
    );
    pool += pool_part(fee(10 * PRICE));
    assert_eq!(
        t.balance(&treasury) - before,
        treasury_part(fee(10 * PRICE))
    );
    assert_eq!(t.cover_pool(UMEC), pool);
    t.check_invariants();
}

/// One delivery of `units` at `price`, which must be the registry price.
fn deliver_at(t: &mut Book, a: &Agent, service_id: &str, units: u64, price: u128) -> u64 {
    let nonce = t.next_nonce(a, service_id);
    let item = t.item(a, service_id, units, price, nonce);
    let operator = t.operators[service_id].clone();
    let (_, result) = t.record_as(&operator, vec![item]);
    assert!(result.rejected.is_empty(), "{:?}", result.rejected);
    result.recorded[0].seq
}

/// The pool's share is rounded down, so the treasury takes an odd base unit,
/// in a batch too.
#[test]
fn the_share_rounds_down_in_a_batch_too() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let owner = t.owner_two();
    t.set_price(SERVICE, TOOL, UMEC, Some(2_200));
    t.set_price(SERVICE_B, TOOL, UMEC, Some(2_200));
    let seq_a = deliver_at(&mut t, &a, SERVICE, 1, 2_200);
    let seq_b = deliver_at(&mut t, &a, SERVICE_B, 1, 2_200);
    // A fee of 11 per tab: 5 to the pool, 6 to the treasury.
    assert_eq!((fee(2_200), pool_part(fee(2_200))), (11, 5));
    let treasury = t.treasury.clone();
    let before = t.balance(&treasury);
    let item = |service_id: &str, through_seq| SettleItem {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        through_seq,
    };
    let res = t.ok_with(
        &owner,
        ExecuteMsg::SettleBatch {
            items: vec![item(SERVICE, seq_a), item(SERVICE_B, seq_b)],
        },
        &umec(4_400),
    );
    assert_eq!(t.balance(&treasury) - before, 12);
    assert_eq!(t.cover_pool(UMEC), 10);
    assert!(events_of(&res, kind::COVER_FUNDED).is_empty());
    t.check_invariants();
}

/// A denom without credit terms never pays cover, so its fees keep no share.
#[test]
fn a_denom_without_credit_keeps_no_share() {
    let (mut t, _) = Book::ready();
    let owner = t.owner_two();
    t.control_registry(common::doubles::RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![
            CollectionInfo {
                denom: UMEC.into(),
                address: t.collection.clone(),
            },
            CollectionInfo {
                denom: UUSDT.into(),
                address: t.collection.clone(),
            },
        ],
    });
    t.chain.fund(&owner, MEC, UUSDT);
    let treasury = t.treasury.clone();
    t.ok_with(
        &owner,
        ExecuteMsg::Prepay {
            service_id: SERVICE.into(),
            reference: "x402:usdt".into(),
        },
        &[coin(MEC, UUSDT)],
    );
    assert_eq!(t.chain.balance(&treasury, UUSDT), fee(MEC));
    assert_eq!(t.cover_pool(UUSDT), 0);
    t.check_invariants();
}

#[test]
fn anyone_funds_the_pool_with_one_coin_of_a_credit_denom() {
    let mut t = Book::new();
    let res = fund(&mut t, 3 * MEC);
    let e = one(&res, kind::COVER_FUNDED);
    assert_eq!(attr(e, k::BY), t.chain.account("team").as_str());
    assert_eq!(attr(e, k::AMOUNT), (3 * MEC).to_string());
    assert_eq!(attr(e, k::POOL), (3 * MEC).to_string());
    assert_eq!(t.cover_pool(UMEC), 3 * MEC);
    let res: tab_types::book::CoverPoolResponse =
        t.query(&QueryMsg::CoverPool { denom: UMEC.into() });
    assert_eq!(res.amount.u128(), 3 * MEC);

    let funder = t.chain.account("team");
    t.chain.fund(&funder, MEC, UUSDT);
    t.chain.fund(&funder, MEC, UMEC);
    assert_eq!(
        t.err(&funder, ExecuteMsg::FundCover {}),
        ContractError::Payment(PaymentError::NoFunds {})
    );
    assert_eq!(
        t.err_with(&funder, ExecuteMsg::FundCover {}, &[coin(MEC, UUSDT)]),
        ContractError::DenomWithoutCredit {
            denom: UUSDT.into()
        }
    );
    assert_eq!(
        t.err_with(
            &funder,
            ExecuteMsg::FundCover {},
            &[coin(1, UMEC), coin(1, UUSDT)]
        ),
        ContractError::Payment(PaymentError::MultipleDenoms {})
    );
    t.check_invariants();
}

// ------------------------------------------------------------------ claiming

#[test]
fn claim_cover_pays_the_service_and_the_person_still_owes_it() {
    let (mut t, a, seq) = delinquent(5, MEC);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let collection = t.collection.clone();
    let before = t.balance(&collection);
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(t.balance(&collection) - before, 5 * PRICE);
    assert_eq!(t.cover_pool(UMEC), MEC - 5 * PRICE);
    let e = one(&res, kind::COVER_PAID);
    assert_eq!(attr(e, k::AMOUNT), (5 * PRICE).to_string());
    assert_eq!(attr(e, k::TO), collection.as_str());
    assert_eq!(attr(e, k::COVERED), (5 * PRICE).to_string());
    assert_eq!(attr(e, k::POOL), (MEC - 5 * PRICE).to_string());
    assert_eq!(attr(e, k::BY), operator.as_str());
    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!(tab.covered.u128(), 5 * PRICE);

    // The person owes the same, stays delinquent, and every agent is blocked.
    assert_eq!(t.due(DID_TWO, SERVICE, seq).due.u128(), 5 * PRICE);
    assert_eq!(tab.delinquent_seq, Some(seq));
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 1);
    assert_eq!(
        t.deliver(&a, SERVICE, 1),
        RejectCode::PersonDelinquent.as_u16()
    );
    // Once per unpaid amount: nothing more to cover.
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::NothingToCover {}
    );
    // The service's owner may claim too; the person's settlement repays the pool.
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, seq, 5 * PRICE);
    let s = &result.settlements[0];
    adds_up(s);
    assert_eq!(
        (s.to_cover.u128(), s.to_service.u128(), s.fee.u128()),
        (5 * PRICE, 0, 0)
    );
    let e = one(&res, kind::COVER_REFILLED);
    assert_eq!(attr(e, k::AMOUNT), (5 * PRICE).to_string());
    assert_eq!(attr(e, k::COVERED), "0");
    assert_eq!(attr(e, k::POOL), MEC.to_string());
    assert_eq!(events_of(&res, kind::DELINQUENT_CLEARED).len(), 1);
    assert_eq!(t.cover_pool(UMEC), MEC);
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 0);
    assert_eq!(t.balance(&collection) - before, 5 * PRICE, "paid once");
    t.check_invariants();
}

#[test]
fn claim_cover_refusals() {
    let (mut t, a) = Book::ready();
    fund(&mut t, MEC);
    let operator = t.operator.clone();
    // No tab yet.
    assert!(matches!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::TabUnknown { .. }
    ));
    let seq = t.deliver_ok(&a, SERVICE, 2);
    // Not marked delinquent (and not yet overdue).
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::NotDelinquent {}
    );
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, seq));
    // Only the service's operator or owner, and no funds.
    assert!(matches!(
        t.err(&keeper, claim_msg(SERVICE)),
        ContractError::Unauthorized { .. }
    ));
    t.chain.fund(&operator, MEC, UMEC);
    assert_eq!(
        t.err_with(&operator, claim_msg(SERVICE), &umec(1)),
        ContractError::Payment(PaymentError::NonPayable {})
    );
    let service_owner = t.service_owner.clone();
    t.ok(&service_owner, claim_msg(SERVICE));
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 2 * PRICE);
}

#[test]
fn an_empty_pool_pays_nothing_and_a_top_up_pays_the_rest() {
    let (mut t, _, seq) = delinquent(10, 0);
    let operator = t.operator.clone();
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::NothingToCover {}
    );
    // Part of it, then the rest after the team tops the pool up.
    fund(&mut t, 4 * PRICE);
    t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 4 * PRICE);
    assert_eq!(t.cover_pool(UMEC), 0);
    fund(&mut t, MEC);
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::AMOUNT),
        (6 * PRICE).to_string()
    );
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 10 * PRICE);
    assert_eq!(t.due(DID_TWO, SERVICE, seq).due.u128(), 10 * PRICE);
    t.check_invariants();
}

/// At most the denom's tier-two baseline is covered on a tab at a time.
#[test]
fn a_tab_is_covered_up_to_the_baseline() {
    let (mut t, a) = Book::ready();
    fund(&mut t, 10 * MEC);
    // A limit grown to the ceiling, as history would grow it.
    {
        let book = t.book.clone();
        let now = t.now();
        let mut storage = t.chain.app.contract_storage_mut(&book);
        tab_book::state::LIMIT_CACHE
            .save(
                storage.as_mut(),
                (DID_TWO, UMEC),
                &tab_types::book::LimitCache {
                    tier: me_id::Tier::Credit,
                    value: Uint128::new(CEILING),
                    computed_at: now,
                    bonds_used: Some(vec![]),
                    by_owner: true,
                },
            )
            .unwrap();
    }
    let calls = (BASELINE / PRICE) as u64 + 50;
    let seq = t.deliver_ok(&a, SERVICE, calls);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, seq));
    assert!(t.due(DID_TWO, SERVICE, seq).due.u128() > BASELINE);
    let operator = t.operator.clone();
    t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), BASELINE);
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::NothingToCover {}
    );
    t.check_invariants();
}

/// Cover pays for the overdue deliveries of a delinquent tab, which no one
/// can dispute any more, wherever the mark is; one not yet due (an older one
/// under a longer window, or a later one) waits for a later claim. The
/// person's settlements pay the pool back first, and clearing the mark does
/// not need the whole covered amount back.
#[test]
fn cover_pays_for_overdue_deliveries_and_more_as_they_fall_due() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    fund(&mut t, MEC);
    // Delivery 1 under long windows, then the service shortens them.
    let long = ServiceInfo {
        service_id: SERVICE.into(),
        owner: t.service_owner.clone(),
        owner_did: "2612129999999".into(),
        operator: t.operator.clone(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: t.collection.clone(),
        }],
        settlement_window_secs: 2_000,
        dispute_window_secs: 1_500,
        tier: ServiceTier::Curated,
        paused: false,
        registered_at: t.now(),
    };
    t.put_service_info(long.clone());
    let first = t.deliver_ok(&a, SERVICE, 1);
    let first_due = t.deliveries(DID_TWO, SERVICE)[0].settle_by;
    t.put_service_info(ServiceInfo {
        settlement_window_secs: SETTLEMENT_WINDOW,
        dispute_window_secs: DISPUTE_WINDOW,
        ..long
    });
    let two = t.deliver_ok(&a, SERVICE, 2);
    t.advance(100);
    let three = t.deliver_ok(&a, SERVICE, 4);
    // Delivery 2 is overdue; 1 (long window) and 3 (recorded later) are not.
    t.advance(SETTLEMENT_WINDOW + 1 - 100);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, two));
    let operator = t.operator.clone();
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::AMOUNT),
        (2 * PRICE).to_string()
    );
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE)),
        ContractError::NothingToCover {}
    );
    // Delivery 3 falls due: a second claim covers it.
    t.advance(100);
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::AMOUNT),
        (4 * PRICE).to_string()
    );
    // Delivery 1 falls due last.
    t.advance(first_due - t.now() + 1);
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::AMOUNT),
        PRICE.to_string()
    );
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 7 * PRICE);

    // Settling through the mark pays the pool 3 calls back and clears the
    // mark; the rest of the covered amount comes back from the next settlement.
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, two, 3 * PRICE);
    let s = &result.settlements[0];
    adds_up(s);
    assert_eq!((s.to_cover.u128(), s.to_service.u128()), (3 * PRICE, 0));
    assert_eq!(events_of(&res, kind::DELINQUENT_CLEARED).len(), 1);
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 4 * PRICE);
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, three, 4 * PRICE);
    adds_up(&result.settlements[0]);
    assert_eq!(result.settlements[0].to_cover.u128(), 4 * PRICE);
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 0);
    assert_eq!(t.cover_pool(UMEC), MEC);
    assert_eq!(first, 1);
    t.check_invariants();
}

/// A disputed delivery is settled through its dispute and a financed one
/// was paid by the vault: neither is covered, and a covered tab is not
/// financed until the pool has it back.
#[test]
fn disputed_and_financed_deliveries_are_never_covered() {
    let (mut t, a) = Book::ready();
    t.set_vault();
    fund(&mut t, MEC);
    let owner = t.owner_two();
    let financed = t.deliver_ok(&a, SERVICE, 1);
    t.finance(DID_TWO, SERVICE, financed).unwrap();
    let disputed = t.deliver_ok(&a, SERVICE, 2);
    let last = t.deliver_ok(&a, SERVICE, 3);
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: disputed,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        &umec(2 * PRICE),
    );
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, last));
    let operator = t.operator.clone();
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::AMOUNT),
        (3 * PRICE).to_string()
    );
    // The vault may not finance the covered tab now.
    assert!(matches!(
        contract_err(t.finance(DID_TWO, SERVICE, last).unwrap_err()),
        ContractError::CoveredTab {}
    ));
    // The settlement pays the vault its face, the pool its part, and nothing else is owed.
    let due = t.due(DID_TWO, SERVICE, last);
    assert_eq!((due.due.u128(), due.financed.u128()), (4 * PRICE, PRICE));
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, last, 4 * PRICE);
    let s = &result.settlements[0];
    adds_up(s);
    assert_eq!(
        (s.to_vault.u128(), s.to_cover.u128(), s.to_service.u128()),
        (PRICE, 3 * PRICE, 0)
    );
    t.check_invariants();
}

/// A partial settlement pays the pool back before the service, with no fee
/// on the pool's part; the rest pays the service minus the fee.
#[test]
fn settling_a_covered_tab_repays_the_pool_first() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    fund(&mut t, 2 * PRICE);
    let first = t.deliver_ok(&a, SERVICE, 3);
    let second = t.deliver_ok(&a, SERVICE, 4);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, second));
    let operator = t.operator.clone();
    t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), 2 * PRICE);

    // Delivery 1 (3 calls): 2 back to the pool, 1 to the service minus the fee.
    let collection = t.collection.clone();
    let before = t.balance(&collection);
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, first, 3 * PRICE);
    let s = &result.settlements[0];
    adds_up(s);
    assert_eq!(s.to_cover.u128(), 2 * PRICE);
    assert_eq!(s.fee.u128(), fee(PRICE));
    assert_eq!(t.balance(&collection) - before, PRICE - fee(PRICE));
    assert_eq!(attr(one(&res, kind::COVER_REFILLED), k::COVERED), "0");
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 1, "still delinquent");
    // Delivery 2 pays the service in full (minus the fee) and clears the mark.
    let (res, result) = t.settle(&owner, DID_TWO, SERVICE, second, 4 * PRICE);
    adds_up(&result.settlements[0]);
    assert_eq!(result.settlements[0].to_cover.u128(), 0);
    assert!(events_of(&res, kind::COVER_REFILLED).is_empty());
    assert_eq!(t.owner(DID_TWO).delinquent_tabs, 0);
    assert_eq!(
        t.cover_pool(UMEC),
        2 * PRICE + pool_part(fee(PRICE)) + pool_part(fee(4 * PRICE))
    );
    t.check_invariants();
}

/// The collection address cannot be paid: cover goes to the service's owner.
#[test]
fn cover_goes_to_the_owner_when_the_collection_cannot_be_paid() {
    let (mut t, _, _) = delinquent(2, MEC);
    let book = t.book.clone();
    t.control_registry(common::doubles::RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: book,
        }],
    });
    let operator = t.operator.clone();
    let service_owner = t.service_owner.clone();
    let before = t.balance(&service_owner);
    let res = t.ok(&operator, claim_msg(SERVICE));
    assert_eq!(
        attr(one(&res, kind::COVER_PAID), k::TO),
        service_owner.as_str()
    );
    assert_eq!(t.balance(&service_owner) - before, 2 * PRICE);
    t.check_invariants();
}

/// Only a service whose registry tier is curated when it claims may claim:
/// a permissionless one is refused, and so is a curated one demoted before
/// it claims, while a paused curated service may still claim what it is owed.
#[test]
fn only_a_curated_service_may_claim_and_a_paused_one_may() {
    let (mut t, a) = Book::ready();
    fund(&mut t, MEC);
    let (operator, _) = t.add_service(SERVICE_B, ServiceTier::Permissionless, 0);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let seq_a = t.deliver_ok(&a, SERVICE, 1);
    let seq_b = t.deliver_ok(&a, SERVICE_B, 1);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, seq_a));
    t.ok(&keeper, mark_msg(SERVICE_B, seq_b));
    assert_eq!(
        t.err(&operator, claim_msg(SERVICE_B)),
        ContractError::CoverNotCurated {
            service_id: SERVICE_B.into()
        }
    );
    // Curated when it delivered, demoted before it claims: refused.
    t.control_registry(common::doubles::RegistryControl::SetTier {
        service_id: SERVICE.into(),
        tier: ServiceTier::Permissionless,
    });
    let operator_a = t.operator.clone();
    assert_eq!(
        t.err(&operator_a, claim_msg(SERVICE)),
        ContractError::CoverNotCurated {
            service_id: SERVICE.into()
        }
    );
    assert_eq!(t.cover_pool(UMEC), MEC);
    // Curated again and paused: it may claim.
    t.control_registry(common::doubles::RegistryControl::SetTier {
        service_id: SERVICE.into(),
        tier: ServiceTier::Curated,
    });
    t.control_registry(common::doubles::RegistryControl::SetPaused {
        service_id: SERVICE.into(),
        paused: Some(true),
    });
    t.ok(&operator_a, claim_msg(SERVICE));
    assert_eq!(t.cover_pool(UMEC), MEC - PRICE);
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), PRICE);
    assert!(t.tab(DID_TWO, SERVICE_B).covered.is_zero());
    t.check_invariants();
}

/// A service the delinquent person owns never draws cover for their tab,
/// curated or not, whether its operator or its owner claims; the same
/// person's tab with a service someone else owns is covered as before, and
/// another person's tab with the person's own service is covered too.
#[test]
fn a_service_the_person_owns_never_draws_cover_for_their_tab() {
    let (mut t, a) = Book::ready();
    fund(&mut t, MEC);
    let (operator_b, _) = t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.set_service_owner_did(SERVICE_B, ServiceTier::Curated, DID_TWO);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let seq_a = t.deliver_ok(&a, SERVICE, 1);
    let seq_b = t.deliver_ok(&a, SERVICE_B, 2);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE, seq_a));
    t.ok(&keeper, mark_msg(SERVICE_B, seq_b));
    let own = ContractError::CoverOwnService {
        service_id: SERVICE_B.into(),
    };
    assert_eq!(t.err(&operator_b, claim_msg(SERVICE_B)), own);
    let owner_b = t.chain.account(&format!("owner {SERVICE_B}"));
    assert_eq!(t.err(&owner_b, claim_msg(SERVICE_B)), own);
    assert_eq!(t.cover_pool(UMEC), MEC);
    assert!(t.tab(DID_TWO, SERVICE_B).covered.is_zero());
    // The same person's tab with a service someone else owns: covered.
    let operator_a = t.operator.clone();
    t.ok(&operator_a, claim_msg(SERVICE));
    assert_eq!(t.tab(DID_TWO, SERVICE).covered.u128(), PRICE);
    // Once someone else owns it in the registry, it may claim.
    t.set_service_owner_did(SERVICE_B, ServiceTier::Curated, DID_TWO_B);
    t.ok(&operator_b, claim_msg(SERVICE_B));
    assert_eq!(t.tab(DID_TWO, SERVICE_B).covered.u128(), 2 * PRICE);
    assert_eq!(t.cover_pool(UMEC), MEC - 3 * PRICE);
    t.check_invariants();
}
