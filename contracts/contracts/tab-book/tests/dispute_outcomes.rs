//! How disputes end since tab-book 0.6.0: a refund gives the agent's cap
//! back, curation's silence splits the escrow, and a person who lost a
//! dispute loses the cap exemption for a while.

mod common;

use common::*;
use cosmwasm_std::{HexBinary, Uint128};
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::ExecuteMsg;
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};

fn open_msg(seq: u64) -> ExecuteMsg {
    ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: HexBinary::from([1u8; 32]),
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
        reason_hash: HexBinary::from([2u8; 32]),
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

/// A person with one agent capped at `cap`, authorised for SERVICE.
fn capped(cap: u128) -> (Book, Agent) {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    t.add_agent(&owner, &a, cap);
    t.authorise(&a, SERVICE, 100 * MEC);
    (t, a)
}

fn spent(t: &Book, a: &Agent) -> u128 {
    t.agent_info(&a.addr).caps[0].spent.u128()
}

// ------------------------------------------------------------------ a refund gives the cap back

/// The service accepts: the refund leaves the agent's spending, so the
/// agent can spend it again, and the event says how much.
#[test]
fn an_accepted_dispute_gives_the_agents_cap_back() {
    let (mut t, a) = capped(5 * PRICE);
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 3);
    let seq = t.deliver_ok(&a, SERVICE, 2);
    assert_eq!(spent(&t, &a), 5 * PRICE);
    assert_eq!(t.deliver(&a, SERVICE, 1), RejectCode::CapExceeded.as_u16());
    t.ok_with(&owner, open_msg(seq), &umec(2 * PRICE));
    let operator = t.operator.clone();
    let res = t.ok(&operator, accept_msg(seq));
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        (2 * PRICE).to_string()
    );
    assert_eq!(spent(&t, &a), 3 * PRICE);
    t.deliver_ok(&a, SERVICE, 2);
    assert_eq!(t.deliver(&a, SERVICE, 1), RejectCode::CapExceeded.as_u16());
    t.check_invariants();
}

/// Curation rules for the owner, or the service never answers: the same.
/// A release to the service gives nothing back.
#[test]
fn every_refund_and_no_release_gives_the_cap_back() {
    let (mut t, a) = capped(200 * PRICE);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let curation = t.curation.clone();
    let keeper = t.chain.account("keeper");
    // Enough undisputed volume that four disputes fit the dispute cap.
    t.deliver_ok(&a, SERVICE, 100);
    let ruled_for_owner = t.deliver_ok(&a, SERVICE, 2);
    let silent_service = t.deliver_ok(&a, SERVICE, 3);
    let ruled_for_service = t.deliver_ok(&a, SERVICE, 4);
    let silent_owner = t.deliver_ok(&a, SERVICE, 5);
    for seq in [
        ruled_for_owner,
        silent_service,
        ruled_for_service,
        silent_owner,
    ] {
        let amount = t.deliveries(DID_TWO, SERVICE)[seq as usize - 1].amount;
        t.ok_with(&owner, open_msg(seq), &umec(amount.u128()));
    }
    for seq in [ruled_for_owner, ruled_for_service, silent_owner] {
        t.ok(&operator, contest_msg(seq));
    }
    for seq in [ruled_for_owner, ruled_for_service] {
        t.ok(&owner, escalate_msg(seq));
    }
    assert_eq!(spent(&t, &a), 114 * PRICE);

    let res = t.ok(&curation, rule_msg(ruled_for_owner, true));
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        (2 * PRICE).to_string()
    );
    assert_eq!(spent(&t, &a), 112 * PRICE);
    let res = t.ok(&curation, rule_msg(ruled_for_service, false));
    one(&res, kind::DISPUTE_RULED);
    assert!(events_of(&res, kind::DISPUTE_REFUNDED).is_empty());
    assert_eq!(spent(&t, &a), 112 * PRICE);

    t.advance(ESCALATION_WINDOW.max(RESPONSE_WINDOW) + 1);
    let res = t.ok(&keeper, expire_msg(silent_service));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "refunded");
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        (3 * PRICE).to_string()
    );
    assert_eq!(spent(&t, &a), 109 * PRICE);
    let res = t.ok(&keeper, expire_msg(silent_owner));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "upheld");
    assert!(events_of(&res, kind::DISPUTE_REFUNDED).is_empty());
    assert_eq!(spent(&t, &a), 109 * PRICE);
    t.check_invariants();
}

/// The spending falls by the refund but never below zero, so a refund never fails on it.
#[test]
fn the_cap_given_back_never_goes_below_zero() {
    let (mut t, a) = capped(10 * PRICE);
    let owner = t.owner_two();
    let seq = t.deliver_ok(&a, SERVICE, 4);
    t.ok_with(&owner, open_msg(seq), &umec(4 * PRICE));
    {
        let book = t.book.clone();
        let mut storage = t.chain.app.contract_storage_mut(&book);
        tab_book::state::AGENT_SPENT
            .save(storage.as_mut(), (&a.addr, UMEC), &Uint128::new(PRICE))
            .unwrap();
    }
    let operator = t.operator.clone();
    t.ok(&operator, accept_msg(seq));
    assert_eq!(spent(&t, &a), 0);
    assert!(matches!(
        t.err(&operator, accept_msg(seq)),
        ContractError::DisputeStatus { .. }
    ));
}

// ------------------------------------------------------------------ a silent curation splits

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

/// Opens a dispute on `seq` for its whole amount, contests and escalates
/// it, and lets the ruling window pass.
fn escalated_and_expired(t: &mut Book, seq: u64) {
    let owner = t.owner_two();
    let amount = t.deliveries(DID_TWO, SERVICE)[seq as usize - 1].amount;
    t.ok_with(&owner, open_msg(seq), &umec(amount.u128()));
    let operator = t.operator.clone();
    t.ok(&operator, contest_msg(seq));
    t.ok(&owner, escalate_msg(seq));
    t.advance(RULING_WINDOW + 1);
}

/// Curation never rules: half the escrow goes back to the payer and half is
/// released to the service, with the protocol fee (and its cover share) on
/// that half only. The agent's spending falls by the refunded half.
#[test]
fn a_silent_curation_splits_the_escrow_in_half() {
    let (mut t, a) = capped(100 * PRICE);
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 20);
    let seq = t.deliver_ok(&a, SERVICE, 4);
    escalated_and_expired(&mut t, seq);
    let (collection, treasury) = (t.collection.clone(), t.treasury.clone());
    let before = (
        t.balance(&owner),
        t.balance(&collection),
        t.balance(&treasury),
    );
    let keeper = t.chain.account("keeper");
    let res = t.ok(&keeper, expire_msg(seq));
    let half = 2 * PRICE;
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "split");
    assert_eq!(attr(e, k::AMOUNT), (4 * PRICE).to_string());
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        half.to_string()
    );
    assert_eq!(attr(e, k::TO), collection.as_str());
    assert_eq!(t.balance(&owner) - before.0, half);
    assert_eq!(t.balance(&collection) - before.1, half - fee(half));
    assert_eq!(t.balance(&treasury) - before.2, treasury_part(fee(half)));
    assert_eq!(t.cover_pool(UMEC), fee(half) - treasury_part(fee(half)));
    let d = t.dispute(DID_TWO, SERVICE, seq);
    assert_eq!(d.status, tab_types::book::DisputeStatus::Split);
    assert_eq!(
        t.deliveries(DID_TWO, SERVICE)[seq as usize - 1].state,
        tab_types::book::DeliveryState::Split
    );
    let stats: tab_types::book::ServiceStatsResponse =
        t.query(&tab_types::book::QueryMsg::ServiceStats {
            service_id: SERVICE.into(),
        });
    assert_eq!(
        (
            stats.lost_disputes,
            stats.upheld_disputes,
            stats.split_disputes,
            stats.open_disputes
        ),
        (0, 0, 1, 0)
    );
    assert_eq!(spent(&t, &a), 22 * PRICE);
    // The split delivery stays out of what is due; the rest settles.
    assert_eq!(t.due(DID_TWO, SERVICE, seq).due.u128(), 20 * PRICE);
    t.settle(&owner, DID_TWO, SERVICE, seq, 20 * PRICE);
    t.check_invariants();
}

/// An odd escrow gives its odd base unit to the payer.
#[test]
fn an_odd_base_unit_goes_to_the_payer() {
    let (mut t, a) = capped(100 * PRICE);
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 20);
    let price = PRICE + 1;
    t.set_price(SERVICE, TOOL, UMEC, Some(price));
    let nonce = t.next_nonce(&a, SERVICE);
    let item = t.item(&a, SERVICE, 1, price, nonce);
    let operator = t.operator.clone();
    let (_, result) = t.record_as(&operator, vec![item]);
    let seq = result.recorded[0].seq;
    escalated_and_expired(&mut t, seq);
    let collection = t.collection.clone();
    let before = (t.balance(&owner), t.balance(&collection));
    let keeper = t.chain.account("keeper");
    let res = t.ok(&keeper, expire_msg(seq));
    let released = price / 2;
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        (price - released).to_string()
    );
    assert_eq!(t.balance(&owner) - before.0, price - released);
    assert_eq!(price - released, released + 1);
    assert_eq!(t.balance(&collection) - before.1, released - fee(released));
    t.check_invariants();
}

/// An escalated dispute on a financed delivery that curation never rules
/// on is refunded in full, as before: the vault books a refunded delivery
/// as its loss, and has no way to book half of one.
#[test]
fn a_financed_delivery_is_refunded_when_curation_is_silent() {
    let (mut t, a) = Book::ready();
    t.set_vault();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 20);
    let seq = t.deliver_ok(&a, SERVICE, 4);
    t.finance(DID_TWO, SERVICE, seq).unwrap();
    escalated_and_expired(&mut t, seq);
    let before = t.balance(&owner);
    let keeper = t.chain.account("keeper");
    let res = t.ok(&keeper, expire_msg(seq));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "refunded");
    assert_eq!(
        attr(one(&res, kind::DISPUTE_REFUNDED), k::AMOUNT),
        (4 * PRICE).to_string()
    );
    assert_eq!(t.balance(&owner) - before, 4 * PRICE);
    assert!(t
        .vault_calls()
        .iter()
        .any(|c| c.hook == "on_dispute_refund"));
    t.check_invariants();
}

// ------------------------------------------------------------------ a lost dispute takes the exemption away

fn lost_dispute_at(t: &Book) -> Option<u64> {
    t.owner(DID_TWO).lost_dispute_at
}

/// After losing a dispute, a person's tab with no open dispute no longer
/// opens one past the dispute cap until the cooldown has passed; within the
/// cap they still dispute as before.
#[test]
fn a_lost_dispute_takes_the_cap_exemption_away_for_the_cooldown() {
    let (mut t, a) = capped(1_000 * PRICE);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let curation = t.curation.clone();
    // Lose one: curation rules for the service.
    let lost = t.deliver_ok(&a, SERVICE, 1);
    t.ok_with(&owner, open_msg(lost), &umec(PRICE));
    t.ok(&operator, contest_msg(lost));
    t.ok(&owner, escalate_msg(lost));
    t.ok(&curation, rule_msg(lost, false));
    let at = t.now();
    assert_eq!(lost_dispute_at(&t), Some(at));
    t.settle(&owner, DID_TWO, SERVICE, lost, 0);

    // A dispute past the cap on a tab with no open dispute is refused now.
    let big = t.deliver_ok(&a, SERVICE, 5);
    assert_eq!(
        t.err_with(&owner, open_msg(big), &umec(5 * PRICE)),
        ContractError::DisputeCapExceeded {
            disputed: Uint128::new(5 * PRICE),
            unsettled: Uint128::new(5 * PRICE),
            cap_bps: 2_000,
        }
    );
    // Within the cap it is allowed.
    t.deliver_ok(&a, SERVICE, 100);
    t.ok_with(&owner, open_msg(big), &umec(5 * PRICE));
    t.ok(&operator, accept_msg(big));
    t.settle(&owner, DID_TWO, SERVICE, big + 1, 100 * PRICE);

    // Once the cooldown has passed, the exemption is back.
    t.advance(LOST_DISPUTE_COOLDOWN - (t.now() - at) - 1);
    let fresh = t.deliver_ok(&a, SERVICE, 5);
    assert!(matches!(
        t.err_with(&owner, open_msg(fresh), &umec(5 * PRICE)),
        ContractError::DisputeCapExceeded { .. }
    ));
    t.advance(1);
    t.ok_with(&owner, open_msg(fresh), &umec(5 * PRICE));
    t.check_invariants();
}

/// A loss is a dispute upheld for the service, by curation's ruling or by
/// the owner's silence after a contest; a refund or a split is not.
#[test]
fn only_a_dispute_upheld_for_the_service_is_a_loss() {
    let (mut t, a) = capped(1_000 * PRICE);
    let owner = t.owner_two();
    let operator = t.operator.clone();
    let keeper = t.chain.account("keeper");
    t.deliver_ok(&a, SERVICE, 100);
    let accepted = t.deliver_ok(&a, SERVICE, 1);
    let split = t.deliver_ok(&a, SERVICE, 2);
    for seq in [accepted, split] {
        let amount = t.deliveries(DID_TWO, SERVICE)[seq as usize - 1].amount;
        t.ok_with(&owner, open_msg(seq), &umec(amount.u128()));
    }
    t.ok(&operator, accept_msg(accepted));
    t.ok(&operator, contest_msg(split));
    t.ok(&owner, escalate_msg(split));
    t.advance(RULING_WINDOW + 1);
    t.ok(&keeper, expire_msg(split));
    assert_eq!(lost_dispute_at(&t), None);

    // The owner walks away after a contest: a loss.
    let silent = t.deliver_ok(&a, SERVICE, 1);
    t.ok_with(&owner, open_msg(silent), &umec(PRICE));
    t.ok(&operator, contest_msg(silent));
    t.advance(ESCALATION_WINDOW + 1);
    t.ok(&keeper, expire_msg(silent));
    assert_eq!(lost_dispute_at(&t), Some(t.now()));
    t.check_invariants();
}
