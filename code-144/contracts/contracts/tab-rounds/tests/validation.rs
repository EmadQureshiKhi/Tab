//! tab-rounds on the ME harness: every refusal each message names, and that a
//! refused message changes nothing.

mod common;

use common::*;
use cosmwasm_std::{coin, coins, Addr, HexBinary, Uint128};
use tab_rounds::ContractError;
use tab_testing::{DidRecord, HOME_REGION, OTHER_REGION, UMEC};
use tab_types::rounds::{ExecuteMsg, LineInput, RoundStatus, MAX_APPROVERS};

/// The fee collector, a module account the bank refuses to pay.
const FEE_COLLECTOR: &str = "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2";

// ------------------------------------------------------------------ create_round

#[test]
fn create_round_refuses_bad_funds() {
    let mut r = setup();
    let args = r.args();
    let creator = r.creator.clone();
    r.chain.fund(&creator, 5, "uusdt");
    // A zero coin never reaches the contract: the chain refuses it first.
    for funds in [
        vec![],
        coins(5, "uusdt"),
        vec![coin(5, UMEC), coin(5, "uusdt")],
    ] {
        let err = r.try_create(&creator, &args, &funds).unwrap_err();
        assert!(
            matches!(contract_err(err), ContractError::Payment(_)),
            "{funds:?}"
        );
    }
    let mut bad = args.clone();
    bad.denom = "u".into();
    assert_eq!(
        contract_err(r.try_create(&creator, &bad, &coins(5, UMEC)).unwrap_err()),
        ContractError::InvalidDenom { denom: "u".into() }
    );
    assert!(r.rounds().is_empty());
}

#[test]
fn create_round_refuses_bad_parameters() {
    let mut r = setup();
    let creator = r.creator.clone();
    let base = r.args();
    let now = r.now();
    let contract = r.addr.to_string();
    let creator_text = creator.to_string();
    let ten: Vec<String> = (0..10)
        .map(|i| r.chain.account(&format!("extra-{i}")).to_string())
        .collect();

    type Case = (&'static str, Box<dyn Fn(&mut RoundArgs)>, ContractError);
    let cases: Vec<Case> = vec![
        (
            "region",
            Box::new(|a| a.region = "Ken".into()),
            ContractError::InvalidRegion {
                region: "Ken".into(),
            },
        ),
        (
            "empty region",
            Box::new(|a| a.region = String::new()),
            ContractError::InvalidRegion {
                region: String::new(),
            },
        ),
        (
            "min_kyc 0",
            Box::new(|a| a.min_kyc = Some(0)),
            ContractError::InvalidMinKyc { min_kyc: 0 },
        ),
        (
            "min_kyc 6",
            Box::new(|a| a.min_kyc = Some(6)),
            ContractError::InvalidMinKyc { min_kyc: 6 },
        ),
        (
            "no approvers",
            Box::new(|a| a.approvers.clear()),
            ContractError::InvalidApproverCount {
                got: 0,
                min: 2,
                max: MAX_APPROVERS,
            },
        ),
        (
            "one approver, the creator, as the whole quorum",
            Box::new(move |a| {
                a.approvers = vec![creator_text.clone()];
                a.quorum = 1;
            }),
            ContractError::InvalidApproverCount {
                got: 1,
                min: 2,
                max: MAX_APPROVERS,
            },
        ),
        (
            "ten approvers",
            Box::new(move |a| a.approvers = ten.clone()),
            ContractError::InvalidApproverCount {
                got: 10,
                min: 2,
                max: MAX_APPROVERS,
            },
        ),
        (
            "quorum 0",
            Box::new(|a| a.quorum = 0),
            ContractError::InvalidQuorum {
                quorum: 0,
                min: 2,
                approvers: 3,
            },
        ),
        (
            "quorum 1",
            Box::new(|a| a.quorum = 1),
            ContractError::InvalidQuorum {
                quorum: 1,
                min: 2,
                approvers: 3,
            },
        ),
        (
            "quorum above approvers",
            Box::new(|a| a.quorum = 4),
            ContractError::InvalidQuorum {
                quorum: 4,
                min: 2,
                approvers: 3,
            },
        ),
        (
            "approve_by now",
            Box::new(move |a| a.approve_by = now),
            ContractError::ApproveByNotAfterNow {
                approve_by: now,
                now,
            },
        ),
        (
            "pay_by before approve_by",
            Box::new(move |a| a.pay_by = now + DAY - 1),
            ContractError::PayWindowTooShort {
                pay_by: now + DAY - 1,
                earliest: now + DAY + 60,
            },
        ),
        (
            "pay_by equal to approve_by",
            Box::new(move |a| a.pay_by = now + DAY),
            ContractError::PayWindowTooShort {
                pay_by: now + DAY,
                earliest: now + DAY + 60,
            },
        ),
        (
            "a pay window under 60 seconds",
            Box::new(move |a| a.pay_by = now + DAY + 59),
            ContractError::PayWindowTooShort {
                pay_by: now + DAY + 59,
                earliest: now + DAY + 60,
            },
        ),
        (
            "a pay window over 30 days",
            Box::new(move |a| a.pay_by = now + DAY + 30 * DAY + 1),
            ContractError::PayWindowTooLong {
                pay_by: now + 31 * DAY + 1,
                latest: now + 31 * DAY,
            },
        ),
        (
            "approve_by over 90 days away",
            Box::new(move |a| {
                a.approve_by = now + 90 * DAY + 1;
                a.pay_by = now + 91 * DAY;
            }),
            ContractError::ApproveByTooLate {
                approve_by: now + 90 * DAY + 1,
                latest: now + 90 * DAY,
            },
        ),
        (
            "pay_by a century away",
            Box::new(move |a| a.pay_by = now + 100 * 365 * DAY),
            ContractError::PayWindowTooLong {
                pay_by: now + 100 * 365 * DAY,
                latest: now + 31 * DAY,
            },
        ),
        (
            "refund_to blocked",
            Box::new(|a| a.refund_to = FEE_COLLECTOR.into()),
            ContractError::BlockedRecipient {
                address: FEE_COLLECTOR.into(),
            },
        ),
        (
            "refund_to the contract",
            Box::new(move |a| a.refund_to = contract.clone()),
            ContractError::RefundToContract,
        ),
        (
            "title too long",
            Box::new(|a| a.title = "x".repeat(129)),
            ContractError::InvalidTitle { max: 128 },
        ),
        (
            "title with a line break",
            Box::new(|a| a.title = "a\nb".into()),
            ContractError::InvalidTitle { max: 128 },
        ),
        (
            "empty title",
            Box::new(|a| a.title = String::new()),
            ContractError::InvalidTitle { max: 128 },
        ),
        (
            "title of spaces",
            Box::new(|a| a.title = "   ".into()),
            ContractError::InvalidTitle { max: 128 },
        ),
        (
            "purpose_hash",
            Box::new(|a| a.purpose_hash = HexBinary::from([1u8; 31])),
            ContractError::InvalidHash {
                field: "purpose_hash".into(),
            },
        ),
    ];
    for (name, change, want) in cases {
        let mut args = base.clone();
        change(&mut args);
        let err = r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err();
        assert_eq!(contract_err(err), want, "{name}");
    }

    let mut args = base.clone();
    args.refund_to = "ME1NOTNORMALISED".into();
    assert!(matches!(
        contract_err(r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err()),
        ContractError::InvalidAddress { .. }
    ));
    let mut args = base.clone();
    args.approvers[0] = "not-an-address".into();
    assert!(matches!(
        contract_err(r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err()),
        ContractError::InvalidAddress { .. }
    ));
    assert!(r.rounds().is_empty());
    assert_eq!(r.balance(&r.addr), 0);

    // At the edges: the shortest pay window, quorum equal to the approvers and
    // a 128-byte title; then the latest approve_by with the longest pay window;
    // then nine approvers.
    let mut args = base;
    args.pay_by = args.approve_by + 60;
    args.quorum = 3;
    args.title = "x".repeat(128);
    r.create_with(&args, 5);
    let mut args = r.args();
    args.approve_by = now + 90 * DAY;
    args.pay_by = now + 120 * DAY;
    r.create_with(&args, 5);
    let mut args = r.args();
    let nine: Vec<Addr> = (0..9)
        .map(|i| {
            let a = r.chain.account(&format!("steward-extra-{i}"));
            r.chain.dids.found(
                &a,
                DidRecord::active(&format!("26121600000{i}"), 1, OTHER_REGION),
            );
            a
        })
        .collect();
    args.approvers = nine.iter().map(|a| a.to_string()).collect();
    args.quorum = 9;
    let id = r.create_with(&args, 5);
    assert_eq!(r.round(id).approvers.len(), 9);
}

#[test]
fn create_round_needs_a_verified_creator_and_approvers() {
    let mut r = setup();
    let people = r.chain.people.clone();
    let level_zero = r.chain.account("level-zero");
    r.chain.dids.found(
        &level_zero,
        DidRecord::active("2612160000099", 1, HOME_REGION),
    );
    r.chain.dids.set_level(&level_zero, 0);
    let args = r.args();

    // The creator.
    for (who, want) in [
        (
            &people.no_id,
            ContractError::NoMeId {
                address: people.no_id.to_string(),
            },
        ),
        (
            &people.sub_account,
            ContractError::NoMeId {
                address: people.sub_account.to_string(),
            },
        ),
        (
            &people.inactive,
            ContractError::MeIdInactive {
                address: people.inactive.to_string(),
            },
        ),
    ] {
        let err = r.try_create(who, &args, &coins(5, UMEC)).unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    r.chain.fund(&level_zero, 10, UMEC);
    assert_eq!(
        contract_err(
            r.try_create(&level_zero, &args, &coins(5, UMEC))
                .unwrap_err()
        ),
        ContractError::KycTooLow {
            address: level_zero.to_string(),
            level: 0,
            min: 1
        }
    );
    let err = r
        .try_create(&people.query_error, &args, &coins(5, UMEC))
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::MeId(_)));

    // An approver.
    let creator = r.creator.clone();
    for (approver, want) in [
        (
            &people.no_id,
            ContractError::NoMeId {
                address: people.no_id.to_string(),
            },
        ),
        (
            &people.inactive,
            ContractError::MeIdInactive {
                address: people.inactive.to_string(),
            },
        ),
        (
            &level_zero,
            ContractError::KycTooLow {
                address: level_zero.to_string(),
                level: 0,
                min: 1,
            },
        ),
    ] {
        let mut args = r.args();
        args.approvers[1] = approver.to_string();
        let err = r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    let mut args = r.args();
    args.approvers[1] = people.query_error.to_string();
    let err = r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err();
    assert!(matches!(contract_err(err), ContractError::MeId(_)));

    // Counted once per DID: the same approver twice is refused.
    let mut args = r.args();
    args.approvers[2] = args.approvers[0].clone();
    assert_eq!(
        contract_err(r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err()),
        ContractError::DuplicateApprover {
            address: r.approvers[0].to_string(),
            did: "2612131000001".into()
        }
    );
    // Two addresses that answer with one DID count once too.
    let twin = r.chain.account("steward-twin");
    r.chain
        .dids
        .found(&twin, DidRecord::active("2612131000001", 2, HOME_REGION));
    let mut args = r.args();
    args.approvers[2] = twin.to_string();
    assert_eq!(
        contract_err(r.try_create(&creator, &args, &coins(5, UMEC)).unwrap_err()),
        ContractError::DuplicateApprover {
            address: twin.to_string(),
            did: "2612131000001".into()
        }
    );
    assert!(r.rounds().is_empty());

    // Approvers in another region and at level 1 are fine; so is a level-1 creator.
    let mut args = r.args();
    args.approvers = vec![
        people.wrong_region.to_string(),
        people.level_one.to_string(),
    ];
    args.quorum = 2;
    let level_one = people.level_one.clone();
    r.try_create(&level_one, &args, &coins(5, UMEC)).unwrap();
}

// ------------------------------------------------------------------ propose, append and seal

#[test]
fn drafting_is_for_the_creator_in_the_right_state() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let stranger = r.approvers[0].clone();
    let payees = r.payees(1, ONE);

    // Before a proposal there is nothing to append to or seal.
    assert!(matches!(
        contract_err(r.append(id, line_inputs(&payees)).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert!(matches!(
        contract_err(r.seal(id).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));

    let msgs = [
        ExecuteMsg::ProposeSplit {
            round_id: id,
            records_hash: HexBinary::from(RECORDS_HASH),
            draft_hash: HexBinary::from(DRAFT_HASH),
        },
        ExecuteMsg::AppendLines {
            round_id: id,
            lines: line_inputs(&payees),
        },
        ExecuteMsg::SealSplit { round_id: id },
        ExecuteMsg::CancelRound { round_id: id },
    ];
    for msg in &msgs {
        assert_eq!(
            contract_err(r.exec(&stranger, msg, &[]).unwrap_err()),
            ContractError::NotCreator,
            "{msg:?}"
        );
    }

    let creator = r.creator.clone();
    for (records, draft, field) in [
        (vec![1u8; 31], vec![2u8; 32], "records_hash"),
        (vec![1u8; 32], vec![2u8; 33], "draft_hash"),
    ] {
        let err = r
            .exec(
                &creator,
                &ExecuteMsg::ProposeSplit {
                    round_id: id,
                    records_hash: HexBinary::from(records),
                    draft_hash: HexBinary::from(draft),
                },
                &[],
            )
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::InvalidHash {
                field: field.into()
            }
        );
    }
    assert_eq!(
        contract_err(
            r.exec(
                &creator,
                &ExecuteMsg::ProposeSplit {
                    round_id: 42,
                    records_hash: HexBinary::from(RECORDS_HASH),
                    draft_hash: HexBinary::from(DRAFT_HASH),
                },
                &[],
            )
            .unwrap_err()
        ),
        ContractError::RoundNotFound { round_id: 42 }
    );
    assert!(matches!(
        contract_err(
            r.exec(
                &creator,
                &ExecuteMsg::SealSplit { round_id: id },
                &coins(1, UMEC)
            )
            .unwrap_err()
        ),
        ContractError::Payment(_)
    ));

    r.propose(id).unwrap();
    assert_eq!(
        contract_err(r.seal(id).unwrap_err()),
        ContractError::EmptySplit
    );
    r.append(id, line_inputs(&payees)).unwrap();
    r.seal(id).unwrap();
    // A sealed split is fixed; a change needs a new version.
    let late = r.payees(1, ONE);
    assert!(matches!(
        contract_err(r.append(id, line_inputs(&late)).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    assert!(matches!(
        contract_err(r.seal(id).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));

    // After approve_by nothing more is drafted.
    let approve_by = r.round(id).approve_by;
    r.at(approve_by);
    assert_eq!(
        contract_err(r.propose(id).unwrap_err()),
        ContractError::ApprovalWindowClosed { approve_by }
    );
}

#[test]
fn a_draft_cannot_grow_or_seal_from_approve_by() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    r.propose(id).unwrap();
    let payees = r.payees(2, ONE);
    r.append(id, line_inputs(&payees[..1])).unwrap();
    let approve_by = r.round(id).approve_by;
    r.at(approve_by);
    assert_eq!(
        contract_err(r.append(id, line_inputs(&payees[1..])).unwrap_err()),
        ContractError::ApprovalWindowClosed { approve_by }
    );
    assert_eq!(
        contract_err(r.seal(id).unwrap_err()),
        ContractError::ApprovalWindowClosed { approve_by }
    );
    assert_eq!(r.round(id).status, RoundStatus::Drafting);
    // The pool is not stuck: anyone can close the round now.
    r.close(id).unwrap();
    assert_eq!(r.balance(&r.refund_to), 10 * ONE);
    r.assert_books();
}

#[test]
fn append_lines_refuses_each_bad_line_and_changes_nothing() {
    let mut r = setup();
    let mut args = r.args();
    args.min_kyc = Some(2);
    let id = r.create_with(&args, 100 * ONE);
    r.propose(id).unwrap();
    let good = r.payee(2);
    r.append(id, line_inputs(&[(good.clone(), ONE)])).unwrap();
    let people = r.chain.people.clone();
    let level_one = people.level_one.clone();

    let line = |address: &str, amount: u128| LineInput {
        address: address.to_string(),
        amount: Uint128::new(amount),
        note_hash: HexBinary::from([7u8; 32]),
    };
    let fresh = r.payee(2);
    let good_did = r.lines(id)[0].did.clone();
    let twin = r.chain.account("payee-twin");
    r.chain
        .dids
        .found(&twin, DidRecord::active(&good_did, 2, HOME_REGION));
    for bad in [
        fresh.as_str().to_uppercase(),
        "me1invalid".to_string(),
        String::new(),
    ] {
        let err = r.append(id, vec![line(&bad, ONE)]).unwrap_err();
        assert!(
            matches!(&contract_err(err), ContractError::InvalidAddress { address, .. } if *address == bad),
            "{bad:?}"
        );
    }
    let cases: Vec<(&str, Vec<LineInput>, ContractError)> = vec![
        (
            "blocked module account",
            vec![line(FEE_COLLECTOR, ONE)],
            ContractError::BlockedRecipient {
                address: FEE_COLLECTOR.into(),
            },
        ),
        (
            "zero amount",
            vec![line(fresh.as_str(), 0)],
            ContractError::ZeroAmount {
                address: fresh.to_string(),
            },
        ),
        (
            "note hash",
            vec![LineInput {
                note_hash: HexBinary::from([7u8; 16]),
                ..line(fresh.as_str(), ONE)
            }],
            ContractError::InvalidHash {
                field: "note_hash".into(),
            },
        ),
        (
            "same address across calls",
            vec![line(good.as_str(), ONE)],
            ContractError::DuplicateAddress {
                address: good.to_string(),
                line: 0,
            },
        ),
        (
            "same address within a call",
            vec![line(fresh.as_str(), ONE), line(fresh.as_str(), 2)],
            ContractError::DuplicateAddress {
                address: fresh.to_string(),
                line: 1,
            },
        ),
        (
            "another address answering with a DID already in the split",
            vec![line(twin.as_str(), ONE)],
            ContractError::DuplicatePayee {
                address: twin.to_string(),
                did: good_did.clone(),
                line: 0,
            },
        ),
        (
            "no ME ID",
            vec![line(people.no_id.as_str(), ONE)],
            ContractError::NoMeId {
                address: people.no_id.to_string(),
            },
        ),
        (
            "a sub-account",
            vec![line(people.sub_account.as_str(), ONE)],
            ContractError::NoMeId {
                address: people.sub_account.to_string(),
            },
        ),
        (
            "inactive",
            vec![line(people.inactive.as_str(), ONE)],
            ContractError::MeIdInactive {
                address: people.inactive.to_string(),
            },
        ),
        (
            "wrong region",
            vec![line(people.wrong_region.as_str(), ONE)],
            ContractError::WrongRegion {
                address: people.wrong_region.to_string(),
                region: OTHER_REGION.into(),
                expected: HOME_REGION.into(),
            },
        ),
        (
            "KYC below min_kyc",
            vec![line(level_one.as_str(), ONE)],
            ContractError::KycTooLow {
                address: level_one.to_string(),
                level: 1,
                min: 2,
            },
        ),
        (
            "a bad line after good ones",
            vec![
                line(fresh.as_str(), ONE),
                line(people.inactive.as_str(), ONE),
            ],
            ContractError::MeIdInactive {
                address: people.inactive.to_string(),
            },
        ),
        (
            "empty",
            vec![],
            ContractError::InvalidLineCount { got: 0, max: 50 },
        ),
    ];
    let before = r.round(id);
    for (name, lines, want) in cases {
        let err = r.append(id, lines).unwrap_err();
        assert_eq!(contract_err(err), want, "{name}");
        assert_eq!(r.round(id), before, "{name}: nothing changes");
        assert_eq!(r.lines(id).len(), 1, "{name}");
    }

    let err = r
        .append(id, vec![line(people.query_error.as_str(), ONE)])
        .unwrap_err();
    assert!(
        matches!(contract_err(err), ContractError::MeId(_)),
        "an unreadable ME ID aborts the call"
    );

    // 51 lines in one call is refused before any read.
    let many: Vec<LineInput> = (0..51).map(|_| line(fresh.as_str(), ONE)).collect();
    r.chain.dids.reset_reads();
    assert_eq!(
        contract_err(r.append(id, many).unwrap_err()),
        ContractError::InvalidLineCount { got: 51, max: 50 }
    );
    assert_eq!(r.chain.dids.reads(), 0);

    // An address already in the split stays refused even when it now holds another DID.
    r.chain
        .dids
        .update(&good, |rec| rec.did = "2612159999999".into());
    assert_eq!(
        contract_err(r.append(id, vec![line(good.as_str(), ONE)]).unwrap_err()),
        ContractError::DuplicateAddress {
            address: good.to_string(),
            line: 0
        }
    );

    // A refused line leaves nothing behind: the fresh payee lands now.
    r.append(id, vec![line(fresh.as_str(), ONE)]).unwrap();
    assert_eq!(r.round(id).line_count, 2);
}

#[test]
fn a_round_holds_at_most_two_hundred_lines() {
    let mut r = setup();
    let id = r.create(300 * ONE);
    r.propose(id).unwrap();
    let payees = r.payees(200, ONE);
    for chunk in payees.chunks(50) {
        r.append(id, line_inputs(chunk)).unwrap();
    }
    let one_more = r.payees(1, ONE);
    assert_eq!(
        contract_err(r.append(id, line_inputs(&one_more)).unwrap_err()),
        ContractError::TooManyLines { max: 200 }
    );
    assert_eq!(r.round(id).line_count, 200);
}

#[test]
fn seal_refuses_a_split_above_the_pool() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    r.propose(id).unwrap();
    let payees = r.payees(2, 6 * ONE);
    r.append(id, line_inputs(&payees)).unwrap();
    assert_eq!(
        contract_err(r.seal(id).unwrap_err()),
        ContractError::SplitExceedsPool {
            total: Uint128::new(12 * ONE),
            pool: Uint128::new(10 * ONE)
        }
    );
    assert_eq!(r.round(id).status, RoundStatus::Drafting);
    let funder = r.chain.people.level_one.clone();
    r.fund(id, &funder, &coins(2 * ONE, UMEC)).unwrap();
    r.seal(id).unwrap();
    assert_eq!(r.round(id).status, RoundStatus::Sealed);
    r.assert_books();
}

// ------------------------------------------------------------------ approve

#[test]
fn approve_split_refusals() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(1, ONE);
    r.propose(id).unwrap();
    r.append(id, line_inputs(&payees)).unwrap();
    let first = r.approvers[0].clone();
    let any_hash = HexBinary::from([9u8; 32]);

    assert!(matches!(
        contract_err(r.approve(id, &first, &any_hash).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    let res = r.seal(id).unwrap();
    let hash = HexBinary::from_hex(&only_attr(&res, "tab_split_sealed", "split_hash")).unwrap();

    let creator = r.creator.clone();
    assert_eq!(
        contract_err(r.approve(id, &creator, &hash).unwrap_err()),
        ContractError::NotApprover {
            address: creator.to_string()
        }
    );
    assert_eq!(
        contract_err(r.approve(id, &first, &any_hash).unwrap_err()),
        ContractError::SplitHashMismatch
    );
    // The hash of the same lines under another round id or version is not this split.
    let mut other = expected_hash(id + 1, 1, &payees);
    assert_eq!(
        contract_err(r.approve(id, &first, &other).unwrap_err()),
        ContractError::SplitHashMismatch
    );
    other = expected_hash(id, 2, &payees);
    assert_eq!(
        contract_err(r.approve(id, &first, &other).unwrap_err()),
        ContractError::SplitHashMismatch
    );

    // The approver's ME ID is read live.
    r.chain.dids.deactivate(&first);
    assert_eq!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::MeIdInactive {
            address: first.to_string()
        }
    );
    r.chain
        .dids
        .update(&first, |rec| rec.status = "DID_STATUS_ACTIVE".into());
    r.chain.dids.set_level(&first, 0);
    assert!(matches!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::KycTooLow { level: 0, .. }
    ));
    r.chain.dids.not_found(&first);
    assert!(matches!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::NoMeId { .. }
    ));
    r.chain
        .dids
        .fail(&first, tab_testing::INVALID_ADDRESS_ERROR);
    assert!(matches!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::MeId(_)
    ));
    r.chain
        .dids
        .found(&first, DidRecord::active("2612139999999", 2, HOME_REGION));
    assert_eq!(
        contract_err(r.approve(id, &first, &hash).unwrap_err()),
        ContractError::ApproverDidChanged {
            address: first.to_string(),
            recorded: "2612131000001".into(),
            live: "2612139999999".into()
        }
    );
    assert_eq!(r.round(id).approvals, 0);
    assert!(r.approvals(id).approvals.is_empty());

    // Approving from another region, as the third steward does, is fine.
    let third = r.approvers[2].clone();
    r.approve(id, &third, &hash).unwrap();
    assert_eq!(r.round(id).approvals, 1);
}

// ------------------------------------------------------------------ pay

#[test]
fn pay_refusals() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let payees = r.payees(2, ONE);
    let hash = r.draft(id, &payees);
    assert_eq!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::InvalidStatus {
            action: "pay".into(),
            status: "sealed".into()
        }
    );
    r.approve_quorum(id, &hash);
    for limit in [0, 51] {
        assert_eq!(
            contract_err(r.pay(id, Some(limit)).unwrap_err()),
            ContractError::InvalidLimit {
                got: limit,
                max: 50
            }
        );
    }
    let keeper = r.keeper.clone();
    assert!(matches!(
        contract_err(
            r.exec(
                &keeper,
                &ExecuteMsg::Pay {
                    round_id: id,
                    limit: None
                },
                &coins(1, UMEC)
            )
            .unwrap_err()
        ),
        ContractError::Payment(_)
    ));
    assert_eq!(
        contract_err(r.pay(7, None).unwrap_err()),
        ContractError::RoundNotFound { round_id: 7 }
    );
    let result = pay_result(&r.pay(id, Some(50)).unwrap());
    assert!(result.done);
    r.close(id).unwrap();
    assert!(matches!(
        contract_err(r.pay(id, None).unwrap_err()),
        ContractError::InvalidStatus { .. }
    ));
    r.assert_books();
}
