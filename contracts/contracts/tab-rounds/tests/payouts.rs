//! tab-rounds on the ME harness: `pay_lines`, retrying skipped lines, payees
//! whose ME ID cannot be read, re-reading approvers at quorum, and migration.

mod common;

use common::*;
use cosmwasm_schema::cw_serde;
use cosmwasm_std::{coins, Binary, Deps, DepsMut, Empty, Env, MessageInfo, Response, StdResult};
use cw_multi_test::{ContractWrapper, Executor};
use tab_rounds::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, OTHER_REGION, UMEC};
use tab_types::common::MigrateMsg;
use tab_types::rounds::{
    ExecuteMsg, LineState, ReturnRule, RoundStatus, SkipReason, MAX_APPROVE_WINDOW_SECS,
    MAX_PAY_WINDOW_SECS, MAX_ROUND_SECS,
};

// ------------------------------------------------------------------ liveness

#[test]
fn an_unreadable_payee_holds_up_only_its_own_line() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let (first, second, third) = (
        payees[0].0.clone(),
        payees[1].0.clone(),
        payees[2].0.clone(),
    );

    // The first payee's record carries a status me-id does not know; the
    // third payee's read fails outright. Neither is ever taken as "no ID".
    r.chain
        .dids
        .update(&first, |rec| rec.status = "DID_STATUS_SUSPENDED".into());
    r.chain.dids.fail(&third, INVALID_ADDRESS_ERROR);
    for limit in [None, Some(1)] {
        assert!(matches!(
            contract_err(r.pay(id, limit).unwrap_err()),
            ContractError::MeId(_)
        ));
    }
    for indices in [&[0][..], &[1, 2][..]] {
        assert!(matches!(
            contract_err(r.pay_lines(id, indices).unwrap_err()),
            ContractError::MeId(_)
        ));
    }
    assert_eq!(r.round(id).processed, 0, "failed calls change nothing");

    // The readable payee is paid around the others.
    let result = pay_result(&r.pay_lines(id, &[1]).unwrap());
    assert_eq!(
        (
            result.paid_count,
            result.cursor,
            result.processed,
            result.done
        ),
        (1, 0, 1, false)
    );
    assert_eq!(r.balance(&second), 10 * ONE);

    // Once the first record reads again, it is paid the same way.
    r.chain.dids.update(&first, |rec| {
        rec.status = "DID_STATUS_ACTIVE".into();
    });
    r.pay_lines(id, &[0]).unwrap();
    assert_eq!(r.balance(&first), 10 * ONE);
    r.assert_books();

    // The third line can wait only until pay_by, which is capped; then close returns it.
    let round = r.round(id);
    assert!(round.pay_by - round.created_at <= MAX_ROUND_SECS);
    assert_eq!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { from: round.pay_by }
    );
    r.at(round.pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (10 * ONE).to_string()
    );
    assert_eq!(r.balance(&third), 0);
    assert_eq!(r.lines(id)[2].state, LineState::Pending);
    assert_eq!(r.balance(&r.refund_to), 10 * ONE);
    r.assert_books();
}

#[test]
fn an_unknown_kyc_level_aborts_and_is_paid_around() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let did = r.lines(id)[0].did.clone();
    r.chain.dids.found(
        &payees[0].0,
        DidRecord::active(&did, 1, HOME_REGION).with_kyc_name("KYC_LEVEL_SIX"),
    );
    assert!(matches!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::MeId(_)
    ));
    r.pay_lines(id, &[1]).unwrap();
    assert_eq!(r.balance(&payees[1].0), 10 * ONE);
    r.assert_books();
}

#[test]
fn region_is_compared_exactly() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.chain.dids.update(&payees[0].0, |rec| {
        rec.region_id = HOME_REGION.to_uppercase()
    });
    let res = r.pay(id, None).unwrap();
    assert_eq!(only_attr(&res, "tab_line_skipped", "reason"), "region");
}

// ------------------------------------------------------------------ retrying skipped lines

#[test]
fn a_skipped_line_is_paid_later_until_the_round_closes() {
    let mut r = setup();
    let pool = 50 * ONE;
    let id = r.create(pool);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let (back, gone) = (payees[1].0.clone(), payees[2].0.clone());
    r.chain.dids.deactivate(&back);
    r.chain.dids.deactivate(&gone);

    let res = r.pay(id, None).unwrap();
    let result = pay_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.skipped_amount.u128(),
            result.processed,
            result.done
        ),
        (1, 2, 20 * ONE, 3, true)
    );
    assert_eq!(
        only_attr(&res, "tab_round_paid", "skipped_amount"),
        (20 * ONE).to_string()
    );
    r.assert_books();

    // The second payee is active again: a retry pays the line and moves its amount.
    r.chain.dids.update(&back, |rec| {
        rec.status = "DID_STATUS_ACTIVE".into();
    });
    let res = r.pay_lines(id, &[1]).unwrap();
    let result = pay_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.paid_amount.u128()
        ),
        (1, 0, 10 * ONE)
    );
    assert_eq!(r.balance(&back), 10 * ONE);
    let round = r.round(id);
    assert_eq!(
        (round.paid.u128(), round.skipped.u128(), round.processed),
        (20 * ONE, 10 * ONE, 3)
    );
    assert_eq!(r.lines(id)[1].state, LineState::Paid);
    r.assert_books();

    // A retry of a payee who still does not qualify keeps the line skipped, with its current reason.
    r.chain
        .dids
        .update(&gone, |rec| rec.region_id = OTHER_REGION.to_string());
    let res = r.pay_lines(id, &[2]).unwrap();
    assert_eq!(only_attr(&res, "tab_line_skipped", "reason"), "inactive");
    r.chain.dids.update(&gone, |rec| {
        rec.status = "DID_STATUS_ACTIVE".into();
    });
    let res = r.pay_lines(id, &[2]).unwrap();
    let result = pay_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.skipped_amount.u128()
        ),
        (0, 1, 10 * ONE)
    );
    assert_eq!(
        r.lines(id)[2].state,
        LineState::Skipped {
            reason: SkipReason::Region
        }
    );
    assert_eq!(
        r.round(id).skipped.u128(),
        10 * ONE,
        "a skip is counted once"
    );
    r.assert_books();

    // Every line is processed, but one is still skipped: the round closes
    // only from pay_by, and then the skip becomes final.
    let pay_by = r.round(id).pay_by;
    assert_eq!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { from: pay_by }
    );
    r.at(pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (30 * ONE).to_string()
    );
    assert_eq!(
        only_attr(&res, "tab_round_closed", "skipped"),
        (10 * ONE).to_string()
    );
    let round = r.round(id);
    assert_eq!(
        (
            round.paid.u128(),
            round.skipped.u128(),
            round.refunded.u128()
        ),
        (20 * ONE, 10 * ONE, 20 * ONE)
    );
    r.chain
        .dids
        .update(&gone, |rec| rec.region_id = HOME_REGION.to_string());
    assert!(matches!(
        contract_err(r.pay_lines(id, &[2]).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert_eq!(r.balance(&gone), 0);
    r.assert_books();
}

#[test]
fn a_round_paid_only_through_pay_lines_closes_early() {
    let mut r = setup();
    let id = r.create(40 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);

    let result = pay_result(&r.pay_lines(id, &[2, 1, 0]).unwrap());
    assert_eq!(
        (result.cursor, result.processed, result.done),
        (0, 3, true),
        "done follows the processed lines, not the cursor"
    );
    assert_eq!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::NothingToPay
    );
    assert!(r.now() < r.round(id).pay_by);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (10 * ONE).to_string()
    );
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

#[test]
fn skipped_lines_cannot_be_retried_from_pay_by() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.chain.dids.deactivate(&payees[0].0);
    r.pay(id, Some(1)).unwrap();
    let pay_by = r.round(id).pay_by;
    r.at(pay_by);
    assert_eq!(
        contract_err(r.pay_lines(id, &[0]).unwrap_err()),
        ContractError::PayWindowClosed { pay_by }
    );
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (20 * ONE).to_string()
    );
    assert_eq!(
        only_attr(&res, "tab_round_closed", "skipped"),
        (10 * ONE).to_string()
    );
    r.assert_books();
}

#[test]
fn pay_lines_refusals() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    assert_eq!(
        contract_err(r.pay_lines(id, &[0]).unwrap_err()),
        ContractError::InvalidStatus {
            action: "pay lines of".into(),
            status: "sealed".into()
        }
    );
    r.approve_quorum(id, &hash);
    let many: Vec<u32> = (0..51).collect();
    r.chain.dids.reset_reads();
    for (indices, want) in [
        (
            &[][..],
            ContractError::InvalidIndexCount { got: 0, max: 50 },
        ),
        (
            &many[..],
            ContractError::InvalidIndexCount { got: 51, max: 50 },
        ),
        (&[1, 0, 1][..], ContractError::DuplicateIndex { index: 1 }),
        (&[0, 3][..], ContractError::LineNotFound { index: 3 }),
    ] {
        assert_eq!(contract_err(r.pay_lines(id, indices).unwrap_err()), want);
    }
    assert_eq!(r.chain.dids.reads(), 0, "refused before any read");
    assert_eq!(
        contract_err(r.pay_lines(9, &[0]).unwrap_err()),
        ContractError::RoundNotFound { round_id: 9 }
    );
    let keeper = r.keeper.clone();
    assert!(matches!(
        contract_err(
            r.exec(
                &keeper,
                &ExecuteMsg::PayLines {
                    round_id: id,
                    indices: vec![0]
                },
                &coins(1, UMEC)
            )
            .unwrap_err()
        ),
        ContractError::Payment(_)
    ));
    // Any order works, and only the named lines move.
    let result = pay_result(&r.pay_lines(id, &[2, 0]).unwrap());
    assert_eq!(
        (result.paid_count, result.processed, result.done),
        (2, 2, false)
    );
    assert_eq!(r.balance(&payees[1].0), 0);
    r.assert_books();
}

// ------------------------------------------------------------------ approvers at quorum

#[test]
fn a_stale_approval_is_dropped_and_never_blocks_live_approvers() {
    for (name, reason, change) in [
        (
            "inactive",
            "inactive",
            Box::new(|r: &mut Rounds, a: &cosmwasm_std::Addr| r.chain.dids.deactivate(a))
                as Box<dyn Fn(&mut Rounds, &cosmwasm_std::Addr)>,
        ),
        (
            "no ME ID",
            "no_id",
            Box::new(|r: &mut Rounds, a: &cosmwasm_std::Addr| r.chain.dids.not_found(a)),
        ),
        (
            "KYC level 0",
            "kyc",
            Box::new(|r: &mut Rounds, a: &cosmwasm_std::Addr| r.chain.dids.set_level(a, 0)),
        ),
        (
            "another DID",
            "other_did",
            Box::new(|r: &mut Rounds, a: &cosmwasm_std::Addr| {
                r.chain
                    .dids
                    .update(a, |rec| rec.did = "2612139999999".into())
            }),
        ),
    ] {
        let mut r = setup();
        let id = r.create(20 * ONE);
        let payees = r.payees(2, 10 * ONE);
        let hash = r.draft(id, &payees);
        let (first, second, third) = (
            r.approvers[0].clone(),
            r.approvers[1].clone(),
            r.approvers[2].clone(),
        );
        r.approve(id, &first, &hash).unwrap();
        change(&mut r, &first);

        // The second approval would reach quorum: the stale first approval is
        // dropped instead, the second stands, and the round waits for one more.
        r.chain.dids.reset_reads();
        let res = r.approve(id, &second, &hash).unwrap();
        assert_eq!(
            r.chain.dids.reads(),
            2,
            "{name}: the sender once, then the earlier approver once"
        );
        let dropped = tab_events(&res, "tab_approval_dropped");
        assert_eq!(dropped.len(), 1, "{name}");
        assert_eq!(attr(dropped[0], "approver"), first.as_str(), "{name}");
        assert_eq!(attr(dropped[0], "did"), "2612131000001", "{name}");
        assert_eq!(attr(dropped[0], "reason"), reason, "{name}");
        assert_eq!(attr(dropped[0], "approvals"), "1", "{name}");
        assert_eq!(
            only_attr(&res, "tab_split_approved", "quorum_reached"),
            "false",
            "{name}"
        );
        let round = r.round(id);
        assert_eq!(
            (round.status, round.approvals),
            (RoundStatus::Sealed, 1),
            "{name}"
        );
        let approvals = r.approvals(id).approvals;
        assert_eq!(approvals.len(), 1, "{name}");
        assert_eq!(approvals[0].address, second, "{name}");

        // A second live approver completes the quorum without anyone revoking.
        let res = r.approve(id, &third, &hash).unwrap();
        assert!(tab_events(&res, "tab_approval_dropped").is_empty());
        assert_eq!(r.round(id).status, RoundStatus::Approved, "{name}");
        assert_eq!(r.round(id).approvals, 2, "{name}");
        r.pay(id, None).unwrap();
        r.assert_books();
    }
}

/// Regression: one stale approval once blocked every live approver.
#[test]
fn live_approvers_reach_quorum_past_a_stale_approval() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    let (a1, a2, a3) = (
        r.approvers[0].clone(),
        r.approvers[1].clone(),
        r.approvers[2].clone(),
    );
    r.approve(id, &a1, &hash).unwrap();
    r.chain.dids.deactivate(&a1);
    r.approve(id, &a2, &hash).unwrap();
    r.approve(id, &a3, &hash).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Approved);
    assert_eq!(r.round(id).approvals, 2);
}

/// Regression: an index paid by someone else no longer fails a keeper's batch.
#[test]
fn pay_lines_passes_over_a_line_paid_since_the_batch_was_built() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let other = r.chain.people.level_one.clone();
    r.exec(
        &other,
        &ExecuteMsg::PayLines {
            round_id: id,
            indices: vec![1],
        },
        &[],
    )
    .unwrap();
    let res = r.pay_lines(id, &[0, 1, 2]).unwrap();
    let result = pay_result(&res);
    assert_eq!((result.paid_count, result.done), (2, true));
    let paid: Vec<String> = tab_events(&res, "tab_line_paid")
        .iter()
        .map(|e| attr(e, "index"))
        .collect();
    assert_eq!(paid, vec!["0".to_string(), "2".to_string()]);
    // Only already-paid lines named: nothing to do.
    assert_eq!(
        contract_err(r.pay_lines(id, &[1, 2]).unwrap_err()),
        ContractError::NothingToPay
    );
    for (payee, amount) in &payees {
        assert_eq!(r.balance(payee), *amount);
    }
    r.assert_books();
}

/// Regression: early close once ended the retry window for a skipped payee.
#[test]
fn a_skipped_payee_keeps_its_retry_window_until_pay_by() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.chain.dids.deactivate(&payees[0].0);
    assert!(pay_result(&r.pay(id, None).unwrap()).done);

    // Every line is processed, but one is skipped: nobody can close early,
    // not even the beneficiary of the skipped share.
    let pay_by = r.round(id).pay_by;
    let refund_to = r.refund_to.clone();
    assert_eq!(
        contract_err(
            r.exec(&refund_to, &ExecuteMsg::CloseRound { round_id: id }, &[])
                .unwrap_err()
        ),
        ContractError::CannotCloseYet { from: pay_by }
    );
    // The payee is active again before pay_by and is paid.
    r.chain.dids.update(&payees[0].0, |rec| {
        rec.status = "DID_STATUS_ACTIVE".into();
    });
    r.at(r.now() + 5);
    let res = r.pay_lines(id, &[0]).unwrap();
    assert_eq!(only_attr(&res, "tab_line_paid", "index"), "0");
    assert_eq!(r.balance(&payees[0].0), 10 * ONE);
    // Now every line is paid, so the round closes early with nothing returned.
    let res = r.close(id).unwrap();
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "0");
    assert_eq!(r.balance(&r.refund_to), 0);
    r.assert_books();
}

#[test]
fn an_unreadable_approver_at_quorum_aborts_the_approval() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    let (first, second) = (r.approvers[0].clone(), r.approvers[1].clone());
    r.approve(id, &first, &hash).unwrap();
    r.chain.dids.fail(&first, INVALID_ADDRESS_ERROR);
    assert!(matches!(
        contract_err(r.approve(id, &second, &hash).unwrap_err()),
        ContractError::MeId(_)
    ));
    assert_eq!(r.round(id).approvals, 1);
}

// ------------------------------------------------------------------ third-party funds

/// From 0.4.0 a funder's money comes back to the funder: cancelling the
/// round no longer hands it to the creator's `refund_to`.
#[test]
fn third_party_funds_come_back_to_the_funder_when_the_creator_cancels() {
    let mut r = setup();
    let id = r.create(ONE);
    let funder = r.chain.people.level_one.clone();
    let funder_before = r.balance(&funder);
    r.fund(id, &funder, &coins(100 * ONE, UMEC)).unwrap();
    let creator = r.creator.clone();
    let res = r.cancel(id, &creator).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_cancelled", "returned"),
        (101 * ONE).to_string()
    );
    assert_eq!(only_attr(&res, "tab_round_cancelled", "skipped"), "0");
    assert_eq!(r.balance(&r.refund_to), ONE);
    assert_eq!(r.balance(&funder), funder_before);
    r.assert_books();
}

/// A round created before 0.4.0 keeps today's rule after the upgrade, even
/// for funds added after it: everything returned goes to `refund_to`, and no
/// contribution is recorded or reported.
#[test]
fn a_round_created_before_0_4_0_returns_third_party_funds_to_refund_to() {
    let mut r = setup();
    let funder = r.chain.people.level_one.clone();
    for cancel in [true, false] {
        let id = r.create(ONE);
        r.fund(id, &funder, &coins(3 * ONE, UMEC)).unwrap();
        r.store_as_v030(&[id]);
        assert_eq!(r.round(id).return_rule, ReturnRule::RefundTo);
        assert_eq!(r.round_response(id).contributions, None);
        // Funded again under the new code: still on the creator's terms.
        let res = r.fund(id, &funder, &coins(2 * ONE, UMEC)).unwrap();
        assert!(tab_events(&res, "tab_round_contribution").is_empty());
        let funder_before = r.balance(&funder);
        let treasury_before = r.balance(&r.refund_to);
        let res = if cancel {
            let creator = r.creator.clone();
            r.cancel(id, &creator).unwrap()
        } else {
            let round = r.round(id);
            r.at(round.approve_by);
            r.close(id).unwrap()
        };
        assert!(tab_events(&res, "tab_contribution_returned").is_empty());
        assert_eq!(r.balance(&r.refund_to) - treasury_before, 6 * ONE);
        assert_eq!(r.balance(&funder), funder_before);
        assert_eq!(r.round(id).funders, 0);
    }
    r.assert_books();
}

#[test]
fn the_pay_window_cap_bounds_every_round() {
    let mut r = setup();
    let mut args = r.args();
    args.approve_by = r.now() + MAX_APPROVE_WINDOW_SECS;
    args.pay_by = args.approve_by + MAX_PAY_WINDOW_SECS;
    let id = r.create_with(&args, ONE);
    let round = r.round(id);
    assert_eq!(round.pay_by - round.created_at, MAX_ROUND_SECS);
    r.at(round.pay_by);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to), ONE);
}

/// `create_round` refuses a blocked `refund_to`, but the chain's blocked list
/// may grow. A pool whose `refund_to` can no longer be paid returns to the
/// creator instead of failing every close and cancel.
#[test]
fn a_pool_returns_to_the_creator_when_refund_to_became_unpayable() {
    use cosmwasm_std::Api;
    let mut r = setup();
    let blocked = tab_testing::MeApi::new()
        .addr_humanize(&tab_types::accounts::module_account_canonical(
            tab_types::accounts::BLOCKED_MODULE_ACCOUNTS[0],
        ))
        .unwrap();
    for cancel in [true, false] {
        let id = r.create(ONE);
        {
            let contract = r.addr.clone();
            let mut storage = r.chain.app.contract_storage_mut(&contract);
            let mut round = tab_rounds::state::ROUNDS
                .load(storage.as_ref(), id)
                .unwrap();
            round.refund_to = blocked.clone();
            tab_rounds::state::ROUNDS
                .save(storage.as_mut(), id, &round)
                .unwrap();
        }
        let creator = r.creator.clone();
        let before = r.balance(&creator);
        let (res, kind) = if cancel {
            (r.cancel(id, &creator).unwrap(), "tab_round_cancelled")
        } else {
            let round = r.round(id);
            r.at(round.approve_by);
            (r.close(id).unwrap(), "tab_round_closed")
        };
        assert_eq!(only_attr(&res, kind, "refund_to"), creator.to_string());
        assert_eq!(r.balance(&creator) - before, ONE);
        assert_eq!(r.balance(&blocked), 0);
    }
    r.assert_books();
}

// ------------------------------------------------------------------ migration

#[cw_serde]
struct StampMsg {
    contract: String,
    version: String,
}

fn stamp_instantiate(deps: DepsMut, _: Env, _: MessageInfo, msg: StampMsg) -> StdResult<Response> {
    cw2::set_contract_version(deps.storage, msg.contract, msg.version)?;
    Ok(Response::new())
}

fn stamp_execute(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
    Ok(Response::new())
}

fn stamp_query(_: Deps, _: Env, _: Empty) -> StdResult<Binary> {
    Ok(Binary::default())
}

#[test]
fn migrate_takes_only_tab_rounds_and_never_goes_back() {
    let mut r = setup();
    let stamp = r
        .chain
        .app
        .store_code(Box::new(ContractWrapper::new_with_empty(
            stamp_execute,
            stamp_instantiate,
            stamp_query,
        )));
    let admin = r.admin.clone();
    let stamped = |r: &mut Rounds, contract: &str, version: &str| {
        r.chain
            .app
            .instantiate_contract(
                stamp,
                admin.clone(),
                &StampMsg {
                    contract: contract.into(),
                    version: version.into(),
                },
                &[],
                "stamp",
                Some(admin.to_string()),
            )
            .unwrap()
    };
    let other = stamped(&mut r, "tab-book", "0.1.0");
    let newer = stamped(&mut r, "tab-rounds", "9.0.0");
    let older = stamped(&mut r, "tab-rounds", "0.0.9");
    // 0.2.0 shares 0.3.0's reading rules, but every network runs 0.3.0, so
    // this code migrates only from 0.3.0 on.
    let before_floor = stamped(&mut r, "tab-rounds", "0.2.0");
    let floor = stamped(&mut r, "tab-rounds", "0.3.0");
    // At the same version, with no config this code can read.
    let same = stamped(&mut r, "tab-rounds", env!("CARGO_PKG_VERSION"));
    let code = r.code_id;
    let err = r
        .chain
        .app
        .migrate_contract(admin.clone(), same, &MigrateMsg {}, code)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MigrateLayout {
            version: env!("CARGO_PKG_VERSION").into()
        }
    );

    let err = r
        .chain
        .app
        .migrate_contract(admin.clone(), other, &MigrateMsg {}, code)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MigrateWrongContract {
            contract: "tab-book".into()
        }
    );
    let err = r
        .chain
        .app
        .migrate_contract(admin.clone(), newer, &MigrateMsg {}, code)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MigrateDowngrade {
            from: "9.0.0".into(),
            to: env!("CARGO_PKG_VERSION").into()
        }
    );
    for (stamp, version) in [(older, "0.0.9"), (before_floor, "0.2.0")] {
        let err = r
            .chain
            .app
            .migrate_contract(admin.clone(), stamp, &MigrateMsg {}, code)
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::MigrateUnsupported {
                from: version.into(),
                oldest: "0.3.0".into()
            }
        );
    }
    r.chain
        .app
        .migrate_contract(admin, floor.clone(), &MigrateMsg {}, code)
        .unwrap();
    let info = cw2::query_contract_info(&r.chain.app.wrap(), &floor).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}
