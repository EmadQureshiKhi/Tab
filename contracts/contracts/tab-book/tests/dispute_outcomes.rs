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
        attr(one(&res, kind::DISPUTE_ACCEPTED), k::REFUNDED),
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
        attr(one(&res, kind::DISPUTE_RULED), k::REFUNDED),
        (2 * PRICE).to_string()
    );
    assert_eq!(spent(&t, &a), 112 * PRICE);
    let res = t.ok(&curation, rule_msg(ruled_for_service, false));
    assert_eq!(attr(one(&res, kind::DISPUTE_RULED), k::REFUNDED), "0");
    assert_eq!(spent(&t, &a), 112 * PRICE);

    t.advance(ESCALATION_WINDOW.max(RESPONSE_WINDOW) + 1);
    let res = t.ok(&keeper, expire_msg(silent_service));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "refunded");
    assert_eq!(attr(e, k::REFUNDED), (3 * PRICE).to_string());
    assert_eq!(spent(&t, &a), 109 * PRICE);
    let res = t.ok(&keeper, expire_msg(silent_owner));
    let e = one(&res, kind::DISPUTE_EXPIRED);
    assert_eq!(attr(e, k::OUTCOME), "upheld");
    assert_eq!(attr(e, k::REFUNDED), "0");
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
