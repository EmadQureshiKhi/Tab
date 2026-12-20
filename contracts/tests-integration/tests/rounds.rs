//! Payout rounds on the deployed contracts: every skip reason, a skipped payee
//! paid later, and the pool returned in full when quorum never comes.

use cosmwasm_std::{coins, Addr, HexBinary, Uint128};
use tab_testing::{HOME_REGION, MEC, OTHER_REGION, UMEC};
use tab_tests_integration::*;
use tab_types::events::{key, kind};
use tab_types::rounds::{ExecuteMsg, LineInput, RoundResponse, RoundStatus};

const SHARE: u128 = 5_000_000;

struct Round {
    world: World,
    id: u64,
    creator: Addr,
    approvers: Vec<Addr>,
    payees: Vec<Addr>,
    refund_to: Addr,
    pool: u128,
    approve_by: u64,
    pay_by: u64,
}

/// A round at KYC level 2 in the home region with six level-2 payees,
/// drafted and sealed but not yet approved.
fn sealed_round() -> Round {
    let mut world = World::deploy();
    let creator = world.chain.people.level_two.clone();
    let approvers: Vec<Addr> = (1..=3)
        .map(|i| {
            world.person(
                &format!("approver-{i}"),
                &format!("26121320000{i}"),
                1,
                OTHER_REGION,
            )
        })
        .collect();
    let payees: Vec<Addr> = (1..=6)
        .map(|i| {
            world.person(
                &format!("payee-{i}"),
                &format!("26121330000{i}"),
                2,
                HOME_REGION,
            )
        })
        .collect();
    let refund_to = world.account("community-treasury");
    let pool = 50_000_000;
    let approve_by = world.now() + 600;
    let pay_by = approve_by + 600;
    let res = world.rounds_ok(
        &creator,
        ExecuteMsg::CreateRound {
            region: HOME_REGION.into(),
            min_kyc: Some(2),
            denom: UMEC.into(),
            approvers: approvers.iter().map(|a| a.to_string()).collect(),
            quorum: 2,
            approve_by,
            pay_by,
            refund_to: refund_to.to_string(),
            title: "Helpers round".into(),
            purpose_hash: hash_of("helpers"),
            mode: None,
        },
        &coins(pool, UMEC),
    );
    let id: u64 = attr(one(&res, kind::ROUND_CREATED), key::ROUND_ID)
        .parse()
        .unwrap();
    world.rounds_ok(
        &creator,
        ExecuteMsg::ProposeSplit {
            round_id: id,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        &[],
    );
    world.rounds_ok(
        &creator,
        ExecuteMsg::AppendLines {
            round_id: id,
            lines: payees
                .iter()
                .map(|p| LineInput {
                    address: p.to_string(),
                    amount: Uint128::new(SHARE),
                    note_hash: hash_of(p.as_str()),
                })
                .collect(),
        },
        &[],
    );
    world.rounds_ok(&creator, ExecuteMsg::SealSplit { round_id: id }, &[]);
    Round {
        world,
        id,
        creator,
        approvers,
        payees,
        refund_to,
        pool,
        approve_by,
        pay_by,
    }
}

impl Round {
    fn info(&self) -> tab_types::rounds::RoundInfo {
        let res: RoundResponse = self.world.query(
            &self.world.rounds,
            &tab_types::rounds::QueryMsg::Round { round_id: self.id },
        );
        res.round
    }

    fn approve(&mut self, approver: usize) {
        let split_hash = self.info().split_hash.expect("sealed");
        let who = self.approvers[approver].clone();
        self.world.rounds_ok(
            &who,
            ExecuteMsg::ApproveSplit {
                round_id: self.id,
                split_hash,
            },
            &[],
        );
    }
}

#[test]
fn every_skip_reason_and_a_skipped_payee_paid_later() {
    let mut round = sealed_round();
    // After sealing, four payees stop qualifying, each in its own way.
    let dids = round.world.chain.dids.clone();
    dids.not_found(&round.payees[1]);
    dids.deactivate(&round.payees[2]);
    dids.update(&round.payees[3], |r| r.region_id = OTHER_REGION.into());
    dids.set_level(&round.payees[4], 1);
    round.approve(0);
    round.approve(2);
    assert_eq!(round.info().status, RoundStatus::Approved);

    let keeper = round.world.account("keeper");
    let res = round.world.rounds_ok(
        &keeper,
        ExecuteMsg::Pay {
            round_id: round.id,
            limit: Some(50),
        },
        &[],
    );
    let reasons: Vec<&str> = events_of(&res, kind::LINE_SKIPPED)
        .iter()
        .map(|e| attr(e, key::REASON))
        .collect();
    assert_eq!(reasons, ["no_id", "inactive", "region", "kyc"]);
    assert_eq!(events_of(&res, kind::LINE_PAID).len(), 2);
    for i in [0, 5] {
        assert_eq!(round.world.balance(&round.payees[i]), 100 * MEC + SHARE);
    }

    // The inactive payee is reactivated and paid by pay_lines before pay_by.
    dids.update(&round.payees[2], |r| r.status = "DID_STATUS_ACTIVE".into());
    let res = round.world.rounds_ok(
        &keeper,
        ExecuteMsg::PayLines {
            round_id: round.id,
            indices: vec![1, 2],
        },
        &[],
    );
    assert_eq!(events_of(&res, kind::LINE_PAID).len(), 1);
    assert_eq!(attr(one(&res, kind::LINE_SKIPPED), key::REASON), "no_id");
    assert_eq!(round.world.balance(&round.payees[2]), 100 * MEC + SHARE);
    let info = round.info();
    assert_eq!(
        (info.paid.u128(), info.skipped.u128()),
        (3 * SHARE, 3 * SHARE)
    );

    // Closing waits for pay_by while lines are skipped; then everything not
    // paid goes back to refund_to.
    assert!(round
        .world
        .rounds_exec(&keeper, &ExecuteMsg::CloseRound { round_id: round.id }, &[])
        .is_err());
    let now = round.world.now();
    round.world.advance(round.pay_by - now);
    assert!(round
        .world
        .rounds_exec(
            &keeper,
            &ExecuteMsg::PayLines {
                round_id: round.id,
                indices: vec![1],
            },
            &[],
        )
        .is_err());
    let res = round
        .world
        .rounds_ok(&keeper, ExecuteMsg::CloseRound { round_id: round.id }, &[]);
    let closed = one(&res, kind::ROUND_CLOSED);
    assert_eq!(attr(closed, key::SKIPPED), (3 * SHARE).to_string());
    assert_eq!(
        round.world.balance(&round.refund_to),
        round.pool - 3 * SHARE
    );
    let info = round.info();
    assert_eq!(
        info.paid + info.skipped + info.refunded,
        Uint128::new(round.pool)
    );
}

#[test]
fn without_quorum_the_whole_pool_returns() {
    let mut round = sealed_round();
    round.approve(1);
    let keeper = round.world.account("keeper");
    assert!(round
        .world
        .rounds_exec(&keeper, &ExecuteMsg::CloseRound { round_id: round.id }, &[])
        .is_err());
    let now = round.world.now();
    round.world.advance(round.approve_by - now);
    // Too late to approve, and nothing can be paid.
    let split_hash = round.info().split_hash.unwrap();
    let late = round.approvers[0].clone();
    assert!(round
        .world
        .rounds_exec(
            &late,
            &ExecuteMsg::ApproveSplit {
                round_id: round.id,
                split_hash,
            },
            &[],
        )
        .is_err());
    round
        .world
        .rounds_ok(&keeper, ExecuteMsg::CloseRound { round_id: round.id }, &[]);
    assert_eq!(round.world.balance(&round.refund_to), round.pool);
    assert!(round
        .payees
        .iter()
        .all(|p| round.world.balance(p) == 100 * MEC));
}

/// From tab-rounds 0.4.0 a funder's coins come back to the funder when the
/// creator cancels; the creator's pool goes to `refund_to`.
#[test]
fn the_creator_cancels_before_quorum_and_a_funder_gets_its_own_back() {
    let mut round = sealed_round();
    let funder = round.world.person("funder", "261213400001", 1, HOME_REGION);
    let funder_before = round.world.balance(&funder);
    round.world.rounds_ok(
        &funder,
        ExecuteMsg::Fund { round_id: round.id },
        &coins(SHARE, UMEC),
    );
    round.approve(0);
    let creator = round.creator.clone();
    let res = round.world.rounds_ok(
        &creator,
        ExecuteMsg::CancelRound { round_id: round.id },
        &[],
    );
    assert_eq!(
        attr(one(&res, kind::ROUND_CANCELLED), key::RETURNED),
        (round.pool + SHARE).to_string()
    );
    assert_eq!(round.world.balance(&round.refund_to), round.pool);
    assert_eq!(round.world.balance(&funder), funder_before);
    assert_eq!(round.info().status, RoundStatus::Cancelled);
}

/// A round approved under tab-rounds 0.3.0 (stored without `tree_version`,
/// `return_rule` and `funders`, and without contributions) keeps its rules
/// after the registry migrates rounds to this code, and closes with its whole
/// remainder to `refund_to`. This round's `pay_by` falls 1,200 s after its
/// creation, under the 1,800 s testnet migrate delay, as every round's 28
/// days end under the 35-day mainnet delay, so by the time the migration lands
/// the round can only close; paying a 0.3.0 round under this code is covered
/// in the tab-rounds crate tests.
#[test]
fn a_round_approved_under_0_3_0_closes_after_the_migration() {
    use cosmwasm_std::to_json_vec;

    let mut round = sealed_round();
    round.approve(0);
    round.approve(1);
    let keeper = round.world.account("keeper");
    round.world.rounds_ok(
        &keeper,
        ExecuteMsg::Pay {
            round_id: round.id,
            limit: Some(2),
        },
        &[],
    );
    let rounds = round.world.rounds.clone();
    {
        let mut storage = round.world.chain.app.contract_storage_mut(&rounds);
        let stored = tab_rounds::state::ROUNDS
            .load(storage.as_ref(), round.id)
            .unwrap();
        let json = String::from_utf8(to_json_vec(&stored).unwrap()).unwrap();
        let old = json.replace(
            ",\"tree_version\":null,\"return_rule\":\"pro_rata\",\"funders\":1",
            "",
        );
        assert_ne!(old, json, "the 0.4.0 fields were there to remove");
        assert!(!old.contains("return_rule") && !old.contains("funders"));
        storage
            .as_mut()
            .set(&tab_rounds::state::ROUNDS.key(round.id), old.as_bytes());
        tab_rounds::state::CONTRIBUTIONS.remove(storage.as_mut(), (round.id, &stored.creator));
        cw2::set_contract_version(storage.as_mut(), "tab-rounds", "0.3.0").unwrap();
    }
    let code = round.world.chain.app.store_code(rounds_contract());
    round.world.migrate_through_registry(&rounds, code);
    let info = cw2::query_contract_info(&round.world.chain.app.wrap(), rounds.to_string()).unwrap();
    assert_eq!(info.version, "0.4.0");
    let info = round.info();
    assert_eq!(
        (info.mode, info.root, info.processed),
        (tab_types::rounds::RoundMode::Lines, None, 2)
    );
    assert_eq!(
        (info.return_rule, info.funders, info.tree_version),
        (tab_types::rounds::ReturnRule::RefundTo, 0, None)
    );
    let res = round
        .world
        .rounds_ok(&keeper, ExecuteMsg::CloseRound { round_id: round.id }, &[]);
    assert_eq!(
        attr(one(&res, kind::ROUND_CLOSED), key::RETURNED),
        (round.pool - 2 * SHARE).to_string()
    );
    assert_eq!(
        round.world.balance(&round.refund_to),
        round.pool - 2 * SHARE
    );
    assert_eq!(round.world.balance(&round.world.rounds), 0);
}
