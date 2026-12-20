//! A dispute in each terminal state, with curation's ruling sent through the
//! real multisig, and the dispute cap across the deployed contracts.

use cosmwasm_std::{coins, Addr};
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_tests_integration::*;
use tab_types::book::{
    DeliveryState, DisputeResolver, DisputeStatus, ExecuteMsg, QueryMsg, ServiceStatsResponse,
};
use tab_types::events::{key, kind};

const PRICE_A: u128 = 1_000_000;

struct Case {
    world: World,
    owner: Addr,
    operator: Addr,
    collection: Addr,
    seq: u64,
    amount: u128,
}

/// The deployed contracts, owner A with one agent, and one delivery of two
/// calls on `tab.demo.a` under dispute (escrowed).
fn disputed() -> Case {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("dispute agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    world.deliver_ok(&a, SERVICE_A, 3);
    let seq = world.deliver_ok(&a, SERVICE_A, 2);
    let amount = 2 * PRICE_A;
    let res = world.book_ok(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq,
            reason_hash: hash_of("two answers were empty"),
        },
        &coins(amount, UMEC),
    );
    assert_eq!(
        attr(one(&res, kind::DISPUTE_OPENED), key::AMOUNT),
        amount.to_string()
    );
    let keys = world.services[SERVICE_A].clone();
    Case {
        world,
        owner,
        operator: keys.operator,
        collection: keys.collection,
        seq,
        amount,
    }
}

fn target(seq: u64) -> (String, String, String, u64) {
    (DID_A.into(), SERVICE_A.into(), UMEC.into(), seq)
}

fn accept(seq: u64) -> ExecuteMsg {
    let (did, service_id, denom, seq) = target(seq);
    ExecuteMsg::AcceptDispute {
        did,
        service_id,
        denom,
        seq,
    }
}

fn contest(seq: u64) -> ExecuteMsg {
    let (did, service_id, denom, seq) = target(seq);
    ExecuteMsg::ContestDispute {
        did,
        service_id,
        denom,
        seq,
        reason_hash: hash_of("both answers were delivered"),
    }
}

fn escalate(seq: u64) -> ExecuteMsg {
    let (did, service_id, denom, seq) = target(seq);
    ExecuteMsg::EscalateDispute {
        did,
        service_id,
        denom,
        seq,
    }
}

fn rule(seq: u64, for_owner: bool) -> ExecuteMsg {
    let (did, service_id, denom, seq) = target(seq);
    ExecuteMsg::RuleDispute {
        did,
        service_id,
        denom,
        seq,
        for_owner,
    }
}

fn resolve(seq: u64) -> ExecuteMsg {
    let (did, service_id, denom, seq) = target(seq);
    ExecuteMsg::ResolveExpired {
        did,
        service_id,
        denom,
        seq,
    }
}

impl Case {
    /// Moves past the current deadline of the dispute.
    fn past_deadline(&mut self) {
        let deadline = self.world.dispute(DID_A, SERVICE_A, self.seq).deadline;
        let now = self.world.now();
        self.world.advance(deadline + 1 - now.min(deadline + 1));
    }

    /// The outcome, checked against balances, the delivery and the stats.
    fn assert_outcome(
        &mut self,
        status: DisputeStatus,
        resolver: DisputeResolver,
        owner_before: u128,
        collection_before: u128,
    ) {
        let dispute = self.world.dispute(DID_A, SERVICE_A, self.seq);
        assert_eq!(dispute.status, status);
        assert_eq!(dispute.resolved_by, Some(resolver));
        assert_eq!(
            self.world.balance(&self.world.book),
            self.world.cover_pool(),
            "no escrow left, only the cover pool"
        );
        let delivery = &self.world.deliveries(DID_A, SERVICE_A)[self.seq as usize - 1];
        let stats: ServiceStatsResponse = self.world.book_query(&QueryMsg::ServiceStats {
            service_id: SERVICE_A.into(),
        });
        match status {
            DisputeStatus::Refunded => {
                assert_eq!(delivery.state, DeliveryState::Refunded);
                assert_eq!(self.world.balance(&self.owner), owner_before + self.amount);
                assert_eq!(self.world.balance(&self.collection), collection_before);
                assert_eq!((stats.lost_disputes, stats.upheld_disputes), (1, 0));
            }
            DisputeStatus::Upheld => {
                assert_eq!(delivery.state, DeliveryState::Upheld);
                assert_eq!(self.world.balance(&self.owner), owner_before);
                let fee = self.amount * u128::from(FEE_BPS) / 10_000;
                assert_eq!(
                    self.world.balance(&self.collection),
                    collection_before + self.amount - fee,
                    "released to the service minus the protocol fee"
                );
                assert_eq!((stats.lost_disputes, stats.upheld_disputes), (0, 1));
            }
            DisputeStatus::Split => {
                assert_eq!(delivery.state, DeliveryState::Split);
                let released = self.amount / 2;
                let fee = released * u128::from(FEE_BPS) / 10_000;
                assert_eq!(
                    self.world.balance(&self.owner),
                    owner_before + self.amount - released
                );
                assert_eq!(
                    self.world.balance(&self.collection),
                    collection_before + released - fee,
                    "half released to the service minus the protocol fee on it"
                );
                assert_eq!(
                    (
                        stats.lost_disputes,
                        stats.upheld_disputes,
                        stats.split_disputes
                    ),
                    (0, 0, 1)
                );
            }
            _ => panic!("not a terminal state"),
        }
        assert_eq!(stats.open_disputes, 0);
        // The undisputed rest still settles, and the disputed one is out of it.
        let due = self.world.due(DID_A, SERVICE_A, self.seq).due.u128();
        assert_eq!(due, 3 * PRICE_A);
        let owner = self.owner.clone();
        self.world.settle(&owner, DID_A, SERVICE_A, self.seq, due);
    }

    fn balances(&self) -> (u128, u128) {
        (
            self.world.balance(&self.owner),
            self.world.balance(&self.collection),
        )
    }
}

#[test]
fn the_service_accepts_and_the_owner_is_refunded() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let operator = case.operator.clone();
    case.world.book_ok(&operator, accept(case.seq), &[]);
    case.assert_outcome(
        DisputeStatus::Refunded,
        DisputeResolver::Service,
        owner_before,
        collection_before,
    );
}

#[test]
fn a_silent_service_means_a_refund_after_the_response_window() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let keeper = case.world.account("keeper");
    let err = case.world.book_err(&keeper, resolve(case.seq), &[]);
    assert!(!matches!(err, ContractError::Std(_)), "{err:?}");
    case.past_deadline();
    let res = case.world.book_ok(&keeper, resolve(case.seq), &[]);
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), key::OUTCOME),
        "refunded"
    );
    // Too late to answer now.
    let operator = case.operator.clone();
    assert!(case
        .world
        .book_exec(&operator, &accept(case.seq), &[])
        .is_err());
    case.assert_outcome(
        DisputeStatus::Refunded,
        DisputeResolver::Deadline,
        owner_before,
        collection_before,
    );
}

#[test]
fn a_silent_owner_after_a_contest_means_a_release_to_the_service() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let operator = case.operator.clone();
    case.world.book_ok(&operator, contest(case.seq), &[]);
    assert_eq!(
        case.world.dispute(DID_A, SERVICE_A, case.seq).status,
        DisputeStatus::Contested
    );
    case.past_deadline();
    let keeper = case.world.account("keeper");
    let res = case.world.book_ok(&keeper, resolve(case.seq), &[]);
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), key::OUTCOME),
        "upheld"
    );
    case.assert_outcome(
        DisputeStatus::Upheld,
        DisputeResolver::Deadline,
        owner_before,
        collection_before,
    );
}

#[test]
fn curation_rules_for_the_owner_through_the_multisig() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let (operator, owner) = (case.operator.clone(), case.owner.clone());
    case.world.book_ok(&operator, contest(case.seq), &[]);
    case.world.book_ok(&owner, escalate(case.seq), &[]);
    // Only curation rules: a steward alone, or the owner, is refused.
    let steward = case.world.stewards[0].clone();
    assert!(matches!(
        case.world.book_err(&steward, rule(case.seq, true), &[]),
        ContractError::Unauthorized { .. }
    ));
    let book = case.world.book.clone();
    let res = case.world.curate(&book, &rule(case.seq, true)).unwrap();
    assert_eq!(attr(one(&res, kind::DISPUTE_RULED), key::FOR_OWNER), "true");
    case.assert_outcome(
        DisputeStatus::Refunded,
        DisputeResolver::Curation,
        owner_before,
        collection_before,
    );
}

#[test]
fn curation_rules_for_the_service_through_the_multisig() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let (operator, owner) = (case.operator.clone(), case.owner.clone());
    case.world.book_ok(&operator, contest(case.seq), &[]);
    case.world.book_ok(&owner, escalate(case.seq), &[]);
    let book = case.world.book.clone();
    let res = case.world.curate(&book, &rule(case.seq, false)).unwrap();
    assert_eq!(
        attr(one(&res, kind::DISPUTE_RULED), key::FOR_OWNER),
        "false"
    );
    case.assert_outcome(
        DisputeStatus::Upheld,
        DisputeResolver::Curation,
        owner_before,
        collection_before,
    );
}

/// Since tab-book 0.6.0 a silent curation splits the escrow in half.
#[test]
fn silent_curation_after_an_escalation_splits_the_escrow() {
    let mut case = disputed();
    let (owner_before, collection_before) = case.balances();
    let (operator, owner) = (case.operator.clone(), case.owner.clone());
    case.world.book_ok(&operator, contest(case.seq), &[]);
    case.world.book_ok(&owner, escalate(case.seq), &[]);
    case.past_deadline();
    // A ruling after the window is refused, even through the multisig.
    let book = case.world.book.clone();
    assert!(case.world.curate(&book, &rule(case.seq, false)).is_err());
    let keeper = case.world.account("keeper");
    let res = case.world.book_ok(&keeper, resolve(case.seq), &[]);
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), key::OUTCOME),
        "split"
    );
    case.assert_outcome(
        DisputeStatus::Split,
        DisputeResolver::Deadline,
        owner_before,
        collection_before,
    );
}

#[test]
fn the_dispute_cap_bounds_disputes_across_a_persons_tabs() {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("dispute cap agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    world.authorise(&a, SERVICE_B, 10 * MEC);
    // Five single calls of A (5,000,000 unsettled): 20% is 1,000,000.
    for _ in 0..5 {
        world.deliver_ok(&a, SERVICE_A, 1);
    }
    let open = |seq: u64| ExecuteMsg::OpenDispute {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: hash_of("no answer"),
    };
    world.book_ok(&owner, open(1), &coins(PRICE_A, UMEC));
    let err = world.book_err(&owner, open(2), &coins(PRICE_A, UMEC));
    assert!(
        matches!(err, ContractError::DisputeCapExceeded { .. }),
        "{err:?}"
    );
    // Escrow must equal the delivery amount exactly, checked before the cap.
    let err = world.book_err(&owner, open(3), &coins(PRICE_A - 1, UMEC));
    assert!(
        matches!(err, ContractError::FundsMismatch { .. }),
        "{err:?}"
    );
    // A tab with no open dispute may always open one, whatever the cap.
    let seq = world.deliver_ok(&a, SERVICE_B, 2);
    world.book_ok(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
            seq,
            reason_hash: hash_of("no answer"),
        },
        &coins(1_000_000, UMEC),
    );
    // Only the owner's main address may dispute; an agent never can, even
    // holding the escrow.
    world.chain.fund(&a.addr, MEC, UMEC);
    let err = world.book_err(&a.addr, open(4), &coins(PRICE_A, UMEC));
    assert!(
        matches!(
            err,
            ContractError::NotOwner { .. } | ContractError::Unauthorized { .. }
        ),
        "{err:?}"
    );
    // Once the first dispute is resolved there is room again, until the
    // window closes 240 s after delivery.
    world.book_ok(&world.services[SERVICE_A].operator.clone(), accept(1), &[]);
    world.book_ok(&owner, open(2), &coins(PRICE_A, UMEC));
    world.advance(DISPUTE_WINDOW + 1);
    let err = world.book_err(&owner, open(3), &coins(PRICE_A, UMEC));
    assert!(
        matches!(err, ContractError::DisputeWindowClosed { .. }),
        "{err:?}"
    );
}
