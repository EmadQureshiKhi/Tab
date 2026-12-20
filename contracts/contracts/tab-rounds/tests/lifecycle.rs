//! tab-rounds on the ME harness: the round lifecycle, payouts, skips, refunds
//! and the money invariants.

mod common;

use common::*;
use cosmwasm_std::{coins, Addr, HexBinary, Uint128};
use cw_multi_test::Executor;
use serde::Deserialize;
use tab_rounds::ContractError;
use tab_testing::{DidRecord, HOME_REGION, OTHER_REGION, UMEC};
use tab_types::common::MigrateMsg;
use tab_types::rounds::{
    ConfigResponse, InstantiateMsg, LineInput, LineState, QueryMsg, RoundStatus, SkipReason,
};

// ------------------------------------------------------------------ instantiate and migrate

#[test]
fn instantiate_records_config_and_version() {
    let r = setup_with_chunk(7);
    let config: ConfigResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(&r.addr, &QueryMsg::Config {})
        .unwrap();
    assert_eq!(config.max_chunk, 7);
    let info = cw2::query_contract_info(&r.chain.app.wrap(), &r.addr).unwrap();
    assert_eq!(
        (info.contract.as_str(), info.version.as_str()),
        ("tab-rounds", env!("CARGO_PKG_VERSION"))
    );
}

#[test]
fn instantiate_refuses_a_zero_chunk_and_funds() {
    let mut r = setup();
    let admin = r.admin.clone();
    let err = r
        .chain
        .app
        .instantiate_contract(
            r.code_id,
            admin.clone(),
            &InstantiateMsg { max_chunk: 0 },
            &[],
            "zero",
            None,
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::ZeroChunk);

    let rich = r.creator.clone();
    let err = r
        .chain
        .app
        .instantiate_contract(
            r.code_id,
            rich,
            &InstantiateMsg { max_chunk: 100 },
            &coins(1, UMEC),
            "paid",
            None,
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn admin_can_migrate() {
    let mut r = setup();
    let (admin, addr) = (r.admin.clone(), r.addr.clone());
    r.chain
        .app
        .migrate_contract(admin, addr, &MigrateMsg {}, r.code_id)
        .unwrap();
}

// ------------------------------------------------------------------ the full round

#[test]
fn happy_path_five_payees_three_approvers_quorum_two() {
    let mut r = setup();
    let pool = 1_000 * ONE;
    let creator_before = r.balance(&r.creator);

    r.chain.dids.reset_reads();
    let id = r.create(pool);
    assert_eq!(id, 1, "round ids start at 1");
    // The creator and three approvers, each read once.
    assert_eq!(r.chain.dids.reads(), 4);
    assert_eq!(r.balance(&r.creator), creator_before - pool);
    let round = r.round(id);
    assert_eq!(round.status, RoundStatus::Open);
    assert_eq!(round.creator_did, "2612120000001");
    assert_eq!(round.min_kyc, 1, "min_kyc defaults to 1");
    assert_eq!(round.approvers.len(), 3);
    assert_eq!(round.approvers[2].did, "2612131000003");

    let payees: Vec<(Addr, u128)> = [100, 150, 200, 50, 25]
        .into_iter()
        .map(|mec| (r.payee(1), mec * ONE))
        .collect();
    let total: u128 = payees.iter().map(|(_, a)| a).sum();
    let before: Vec<u128> = payees.iter().map(|(a, _)| r.balance(a)).collect();

    let proposed = r.propose(id).unwrap();
    assert_eq!(
        only_attr(&proposed, "tab_split_proposed", "split_version"),
        "1"
    );
    assert_eq!(
        only_attr(&proposed, "tab_split_proposed", "records_hash"),
        HexBinary::from(RECORDS_HASH).to_hex()
    );
    r.chain.dids.reset_reads();
    let appended = r.append(id, line_inputs(&payees)).unwrap();
    assert_eq!(r.chain.dids.reads(), 5);
    assert_eq!(only_attr(&appended, "tab_lines_appended", "count"), "5");
    assert_eq!(
        only_attr(&appended, "tab_lines_appended", "total"),
        total.to_string()
    );
    r.chain.dids.reset_reads();
    let sealed = r.seal(id).unwrap();
    assert_eq!(r.chain.dids.reads(), 0, "sealing reads no ME ID");
    let hash = HexBinary::from_hex(&only_attr(&sealed, "tab_split_sealed", "split_hash")).unwrap();
    assert_eq!(hash, expected_hash(id, 1, &payees));
    assert_eq!(r.round(id).split_hash, Some(hash.clone()));
    assert_eq!(r.round(id).status, RoundStatus::Sealed);

    let first = r.approvers[0].clone();
    let res = r.approve(id, &first, &hash).unwrap();
    assert_eq!(only_attr(&res, "tab_split_approved", "approvals"), "1");
    assert_eq!(
        only_attr(&res, "tab_split_approved", "quorum_reached"),
        "false"
    );
    assert_eq!(
        only_attr(&res, "tab_split_approved", "did"),
        "2612131000001"
    );
    assert_eq!(r.round(id).status, RoundStatus::Sealed);
    let second = r.approvers[1].clone();
    let res = r.approve(id, &second, &hash).unwrap();
    assert_eq!(
        only_attr(&res, "tab_split_approved", "quorum_reached"),
        "true"
    );
    let round = r.round(id);
    assert_eq!((round.status, round.approvals), (RoundStatus::Approved, 2));
    let approvals = r.approvals(id);
    assert_eq!(approvals.split_version, 1);
    assert_eq!(approvals.approvals.len(), 2);

    // A third approval after quorum has nothing left to approve.
    let third = r.approvers[2].clone();
    let err = r.approve(id, &third, &hash).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidStatus { .. }
    ));
    r.assert_books();

    r.chain.dids.reset_reads();
    let res = r.pay(id, None).unwrap();
    assert_eq!(r.chain.dids.reads(), 5, "each payee read once");
    let result = pay_result(&res);
    assert_eq!(
        (
            result.round_id,
            result.cursor,
            result.paid_count,
            result.skipped_count,
            result.paid_amount.u128(),
            result.done
        ),
        (id, 5, 5, 0, total, true)
    );
    assert_eq!(only_attr(&res, "tab_round_paid", "done"), "true");
    assert!(tab_events(&res, "tab_line_skipped").is_empty());
    for ((payee, amount), was) in payees.iter().zip(&before) {
        assert_eq!(r.balance(payee), was + amount);
    }
    assert!(r.lines(id).iter().all(|line| line.state == LineState::Paid));
    r.assert_books();

    let refund_before = r.balance(&r.refund_to);
    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (pool - total).to_string()
    );
    assert_eq!(only_attr(&res, "tab_round_closed", "skipped"), "0");
    assert_eq!(
        only_attr(&res, "tab_round_closed", "refund_to"),
        r.refund_to.as_str()
    );
    assert_eq!(r.balance(&r.refund_to), refund_before + pool - total);
    let round = r.round(id);
    assert_eq!(round.status, RoundStatus::Closed);
    assert_eq!(
        (
            round.paid.u128(),
            round.skipped.u128(),
            round.refunded.u128()
        ),
        (total, 0, pool - total)
    );
    r.assert_books();
    assert_eq!(r.balance(&r.addr), 0);

    let err = r.close(id).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidStatus { .. }
    ));
}

#[derive(Deserialize)]
struct Golden {
    splits: Vec<GoldenSplit>,
}

#[derive(Deserialize)]
struct GoldenSplit {
    round_id: String,
    split_version: String,
    lines: Vec<GoldenLine>,
    hash_hex: String,
}

#[derive(Deserialize)]
struct GoldenLine {
    address: String,
    amount: String,
    note_hash: String,
}

#[test]
fn sealed_hash_matches_the_golden_vector() {
    let golden: Golden = cosmwasm_std::from_json(include_str!(
        "../../../packages/tab-types/golden/claims.json"
    ))
    .unwrap();
    let case = golden
        .splits
        .iter()
        .find(|s| s.round_id == "1" && s.split_version == "1")
        .expect("the golden file has a split for round 1, version 1");

    let mut r = setup();
    let mut total = 0u128;
    let mut lines = Vec::new();
    for (i, line) in case.lines.iter().enumerate() {
        r.chain.dids.found(
            &line.address,
            DidRecord::active(&format!("261215000000{i}"), 1, HOME_REGION),
        );
        let amount: u128 = line.amount.parse().unwrap();
        total += amount;
        lines.push(LineInput {
            address: line.address.clone(),
            amount: Uint128::new(amount),
            note_hash: HexBinary::from_hex(&line.note_hash).unwrap(),
        });
    }
    let id = r.create(total);
    assert_eq!(id, 1);
    r.propose(id).unwrap();
    r.append(id, lines).unwrap();
    let res = r.seal(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_split_sealed", "split_hash"),
        case.hash_hex
    );
}

// ------------------------------------------------------------------ skips at payout

#[test]
fn payee_inactive_between_seal_and_pay_is_skipped_and_refunded() {
    let mut r = setup();
    let pool = 100 * ONE;
    let id = r.create(pool);
    let payees = r.payees(3, 20 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);

    let gone = payees[1].0.clone();
    let gone_before = r.balance(&gone);
    r.chain.dids.deactivate(&gone);

    let res = r.pay(id, None).unwrap();
    let result = pay_result(&res);
    assert_eq!(
        (
            result.paid_count,
            result.skipped_count,
            result.paid_amount.u128()
        ),
        (2, 1, 40 * ONE)
    );
    let skipped = tab_events(&res, "tab_line_skipped");
    assert_eq!(skipped.len(), 1);
    assert_eq!(attr(skipped[0], "index"), "1");
    assert_eq!(attr(skipped[0], "address"), gone.as_str());
    assert_eq!(attr(skipped[0], "amount"), (20 * ONE).to_string());
    assert_eq!(attr(skipped[0], "reason"), "inactive");
    assert_eq!(
        r.balance(&gone),
        gone_before,
        "an inactive ID is never paid"
    );
    assert_eq!(
        r.lines(id)[1].state,
        LineState::Skipped {
            reason: SkipReason::Inactive
        }
    );
    r.assert_books();

    // A skipped line keeps its retry window, so the round closes from pay_by.
    let pay_by = r.round(id).pay_by;
    assert_eq!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { from: pay_by }
    );
    r.at(pay_by);
    let res = r.close(id).unwrap();
    // The skipped line and the unallocated 40 MEC go back.
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (60 * ONE).to_string()
    );
    assert_eq!(
        only_attr(&res, "tab_round_closed", "skipped"),
        (20 * ONE).to_string()
    );
    let round = r.round(id);
    assert_eq!(
        (
            round.paid.u128(),
            round.skipped.u128(),
            round.refunded.u128()
        ),
        (40 * ONE, 20 * ONE, 40 * ONE)
    );
    assert_eq!(r.balance(&r.refund_to), 60 * ONE);
    r.assert_books();
}

#[test]
fn payee_region_or_kyc_change_or_lost_id_is_skipped() {
    let mut r = setup();
    let mut args = r.args();
    args.min_kyc = Some(2);
    let id = r.create_with(&args, 100 * ONE);
    let payees: Vec<(Addr, u128)> = (0..5).map(|_| (r.payee(2), 10 * ONE)).collect();
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);

    let moved = payees[0].0.clone();
    let downgraded = payees[1].0.clone();
    let lost = payees[2].0.clone();
    let both = payees[3].0.clone();
    r.chain
        .dids
        .update(&moved, |rec| rec.region_id = OTHER_REGION.to_string());
    r.chain.dids.set_level(&downgraded, 1);
    r.chain.dids.not_found(&lost);
    // Inactive and moved: the first failing check names the reason.
    r.chain.dids.deactivate(&both);
    r.chain
        .dids
        .update(&both, |rec| rec.region_id = OTHER_REGION.to_string());

    let res = r.pay(id, None).unwrap();
    let reasons: Vec<(String, String)> = tab_events(&res, "tab_line_skipped")
        .iter()
        .map(|e| (attr(e, "index"), attr(e, "reason")))
        .collect();
    assert_eq!(
        reasons,
        vec![
            ("0".to_string(), "region".to_string()),
            ("1".to_string(), "kyc".to_string()),
            ("2".to_string(), "no_id".to_string()),
            ("3".to_string(), "inactive".to_string()),
        ]
    );
    let result = pay_result(&res);
    assert_eq!((result.paid_count, result.skipped_count), (1, 4));
    let states: Vec<LineState> = r.lines(id).into_iter().map(|l| l.state).collect();
    assert_eq!(
        states,
        vec![
            LineState::Skipped {
                reason: SkipReason::Region
            },
            LineState::Skipped {
                reason: SkipReason::Kyc
            },
            LineState::Skipped {
                reason: SkipReason::NoId
            },
            LineState::Skipped {
                reason: SkipReason::Inactive
            },
            LineState::Paid,
        ]
    );
    let pay_by = r.round(id).pay_by;
    r.at(pay_by);
    r.close(id).unwrap();
    let round = r.round(id);
    assert_eq!(
        (
            round.paid.u128(),
            round.skipped.u128(),
            round.refunded.u128()
        ),
        (10 * ONE, 40 * ONE, 50 * ONE)
    );
    r.assert_books();
}

#[test]
fn a_kyc_upgrade_after_sealing_is_still_paid() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.chain.dids.set_level(&payees[0].0, 2);
    let result = pay_result(&r.pay(id, None).unwrap());
    assert_eq!(result.paid_count, 1);
    r.assert_books();
}

#[test]
fn a_payee_address_holding_another_did_is_skipped() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let payee = payees[0].0.clone();
    let recorded = r.lines(id)[0].did.clone();
    r.chain
        .dids
        .update(&payee, |rec| rec.did = "2612159999999".to_string());

    let res = r.pay(id, None).unwrap();
    assert_eq!(only_attr(&res, "tab_line_skipped", "reason"), "no_id");
    assert_eq!(
        r.balance(&payee),
        0,
        "the ME ID the line was approved for is gone"
    );
    assert_eq!(r.lines(id)[0].did, recorded, "the line keeps its DID");
    r.assert_books();
}

#[test]
fn a_did_moving_to_another_payee_address_is_not_paid_twice() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let (first, second) = (payees[0].0.clone(), payees[1].0.clone());
    let first_did = r.lines(id)[0].did.clone();

    let result = pay_result(&r.pay(id, Some(1)).unwrap());
    assert_eq!(result.paid_count, 1);
    // Between two pay calls the first payee's ME ID moves to the second address.
    r.chain.dids.not_found(&first);
    r.chain
        .dids
        .found(&second, DidRecord::active(&first_did, 1, HOME_REGION));
    let res = r.pay(id, None).unwrap();
    assert_eq!(only_attr(&res, "tab_line_skipped", "reason"), "no_id");
    assert_eq!(r.balance(&first), 10 * ONE);
    assert_eq!(r.balance(&second), 0, "one DID, one payment per round");
    r.assert_books();
}

#[test]
fn an_all_skipped_call_moves_the_cursor_and_sends_nothing() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    for (payee, _) in &payees {
        r.chain.dids.deactivate(payee);
    }
    let res = r.pay(id, Some(2)).unwrap();
    let result = pay_result(&res);
    assert_eq!(
        (
            result.cursor,
            result.paid_count,
            result.skipped_count,
            result.done
        ),
        (2, 0, 2, false)
    );
    assert!(
        !res.events.iter().any(|e| e.ty == "transfer"),
        "no bank transfer when nothing is paid"
    );
    assert_eq!(r.balance(&r.addr), 30 * ONE);
    r.assert_books();
}

// ------------------------------------------------------------------ deadlines and refunds

#[test]
fn quorum_not_met_then_close_refunds_the_pool() {
    let mut r = setup();
    let pool = 50 * ONE;
    let id = r.create(pool);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    let first = r.approvers[0].clone();
    r.approve(id, &first, &hash).unwrap();

    let err = r.close(id).unwrap_err();
    let approve_by = r.round(id).approve_by;
    assert_eq!(
        contract_err(err),
        ContractError::CannotCloseYet { from: approve_by }
    );

    r.at(approve_by);
    let second = r.approvers[1].clone();
    let err = r.approve(id, &second, &hash).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ApprovalWindowClosed { approve_by }
    );
    let err = r.pay(id, None).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidStatus { .. }
    ));

    r.chain.dids.reset_reads();
    let res = r.close(id).unwrap();
    assert_eq!(r.chain.dids.reads(), 0, "refunds read no ME ID");
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        pool.to_string()
    );
    assert_eq!(r.balance(&r.refund_to), pool);
    let round = r.round(id);
    assert_eq!(round.status, RoundStatus::Closed);
    assert_eq!(round.refunded.u128(), pool);
    r.assert_books();
}

#[test]
fn a_round_that_never_drafts_can_close_after_approve_by() {
    let mut r = setup();
    let id = r.create(5 * ONE);
    let approve_by = r.round(id).approve_by;
    r.at(approve_by);
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to), 5 * ONE);
    r.assert_books();
}

#[test]
fn cancel_before_quorum_refunds_in_full() {
    for stage in ["open", "drafting", "sealed with one approval"] {
        let mut r = setup();
        let pool = 40 * ONE;
        let id = r.create(pool);
        let funder = r.chain.people.level_one.clone();
        r.fund(id, &funder, &coins(5 * ONE, UMEC)).unwrap();
        let funder_before = r.balance(&funder);
        if stage != "open" {
            let payees = r.payees(2, 10 * ONE);
            r.propose(id).unwrap();
            r.append(id, line_inputs(&payees)).unwrap();
            if stage.starts_with("sealed") {
                let res = r.seal(id).unwrap();
                let hash = HexBinary::from_hex(&only_attr(&res, "tab_split_sealed", "split_hash"))
                    .unwrap();
                let first = r.approvers[0].clone();
                r.approve(id, &first, &hash).unwrap();
            }
        }

        let stranger = r.approvers[0].clone();
        let err = r.cancel(id, &stranger).unwrap_err();
        assert_eq!(contract_err(err), ContractError::NotCreator, "{stage}");

        r.chain.dids.reset_reads();
        let creator = r.creator.clone();
        let res = r.cancel(id, &creator).unwrap();
        assert_eq!(r.chain.dids.reads(), 0, "{stage}: cancel reads no ME ID");
        assert_eq!(
            only_attr(&res, "tab_round_cancelled", "returned"),
            (45 * ONE).to_string(),
            "{stage}"
        );
        // The creator's pool goes to refund_to, the funder's own 5 back to it.
        assert_eq!(r.balance(&r.refund_to), 40 * ONE, "{stage}");
        assert_eq!(r.balance(&funder) - funder_before, 5 * ONE, "{stage}");
        let round = r.round(id);
        assert_eq!(round.status, RoundStatus::Cancelled, "{stage}");
        assert_eq!(round.refunded.u128(), 45 * ONE, "{stage}");
        r.assert_books();

        let err = r.cancel(id, &creator).unwrap_err();
        assert!(matches!(
            contract_err(err),
            ContractError::InvalidStatus { .. }
        ));
        let err = r.close(id).unwrap_err();
        assert!(matches!(
            contract_err(err),
            ContractError::InvalidStatus { .. }
        ));
    }
}

#[test]
fn cancel_after_quorum_is_refused() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let creator = r.creator.clone();
    let err = r.cancel(id, &creator).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidStatus {
            action: "cancel".into(),
            status: "approved".into()
        }
    );
}

#[test]
fn pay_after_pay_by_is_refused_and_close_refunds_unpaid_lines() {
    let mut r = setup();
    let pool = 60 * ONE;
    let id = r.create(pool);
    let payees = r.payees(3, 20 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.pay(id, Some(1)).unwrap();

    let pay_by = r.round(id).pay_by;
    let err = r.close(id).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::CannotCloseYet { from: pay_by }
    );
    r.at(pay_by);
    let err = r.pay(id, None).unwrap_err();
    assert_eq!(contract_err(err), ContractError::PayWindowClosed { pay_by });

    let res = r.close(id).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (40 * ONE).to_string()
    );
    let round = r.round(id);
    assert_eq!(
        (
            round.paid.u128(),
            round.skipped.u128(),
            round.refunded.u128()
        ),
        (20 * ONE, 0, 40 * ONE)
    );
    let states: Vec<LineState> = r.lines(id).into_iter().map(|l| l.state).collect();
    assert_eq!(
        states,
        vec![LineState::Paid, LineState::Pending, LineState::Pending],
        "lines never processed stay pending; their amounts were refunded"
    );
    assert_eq!(r.balance(&payees[1].0), r.balance(&payees[2].0));
    r.assert_books();
}

#[test]
fn deadline_boundaries_are_exact() {
    let mut r = setup();
    let id = r.create(20 * ONE);
    let payees = r.payees(2, 10 * ONE);
    let hash = r.draft(id, &payees);
    let round = r.round(id);

    // One second before approve_by: approvals still count and the round cannot close.
    r.at(round.approve_by - 1);
    let first = r.approvers[0].clone();
    r.approve(id, &first, &hash).unwrap();
    assert!(matches!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));
    let second = r.approvers[1].clone();
    r.approve(id, &second, &hash).unwrap();

    // One second before pay_by: pay runs and close waits.
    r.at(round.pay_by - 1);
    r.pay(id, Some(1)).unwrap();
    assert!(matches!(
        contract_err(r.close(id).unwrap_err()),
        ContractError::CannotCloseYet { .. }
    ));
    // At pay_by exactly: pay is refused and close runs.
    r.at(round.pay_by);
    assert!(matches!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::PayWindowClosed { .. }
    ));
    r.close(id).unwrap();
    r.assert_books();
}

#[test]
fn a_fully_paid_split_of_the_whole_pool_closes_without_a_transfer() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.pay(id, None).unwrap();
    let res = r.close(id).unwrap();
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "0");
    assert!(
        !res.events.iter().any(|e| e.ty == "transfer"),
        "a zero refund sends no bank message"
    );
    assert_eq!(r.balance(&r.refund_to), 0);
    r.assert_books();
}

// ------------------------------------------------------------------ paying many lines

#[test]
fn two_hundred_lines_are_paid_across_several_calls() {
    let mut r = setup();
    let pool = 250 * ONE;
    let id = r.create(pool);
    let payees = r.payees(200, ONE);
    let hash = r.draft(id, &payees);
    assert_eq!(r.round(id).line_count, 200);
    assert_eq!(hash, expected_hash(id, 1, &payees));
    r.approve_quorum(id, &hash);

    let mut cursors = Vec::new();
    for limit in [Some(30), None, None, None, None] {
        r.chain.dids.reset_reads();
        let res = r.pay(id, limit).unwrap();
        let result = pay_result(&res);
        let processed = (result.paid_count + result.skipped_count) as usize;
        assert_eq!(r.chain.dids.reads(), processed, "one read per line");
        cursors.push((result.cursor, result.done));
        r.assert_books();
    }
    assert_eq!(
        cursors,
        vec![
            (30, false),
            (80, false),
            (130, false),
            (180, false),
            (200, true)
        ]
    );
    for (payee, _) in &payees {
        assert_eq!(r.balance(payee), ONE, "each payee paid exactly once");
    }
    assert_eq!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::NothingToPay
    );
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to), 50 * ONE);
    r.assert_books();
}

#[test]
fn payouts_are_chunked_by_max_chunk() {
    let mut r = setup_with_chunk(3);
    let id = r.create(50 * ONE);
    let payees = r.payees(10, 5 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let res = r.pay(id, None).unwrap();
    let transfers = res.events.iter().filter(|e| e.ty == "transfer").count();
    assert_eq!(transfers, 10, "every output arrives through 4 messages");
    for (payee, _) in &payees {
        assert_eq!(r.balance(payee), 5 * ONE);
    }
    r.assert_books();
}

#[test]
fn fifty_lines_read_each_payee_once_and_pay_in_one_call() {
    let mut r = setup();
    let id = r.create(50 * ONE);
    let payees = r.payees(50, ONE);
    r.propose(id).unwrap();
    r.chain.dids.reset_reads();
    r.append(id, line_inputs(&payees)).unwrap();
    assert_eq!(r.chain.dids.reads(), 50);
    let res = r.seal(id).unwrap();
    let hash = HexBinary::from_hex(&only_attr(&res, "tab_split_sealed", "split_hash")).unwrap();
    r.approve_quorum(id, &hash);

    r.chain.dids.reset_reads();
    let res = r.pay(id, None).unwrap();
    assert_eq!(r.chain.dids.reads(), 50, "one ME ID read per payee");
    let transfers = res.events.iter().filter(|e| e.ty == "transfer").count();
    assert_eq!(transfers, 50, "one multi_send output per payee");
    assert_eq!(tab_events(&res, "tab_round_paid").len(), 1);
    assert!(tab_events(&res, "tab_line_skipped").is_empty());
    let result = pay_result(&res);
    assert_eq!((result.paid_count, result.done), (50, true));
    r.assert_books();
}

// ------------------------------------------------------------------ no state change on failure

#[test]
fn a_failing_multi_send_changes_nothing() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let round_before = r.round(id);
    let lines_before = r.lines(id);

    // The bank cannot cover the payout: the multi_send fails, and with it the transaction.
    let contract = r.addr.clone();
    r.chain.app.init_modules(|router, _api, storage| {
        router
            .bank
            .init_balance(storage, &contract, coins(5 * ONE, UMEC))
            .unwrap()
    });
    let err = r.pay(id, None).unwrap_err();
    assert!(
        err.downcast_ref::<ContractError>().is_none(),
        "the contract accepted the call and the bank refused the send: {err:?}"
    );
    assert_eq!(r.round(id), round_before, "cursor and totals unchanged");
    assert_eq!(r.lines(id), lines_before, "every line still pending");
    for (payee, _) in &payees {
        assert_eq!(r.balance(payee), 0);
    }
    assert_eq!(r.balance(&r.addr), 5 * ONE);

    // Once the bank can pay, the same call goes through.
    r.chain.app.init_modules(|router, _api, storage| {
        router
            .bank
            .init_balance(storage, &contract, coins(30 * ONE, UMEC))
            .unwrap()
    });
    let result = pay_result(&r.pay(id, None).unwrap());
    assert_eq!((result.paid_count, result.done), (3, true));
    r.assert_books();
}

#[test]
fn an_unreadable_me_id_aborts_pay_and_nothing_changes() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    let round_before = r.round(id);
    let lines_before = r.lines(id);

    let flaky = payees[2].0.clone();
    let record = DidRecord::active("2612140000003", 1, HOME_REGION);
    r.chain
        .dids
        .fail(&flaky, tab_testing::INVALID_ADDRESS_ERROR);
    let err = r.pay(id, None).unwrap_err();
    assert!(
        matches!(contract_err(err), ContractError::MeId(_)),
        "an outage is never a skip"
    );
    assert_eq!(r.round(id), round_before);
    assert_eq!(r.lines(id), lines_before);
    assert_eq!(
        r.balance(&payees[0].0),
        0,
        "the payees before it were not paid"
    );

    r.chain.dids.found(&flaky, record);
    let result = pay_result(&r.pay(id, None).unwrap());
    assert_eq!((result.paid_count, result.skipped_count), (3, 0));
    r.assert_books();
}

#[test]
fn each_line_is_paid_at_most_once() {
    let mut r = setup();
    let id = r.create(30 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    // pay_lines pays the last line ahead of the cursor.
    r.pay_lines(id, &[2]).unwrap();
    // Naming only paid lines has nothing to do.
    assert_eq!(
        contract_err(r.pay_lines(id, &[2]).unwrap_err()),
        ContractError::NothingToPay
    );
    // pay walks from the cursor and passes over the line pay_lines paid.
    let result = pay_result(&r.pay(id, None).unwrap());
    assert_eq!(
        (
            result.paid_count,
            result.cursor,
            result.processed,
            result.done
        ),
        (2, 3, 3, true)
    );
    assert_eq!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::NothingToPay
    );
    assert_eq!(
        contract_err(r.pay_lines(id, &[0, 1]).unwrap_err()),
        ContractError::NothingToPay
    );
    for (payee, amount) in &payees {
        assert_eq!(r.balance(payee), *amount, "paid exactly once");
    }
    r.assert_books();
}

#[test]
fn two_rounds_keep_separate_pools() {
    let mut r = setup();
    let a = r.create(40 * ONE);
    let b = r.create(70 * ONE);
    assert_eq!(b, 2);
    let payees_a = r.payees(2, 10 * ONE);
    let payees_b = r.payees(2, 30 * ONE);
    let hash_a = r.draft(a, &payees_a);
    let hash_b = r.draft(b, &payees_b);
    r.approve_quorum(a, &hash_a);
    r.approve_quorum(b, &hash_b);

    r.chain.dids.deactivate(&payees_a[0].0);
    r.pay(a, None).unwrap();
    // Round 2 pays one of its two lines before the shared pay_by.
    r.pay(b, Some(1)).unwrap();
    let pay_by = r.round(a).pay_by;
    r.at(pay_by);
    r.close(a).unwrap();
    assert_eq!(r.balance(&r.refund_to), 30 * ONE);
    assert_eq!(
        r.balance(&r.addr),
        40 * ONE,
        "round 2 still holds its unpaid 40"
    );
    r.assert_books();

    r.close(b).unwrap();
    assert_eq!(r.balance(&r.refund_to), 70 * ONE);
    assert_eq!(r.balance(&r.addr), 0);
    r.assert_books();
}

// ------------------------------------------------------------------ split versions and approvals

#[test]
fn a_new_split_version_clears_approvals_and_lines() {
    let mut r = setup();
    let id = r.create(100 * ONE);
    let payees = r.payees(3, 10 * ONE);
    let old_hash = r.draft(id, &payees);
    let first = r.approvers[0].clone();
    r.approve(id, &first, &old_hash).unwrap();
    assert_eq!(r.approvals(id).approvals.len(), 1);

    let res = r.propose(id).unwrap();
    assert_eq!(only_attr(&res, "tab_split_proposed", "split_version"), "2");
    let round = r.round(id);
    assert_eq!(
        (
            round.status,
            round.split_version,
            round.approvals,
            round.line_count,
            round.total.u128(),
            round.split_hash
        ),
        (RoundStatus::Drafting, 2, 0, 0, 0, None)
    );
    assert!(r.lines(id).is_empty());
    let approvals = r.approvals(id);
    assert_eq!((approvals.split_version, approvals.approvals.len()), (2, 0));

    // The same payees may be listed again in the new version, with new amounts.
    let again: Vec<(Addr, u128)> = payees.iter().map(|(a, _)| (a.clone(), 20 * ONE)).collect();
    r.append(id, line_inputs(&again)).unwrap();
    let res = r.seal(id).unwrap();
    let new_hash = HexBinary::from_hex(&only_attr(&res, "tab_split_sealed", "split_hash")).unwrap();
    assert_eq!(new_hash, expected_hash(id, 2, &again));
    assert_ne!(new_hash, old_hash);

    // The old approval does not carry over, and the old hash no longer names the split.
    assert_eq!(
        contract_err(r.approve(id, &first, &old_hash).unwrap_err()),
        ContractError::SplitHashMismatch
    );
    let second = r.approvers[1].clone();
    r.approve(id, &second, &new_hash).unwrap();
    assert_eq!(
        r.round(id).status,
        RoundStatus::Sealed,
        "one fresh approval of two"
    );
    r.approve(id, &first, &new_hash).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Approved);
    let approvals = r.approvals(id);
    assert!(approvals.approvals.iter().all(|a| a.split_version == 2));
    r.pay(id, None).unwrap();
    for (payee, _) in &again {
        assert_eq!(r.balance(payee), 20 * ONE);
    }
    r.assert_books();
}

#[test]
fn revoke_approval_works_only_before_quorum() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, 10 * ONE);
    let hash = r.draft(id, &payees);
    let first = r.approvers[0].clone();
    let second = r.approvers[1].clone();

    assert_eq!(
        contract_err(r.revoke(id, &first).unwrap_err()),
        ContractError::NotApproved
    );
    let creator = r.creator.clone();
    assert!(matches!(
        contract_err(r.revoke(id, &creator).unwrap_err()),
        ContractError::NotApprover { .. }
    ));
    r.approve(id, &first, &hash).unwrap();
    assert_eq!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::AlreadyApproved { split_version: 1 }
    );
    r.chain.dids.reset_reads();
    let res = r.revoke(id, &first).unwrap();
    assert_eq!(r.chain.dids.reads(), 0, "revoking reads no ME ID");
    assert_eq!(only_attr(&res, "tab_approval_revoked", "approvals"), "0");
    assert_eq!(r.round(id).approvals, 0);
    assert!(r.approvals(id).approvals.is_empty());

    // Approving again after a revoke counts once.
    r.approve(id, &first, &hash).unwrap();
    r.approve(id, &second, &hash).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Approved);
    assert_eq!(
        contract_err(r.revoke(id, &first).unwrap_err()),
        ContractError::InvalidStatus {
            action: "revoke an approval of".into(),
            status: "approved".into()
        }
    );
}

// ------------------------------------------------------------------ funding

#[test]
fn anyone_can_fund_before_approval() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let funder = r.chain.people.no_id.clone();
    r.chain.dids.reset_reads();
    let res = r.fund(id, &funder, &coins(15 * ONE, UMEC)).unwrap();
    assert_eq!(r.chain.dids.reads(), 0, "funding reads no ME ID");
    assert_eq!(
        only_attr(&res, "tab_round_funded", "pool"),
        (25 * ONE).to_string()
    );
    assert_eq!(only_attr(&res, "tab_round_funded", "from"), funder.as_str());
    assert_eq!(r.round(id).pool.u128(), 25 * ONE);

    // A split above the first pool seals once the extra funds arrive.
    let payees = r.payees(2, 12 * ONE);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    assert!(matches!(
        contract_err(r.fund(id, &funder, &coins(ONE, UMEC)).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    r.assert_books();

    let other = r.create(ONE);
    r.chain.fund(&funder, ONE, "uusdt");
    assert!(matches!(
        contract_err(r.fund(other, &funder, &coins(ONE, "uusdt")).unwrap_err()),
        ContractError::Payment(_)
    ));
    assert!(matches!(
        contract_err(r.fund(other, &funder, &[]).unwrap_err()),
        ContractError::Payment(_)
    ));
    assert_eq!(
        contract_err(r.fund(99, &funder, &coins(ONE, UMEC)).unwrap_err()),
        ContractError::RoundNotFound { round_id: 99 }
    );
    let approve_by = r.round(other).approve_by;
    r.at(approve_by);
    assert_eq!(
        contract_err(r.fund(other, &funder, &coins(ONE, UMEC)).unwrap_err()),
        ContractError::ApprovalWindowClosed { approve_by }
    );
    r.assert_books();
}

// ------------------------------------------------------------------ queries and reads

#[test]
fn queries_paginate_and_refuse_unknown_rounds() {
    let mut r = setup();
    for _ in 0..3 {
        r.create(ONE);
    }
    let ids: Vec<u64> = r.rounds().iter().map(|round| round.id).collect();
    assert_eq!(ids, vec![1, 2, 3]);
    let page: tab_types::rounds::RoundsResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(
            &r.addr,
            &QueryMsg::Rounds {
                start_after: Some(1),
                limit: Some(1),
            },
        )
        .unwrap();
    assert_eq!(page.rounds.len(), 1);
    assert_eq!(page.rounds[0].id, 2);

    let payees = r.payees(5, ONE / 10);
    r.draft(1, &payees);
    let page: tab_types::rounds::LinesResponse = r
        .chain
        .app
        .wrap()
        .query_wasm_smart(
            &r.addr,
            &QueryMsg::Lines {
                round_id: 1,
                start_after: Some(1),
                limit: Some(2),
            },
        )
        .unwrap();
    let indexes: Vec<u32> = page.lines.iter().map(|l| l.index).collect();
    assert_eq!(indexes, vec![2, 3]);
    assert_eq!(page.lines[0].address, payees[2].0);
    assert_eq!(page.lines[0].note_hash, note_hash(&payees[2].0));

    for msg in [
        QueryMsg::Round { round_id: 9 },
        QueryMsg::Lines {
            round_id: 9,
            start_after: None,
            limit: None,
        },
        QueryMsg::Approvals { round_id: 9 },
    ] {
        let err = r
            .chain
            .app
            .wrap()
            .query_wasm_smart::<cosmwasm_std::Empty>(&r.addr, &msg)
            .unwrap_err();
        assert!(err.to_string().contains("round 9 does not exist"), "{err}");
    }
}

#[test]
fn each_address_is_read_once_per_execute() {
    let mut r = setup();
    let mut args = r.args();
    // The creator also sits as an approver.
    args.approvers = vec![r.creator.to_string(), r.approvers[0].to_string()];
    r.chain.dids.reset_reads();
    r.create_with(&args, ONE);
    assert_eq!(r.chain.dids.reads_of(&r.creator), 1);
    assert_eq!(r.chain.dids.reads(), 2);
}
