//! Curation through the stock cw3-fixed-multisig, 2 of 3: tiers and config
//! changes go through real proposals and votes, then the timelock.

mod common;

use common::*;
use cosmwasm_std::{to_json_binary, CosmosMsg, WasmMsg};
use cw_multi_test::Executor;
use tab_registry::ContractError;
use tab_types::events::{key, kind};
use tab_types::registry::{
    Change, ChangeTarget, ConfigResponse, ExecuteMsg, QueryMsg, ServiceTier,
};

fn queue_tier_msg(registry: &cosmwasm_std::Addr, tier: ServiceTier) -> CosmosMsg {
    CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: registry.to_string(),
        msg: to_json_binary(&ExecuteMsg::QueueChange {
            target: service_target(SERVICE),
            change: set_tier(tier),
        })
        .unwrap(),
        funds: vec![],
    })
}

#[test]
fn a_tier_change_needs_two_votes_then_the_timelock() {
    let mut suite = Suite::new();
    suite.register_default();
    let registry = suite.registry.clone();

    // One vote (the proposer's) is not enough to execute.
    let id = suite
        .propose(vec![queue_tier_msg(&registry, ServiceTier::Curated)])
        .unwrap();
    let err = suite.execute_proposal(id).unwrap_err();
    assert!(
        err.root_cause()
            .to_string()
            .contains("Proposal must have passed"),
        "{err:?}"
    );

    // The second vote passes it; anyone may execute it.
    suite.vote_yes(1, id).unwrap();
    let queued_at = suite.now();
    let res = suite.execute_proposal(id).unwrap();
    let ev = event(&res, kind::CHANGE_QUEUED);
    assert_eq!(attr(ev, key::KIND), "set_tier");
    assert_eq!(attr(ev, key::TARGET), SERVICE);
    assert_eq!(attr(ev, key::PROPOSER), suite.curation.as_str());
    assert_eq!(attr(ev, key::ETA), (queued_at + TIMELOCK).to_string());
    let change_id: u64 = attr(ev, key::CHANGE_ID).parse().unwrap();

    // Still permissionless until the timelock ends.
    suite.chain.advance(TIMELOCK - 1);
    let err = suite.apply(change_id).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::TimelockPending { .. }
    ));
    assert_eq!(suite.service(SERVICE).tier, ServiceTier::Permissionless);

    suite.chain.advance(1);
    let res = suite.apply(change_id).unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_APPLIED), key::KIND),
        "set_tier"
    );
    let tier = event(&res, kind::SERVICE_TIER);
    assert_eq!(attr(tier, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(tier, key::TIER), "curated");
    assert_eq!(suite.service(SERVICE).tier, ServiceTier::Curated);

    // And back down the same way.
    let id = suite.curate_queue(
        service_target(SERVICE),
        set_tier(ServiceTier::Permissionless),
    );
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(id).unwrap();
    assert_eq!(
        attr(event(&res, kind::SERVICE_TIER), key::TIER),
        "permissionless"
    );
    assert_eq!(suite.service(SERVICE).tier, ServiceTier::Permissionless);
}

#[test]
fn only_stewards_propose_and_each_votes_once() {
    let mut suite = Suite::new();
    suite.register_default();
    let registry = suite.registry.clone();
    let owner = suite.owner.clone();
    let curation = suite.curation.clone();
    let err = suite
        .chain
        .app
        .execute_contract(
            owner,
            curation,
            &cw3_fixed_multisig::msg::ExecuteMsg::Propose {
                title: "self-curate".into(),
                description: "not a steward".into(),
                msgs: vec![queue_tier_msg(&registry, ServiceTier::Curated)],
                latest: None,
            },
            &[],
        )
        .unwrap_err();
    assert!(
        err.root_cause().to_string().contains("Unauthorized"),
        "{err:?}"
    );

    let id = suite
        .propose(vec![queue_tier_msg(&registry, ServiceTier::Curated)])
        .unwrap();
    // The proposer already voted.
    let err = suite.vote_yes(0, id).unwrap_err();
    assert!(
        err.root_cause().to_string().contains("Already voted"),
        "{err:?}"
    );
}

#[test]
fn a_proposal_that_expires_unpassed_changes_nothing() {
    let mut suite = Suite::new();
    suite.register_default();
    let registry = suite.registry.clone();
    let id = suite
        .propose(vec![queue_tier_msg(&registry, ServiceTier::Curated)])
        .unwrap();
    suite.chain.advance(VOTING_SECS + 1);
    let err = suite.vote_yes(1, id).unwrap_err();
    assert!(err.root_cause().to_string().contains("expired"), "{err:?}");
    let err = suite.execute_proposal(id).unwrap_err();
    assert!(
        err.root_cause()
            .to_string()
            .contains("Proposal must have passed"),
        "{err:?}"
    );
    let all: tab_types::registry::PendingChangesResponse = suite
        .query(&QueryMsg::PendingChanges {
            service_id: None,
            start_after: None,
            limit: None,
        })
        .unwrap();
    assert!(all.changes.is_empty());
}

#[test]
fn config_changes_go_through_the_multisig_and_the_timelock() {
    let mut suite = Suite::new();
    let timelock = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock {
            timelock_secs: 172_800,
        },
    );
    let max_window = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetMaxSettlementWindow {
            max_settlement_window_secs: 43_200,
        },
    );
    suite.chain.advance(TIMELOCK - 1);
    for id in [timelock, max_window] {
        assert!(matches!(
            contract_err(suite.apply(id).unwrap_err()),
            ContractError::TimelockPending { .. }
        ));
    }
    suite.chain.advance(1);
    for (id, kind_name) in [
        (timelock, "set_timelock"),
        (max_window, "set_max_settlement_window"),
    ] {
        let res = suite.apply(id).unwrap();
        let ev = event(&res, kind::CHANGE_APPLIED);
        assert_eq!(attr(ev, key::TARGET), "config");
        assert_eq!(attr(ev, key::KIND), kind_name);
    }
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.timelock_secs, 172_800);
    assert_eq!(config.max_settlement_window_secs, 43_200);

    // A change queued now waits the new timelock.
    suite.register_default();
    let queued_at = suite.now();
    let id = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", "umec", 5)],
    });
    assert_eq!(suite.pending(id).unwrap().eta, queued_at + 172_800);
}

/// The timelock floor holds against curation itself: a `set_timelock` below
/// it is refused when queued, the floor itself is accepted, and the floor
/// stays where instantiation put it.
#[test]
fn the_timelock_never_goes_below_its_floor() {
    let mut suite = Suite::with_min_timelock(TESTNET_MIN_TIMELOCK);
    for below in [1, TESTNET_MIN_TIMELOCK - 1] {
        let err = suite
            .curate(&ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: Change::SetTimelock {
                    timelock_secs: below,
                },
            })
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::TimelockBelowFloor {
                got: below,
                min: TESTNET_MIN_TIMELOCK
            }
        );
    }
    let to_floor = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock {
            timelock_secs: TESTNET_MIN_TIMELOCK,
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(to_floor).unwrap();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(
        (config.timelock_secs, config.min_timelock_secs),
        (TESTNET_MIN_TIMELOCK, TESTNET_MIN_TIMELOCK)
    );
    // At the floor, every change still waits the floor.
    suite.register_default();
    let queued_at = suite.now();
    let id = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", "umec", 5)],
    });
    assert_eq!(
        suite.pending(id).unwrap().eta,
        queued_at + TESTNET_MIN_TIMELOCK
    );
}

#[test]
fn queued_changes_keep_their_eta_when_the_timelock_changes() {
    let mut suite = Suite::new();
    suite.register_default();
    // Raise the timelock, then queue; and queue before a later lowering.
    let raise = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock {
            timelock_secs: 3_600,
        },
    );
    let queued_before = suite.now();
    let price = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", "umec", 5)],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(raise).unwrap();
    assert_eq!(suite.pending(price).unwrap().eta, queued_before + TIMELOCK);
    // It applies on its original eta although the timelock is now an hour.
    suite.apply(price).unwrap();
    assert_eq!(suite.price_of(SERVICE, "search", "umec"), Some(5));

    // Lowering the timelock never brings a queued change forward.
    let lower = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock { timelock_secs: 60 },
    );
    suite.chain.advance(1_800);
    let queued_slow = suite.now();
    let slow = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", "umec", 6)],
    });
    let slow_eta = queued_slow + 3_600;
    assert_eq!(suite.pending(slow).unwrap().eta, slow_eta);
    suite.chain.advance(1_800);
    suite.apply(lower).unwrap();

    // A change queued now waits 60 s and applies first...
    let new_operator = suite.chain.account("operator-2");
    let queued_fast = suite.now();
    let fast = suite.queue_service(Change::SetOperator {
        operator: new_operator.to_string(),
    });
    assert_eq!(suite.pending(fast).unwrap().eta, queued_fast + 60);
    suite.chain.advance(60);
    suite.apply(fast).unwrap();
    assert_eq!(suite.service(SERVICE).operator, new_operator);

    // ...while the one queued under the hour-long timelock still waits its hour.
    let err = suite.apply(slow).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TimelockPending {
            change_id: slow,
            eta: slow_eta,
            now: suite.now()
        }
    );
    suite.chain.advance(slow_eta - 1 - suite.now());
    assert!(matches!(
        contract_err(suite.apply(slow).unwrap_err()),
        ContractError::TimelockPending { .. }
    ));
    assert_eq!(suite.price_of(SERVICE, "search", "umec"), Some(5));
    suite.chain.advance(1);
    suite.apply(slow).unwrap();
    assert_eq!(suite.price_of(SERVICE, "search", "umec"), Some(6));
}

/// Two multisigs: the current one and a successor.
fn successor(suite: &mut Suite) -> (cosmwasm_std::Addr, [cosmwasm_std::Addr; 3]) {
    let stewards = [
        suite.chain.account("steward-d"),
        suite.chain.account("steward-e"),
        suite.chain.account("steward-f"),
    ];
    let code = suite.multisig_code;
    (
        instantiate_multisig(&mut suite.chain, code, &stewards),
        stewards,
    )
}

#[test]
fn a_new_curation_takes_over_and_the_old_ones_queued_changes_cannot_apply() {
    let mut suite = Suite::new();
    suite.register_default();
    let old_curation = suite.curation.clone();
    let (new_curation, new_stewards) = successor(&mut suite);

    // The old curation queues a tier change, then hands over.
    let tier = suite.curate_queue(service_target(SERVICE), set_tier(ServiceTier::Curated));
    let handover = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: new_curation.to_string(),
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(handover).unwrap();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.curation, new_curation);

    // The old curation can no longer queue...
    let err = suite
        .curate(&ExecuteMsg::QueueChange {
            target: service_target(SERVICE),
            change: set_tier(ServiceTier::Curated),
        })
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
    // ...and what it queued before can no longer apply.
    let err = suite.apply(tier).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ProposerNotCuration { change_id: tier }
    );
    assert_eq!(suite.service(SERVICE).tier, ServiceTier::Permissionless);
    // Nor can it cancel it: that belongs to the curation of the day.
    let err = suite
        .curate(&ExecuteMsg::CancelChange { change_id: tier })
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);

    suite.curation = new_curation.clone();
    suite.stewards = new_stewards;
    let res = suite
        .curate(&ExecuteMsg::CancelChange { change_id: tier })
        .unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_CANCELLED), key::BY),
        new_curation.as_str()
    );
    assert!(suite.pending(tier).is_err());

    // The new curation queues and applies tiers now.
    let id = suite.curate_queue(service_target(SERVICE), set_tier(ServiceTier::Curated));
    assert_eq!(suite.pending(id).unwrap().proposer, new_curation);
    suite.chain.advance(TIMELOCK);
    suite.apply(id).unwrap();
    assert_eq!(suite.service(SERVICE).tier, ServiceTier::Curated);
    assert_ne!(old_curation, new_curation);
}

/// Changes the old curation queued alongside a handover (a way back to
/// itself, a one-second timelock) never apply after it.
#[test]
fn the_old_curation_cannot_retake_curation_after_a_handover() {
    let mut suite = Suite::new();
    suite.register_default();
    let old_curation = suite.curation.clone();
    let (new_curation, _) = successor(&mut suite);
    let handover = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: new_curation.to_string(),
        },
    );
    let comeback = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: old_curation.to_string(),
        },
    );
    let one_sec = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock { timelock_secs: 1 },
    );
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(handover).unwrap();
    // Both were queued after the handover, so it does not supersede them; they
    // fail because their proposer is no longer curation.
    assert!(!has_event(&res, kind::CHANGE_DROPPED));
    for id in [one_sec, comeback] {
        let err = suite.apply(id).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::ProposerNotCuration { change_id: id }
        );
    }
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.curation, new_curation);
    assert_eq!(config.timelock_secs, TIMELOCK);
}

/// The retired multisig, as proposer, cannot cancel a timelock raise the new
/// curation relies on.
#[test]
fn the_old_curation_cannot_cancel_its_changes_after_a_handover() {
    let mut suite = Suite::new();
    let (new_curation, _) = successor(&mut suite);
    let raise = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock {
            timelock_secs: 172_800,
        },
    );
    let handover = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: new_curation.to_string(),
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(handover).unwrap();
    let err = suite
        .curate(&ExecuteMsg::CancelChange { change_id: raise })
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
    assert!(suite.pending(raise).is_ok());
}

/// Curation is handed only to a contract, never to a plain account.
#[test]
fn curation_can_only_be_handed_to_a_contract() {
    let mut suite = Suite::new();
    let typo = suite.chain.account("nobody-holds-this-key").into_string();
    let err = suite
        .curate(&ExecuteMsg::QueueChange {
            target: ChangeTarget::Config {},
            change: Change::SetCuration {
                curation: typo.clone(),
            },
        })
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotAContract {
            field: "curation".into(),
            address: typo
        }
    );
}

#[test]
fn a_failing_registry_call_fails_the_whole_proposal() {
    let mut suite = Suite::new();
    // A tier change for an unknown service: the proposal cannot execute and
    // stays passed, so it can be executed once the service exists.
    let registry = suite.registry.clone();
    let id = suite
        .propose(vec![queue_tier_msg(&registry, ServiceTier::Curated)])
        .unwrap();
    suite.vote_yes(1, id).unwrap();
    let err = suite.execute_proposal(id).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: SERVICE.into()
        }
    );
    suite.register_default();
    let res = suite.execute_proposal(id).unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_QUEUED), key::KIND),
        "set_tier"
    );
}

/// A tier proposal names the owner it is meant for: passed before anyone
/// registered the id, it never lands on a squatter who registers the id later.
#[test]
fn a_tier_meant_for_one_owner_never_lands_on_a_squatter() {
    let mut suite = Suite::new();
    let registry = suite.registry.clone();
    let id = suite
        .propose(vec![queue_tier_msg(&registry, ServiceTier::Curated)])
        .unwrap();
    suite.vote_yes(1, id).unwrap();
    assert!(suite.execute_proposal(id).is_err());
    // A different ME ID holder registers the id first.
    let squatter = suite.chain.people.level_two_b.clone();
    suite.register(&squatter, SERVICE).unwrap();
    suite.chain.advance(VOTING_SECS + 1);
    let err = suite.execute_proposal(id).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::OwnerDidMismatch {
            expected: OWNER_DID.into(),
            found: "2612120000002".into()
        }
    );
    let service = suite.service(SERVICE);
    assert_eq!(service.owner, squatter);
    assert_eq!(service.tier, ServiceTier::Permissionless);
}
