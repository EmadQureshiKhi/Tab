//! The change queue's lifetime rules (expiry, pruning, superseding, the cap
//! per kind), the owner's live ME ID at queue time, pausing, the Tab contract
//! list and migrations through the timelock, the registry's own included.

mod common;

use common::*;
use cosmwasm_std::{Addr, Binary, CosmosMsg, WasmMsg};
use cw_multi_test::Executor;
use me_id::MeIdError;
use tab_registry::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, UMEC};
use tab_types::events::{key, kind};
use tab_types::registry::{
    BillingResponse, Change, ChangeTarget, ConfigResponse, ExecuteMsg, PendingChangeResponse,
    PendingChangesResponse, QueryMsg, ServiceTier, APPLY_GRACE_SECS, MAX_MIGRATE_MSG_BYTES,
    MAX_PENDING_CHANGES_PAGE, MAX_QUEUED_PER_KIND, MAX_TAB_CONTRACTS,
};

fn prune(suite: &mut Suite, change_id: u64) -> anyhow::Result<cw_multi_test::AppResponse> {
    let anyone = suite.stranger.clone();
    suite.exec(&anyone, &ExecuteMsg::PruneChange { change_id })
}

fn pending_ids(suite: &Suite, service_id: Option<&str>, limit: Option<u32>) -> Vec<u64> {
    suite
        .query::<PendingChangesResponse>(&QueryMsg::PendingChanges {
            service_id: service_id.map(String::from),
            start_after: None,
            limit,
        })
        .unwrap()
        .changes
        .into_iter()
        .map(|c| c.id)
        .collect()
}

fn code_of(suite: &Suite, contract: &Addr) -> u64 {
    suite
        .chain
        .app
        .wrap()
        .query_wasm_contract_info(contract)
        .unwrap()
        .code_id
}

// ------------------------------------------------------------------ expiry and pruning

#[test]
fn a_change_applies_until_its_expiry_and_is_pruned_after() {
    let mut suite = Suite::new();
    suite.register_default();
    let queued_at = suite.now();
    let on_time = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 2_000)],
    });
    let late = suite.queue_service(Change::SetWindows {
        settlement_window_secs: 600,
        dispute_window_secs: 600,
    });
    let expires_at = queued_at + TIMELOCK + APPLY_GRACE_SECS;

    // Not prunable while it can still apply, the last second included.
    suite.chain.advance(TIMELOCK + APPLY_GRACE_SECS);
    assert_eq!(suite.now(), expires_at);
    let err = prune(&mut suite, late).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotExpired {
            change_id: late,
            expires_at,
            now: expires_at
        }
    );
    // The last second still applies.
    suite.apply(on_time).unwrap();
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(2_000));

    // One second later the other one has expired: anyone prunes it.
    suite.chain.advance(1);
    assert!(matches!(
        contract_err(suite.apply(late).unwrap_err()),
        ContractError::ChangeExpired { .. }
    ));
    let res = prune(&mut suite, late).unwrap();
    let ev = event(&res, kind::CHANGE_DROPPED);
    assert_eq!(attr(ev, key::CHANGE_ID), late.to_string());
    assert_eq!(attr(ev, key::TARGET), SERVICE);
    assert_eq!(attr(ev, key::KIND), "set_windows");
    assert_eq!(attr(ev, key::REASON), "expired");
    assert_eq!(attr(ev, key::SUPERSEDED_BY), "none");
    assert!(suite.pending(late).is_err());
    assert!(pending_ids(&suite, Some(SERVICE), None).is_empty());
    for id in [late, 999] {
        assert_eq!(
            contract_err(prune(&mut suite, id).unwrap_err()),
            ContractError::ChangeUnknown { change_id: id }
        );
    }
    assert_eq!(suite.service(SERVICE).settlement_window_secs, 300);
}

// ------------------------------------------------------------------ superseding

#[test]
fn applying_drops_only_earlier_changes_of_the_same_kind_on_the_same_target() {
    let mut suite = Suite::new();
    suite.register_default();
    let other_owner = suite.chain.people.level_two_b.clone();
    suite.register(&other_owner, "tab.other").unwrap();
    let op_a = suite.chain.account("operator-a");
    let op_b = suite.chain.account("operator-b");
    let op_c = suite.chain.account("operator-c");

    let o1 = suite.queue_service(Change::SetOperator {
        operator: op_a.to_string(),
    });
    let windows = suite.queue_service(Change::SetWindows {
        settlement_window_secs: 600,
        dispute_window_secs: 600,
    });
    let o2 = suite.queue_service(Change::SetOperator {
        operator: op_b.to_string(),
    });
    let o3 = suite.queue_service(Change::SetOperator {
        operator: op_c.to_string(),
    });
    let res = suite
        .queue(
            &other_owner,
            service_target("tab.other"),
            Change::SetOperator {
                operator: op_a.to_string(),
            },
        )
        .unwrap();
    let other: u64 = attr(event(&res, kind::CHANGE_QUEUED), key::CHANGE_ID)
        .parse()
        .unwrap();

    suite.chain.advance(TIMELOCK);
    let res = suite.apply(o2).unwrap();
    // o1 is earlier and the same kind on the same service: dropped.
    let ev = event(&res, kind::CHANGE_DROPPED);
    assert_eq!(attr(ev, key::CHANGE_ID), o1.to_string());
    assert_eq!(attr(ev, key::SUPERSEDED_BY), o2.to_string());
    assert!(suite.pending(o1).is_err());
    // The window change, the later o3 and the other service's change stay.
    assert_eq!(pending_ids(&suite, None, None), [windows, o3, other]);
    suite.apply(o3).unwrap();
    suite.apply(windows).unwrap();
    suite.apply(other).unwrap();
    assert_eq!(suite.service(SERVICE).operator, op_c);
    assert_eq!(suite.service("tab.other").operator, op_a);
}

/// Price changes to different tools are independent: applying a later
/// `set_prices` never drops an earlier one, whatever order anyone applies them
/// in.
#[test]
fn price_changes_never_drop_one_another() {
    let mut suite = Suite::new();
    suite.register_default();
    let search = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 7)],
    });
    let summarise = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("summarise", UMEC, 9)],
    });
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(summarise).unwrap();
    assert!(!has_event(&res, kind::CHANGE_DROPPED));
    assert!(suite.pending(search).is_ok());
    suite.apply(search).unwrap();
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(7));
    assert_eq!(suite.price_of(SERVICE, "summarise", UMEC), Some(9));
}

#[test]
fn at_most_sixteen_changes_of_a_kind_wait_per_target() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let price = |i: u128| Change::SetPrices {
        prices: vec![set_price(&format!("t{i}"), UMEC, 100 + i)],
    };
    let prices: Vec<u64> = (0..MAX_QUEUED_PER_KIND as u128)
        .map(|i| suite.queue_service(price(i)))
        .collect();
    let err = suite
        .queue(&owner, service_target(SERVICE), price(99))
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TooManyQueued {
            max: MAX_QUEUED_PER_KIND
        }
    );
    // Another kind still queues, up to its own cap.
    let operators: Vec<u64> = (0..MAX_QUEUED_PER_KIND)
        .map(|_| {
            suite.queue_service(Change::SetOperator {
                operator: owner.to_string(),
            })
        })
        .collect();
    suite.chain.advance(TIMELOCK);
    // A superseding kind frees its cap at once: the last drops the rest.
    let res = suite.apply(*operators.last().unwrap()).unwrap();
    let dropped = res
        .events
        .iter()
        .filter(|e| e.ty == format!("wasm-{}", kind::CHANGE_DROPPED))
        .count();
    assert_eq!(dropped, MAX_QUEUED_PER_KIND - 1);
    // Price changes free a place as each applies.
    suite.apply(prices[0]).unwrap();
    suite.queue_service(price(99));
}

// ------------------------------------------------------------------ the owner at queue time

#[test]
fn an_owner_change_reads_the_owners_me_id_again() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let change = Change::SetOperator {
        operator: owner.to_string(),
    };

    // A level-1 ID is enough, as at registration.
    suite.chain.dids.set_level(&owner, 1);
    suite.chain.dids.reset_reads();
    suite.queue_service(change.clone());
    assert_eq!(suite.chain.dids.reads_of(&owner), 1);

    // Level 0, a different DID on the same address, or a failing read: refused.
    suite.chain.dids.set_level(&owner, 0);
    let err = suite
        .queue(&owner, service_target(SERVICE), change.clone())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::KycTooLow {
            address: owner.to_string(),
            level: 0
        }
    );
    suite
        .chain
        .dids
        .found(&owner, DidRecord::active("2612129999999", 2, HOME_REGION));
    let err = suite
        .queue(&owner, service_target(SERVICE), change.clone())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::OwnerDidChanged {
            address: owner.to_string()
        }
    );
    suite.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    let err = suite
        .queue(&owner, service_target(SERVICE), change)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MeId(MeIdError::MeIdQueryFailed {
            reason: INVALID_ADDRESS_ERROR.into()
        })
    );

    // Curation's changes read nothing.
    suite.chain.dids.reset_reads();
    suite.curate_queue(service_target(SERVICE), set_tier(ServiceTier::Curated));
    assert_eq!(suite.chain.dids.reads(), 0);
}

#[test]
fn a_tier_change_must_name_the_owners_did() {
    let mut suite = Suite::new();
    suite.register_default();
    let err = suite
        .curate(&ExecuteMsg::QueueChange {
            target: service_target(SERVICE),
            change: Change::SetTier {
                tier: ServiceTier::Curated,
                owner_did: "2612120000002".into(),
            },
        })
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::OwnerDidMismatch {
            expected: "2612120000002".into(),
            found: OWNER_DID.into()
        }
    );
}

// ------------------------------------------------------------------ pausing

#[test]
fn curation_pauses_and_resumes_a_service_and_billing_shows_it() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let billing = |suite: &Suite| -> BillingResponse {
        suite
            .query(&QueryMsg::Billing {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                tools: vec!["search".into()],
            })
            .unwrap()
    };
    assert!(!billing(&suite).paused);

    let err = suite
        .queue(
            &owner,
            service_target(SERVICE),
            Change::SetPaused { paused: true },
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);

    let id = suite.curate_queue(service_target(SERVICE), Change::SetPaused { paused: true });
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(id).unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_APPLIED), key::KIND),
        "set_paused"
    );
    let ev = event(&res, kind::SERVICE_PAUSED);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::PAUSED), "true");
    let answer = billing(&suite);
    assert!(answer.paused && answer.service.unwrap().paused);
    // Prices and collections are still there: only new deliveries stop.
    assert_eq!(answer.prices[0].unit_price.map(|p| p.u128()), Some(1_000));

    let id = suite.curate_queue(service_target(SERVICE), Change::SetPaused { paused: false });
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(id).unwrap();
    assert_eq!(
        attr(event(&res, kind::SERVICE_PAUSED), key::PAUSED),
        "false"
    );
    assert!(!billing(&suite).paused);

    // An unknown service is not paused.
    let unknown: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: "tab.none".into(),
            denom: UMEC.into(),
            tools: vec![],
        })
        .unwrap();
    assert!(!unknown.paused);
}

// ------------------------------------------------------------------ Tab contracts and migrations

#[test]
fn the_tab_contract_list_takes_only_distinct_contracts() {
    let mut suite = Suite::new();
    let curation = suite.curation.clone();
    let registry = suite.registry.to_string();
    let account = suite.chain.account("not-a-contract").into_string();
    let multisig = suite.curation.to_string();
    let cases = [
        (
            vec![account.clone()],
            ContractError::NotAContract {
                field: "tab contract".into(),
                address: account.clone(),
            },
        ),
        (vec![registry], ContractError::RegistryInTabContracts),
        (
            vec![multisig.clone(), multisig.clone()],
            ContractError::DuplicateTabContract {
                address: multisig.clone(),
            },
        ),
        (
            vec![multisig.clone(); MAX_TAB_CONTRACTS + 1],
            ContractError::TooManyTabContracts {
                got: MAX_TAB_CONTRACTS + 1,
                max: MAX_TAB_CONTRACTS,
            },
        ),
    ];
    for (contracts, want) in cases {
        let err = suite
            .queue(
                &curation,
                ChangeTarget::Config {},
                Change::SetTabContracts { contracts },
            )
            .unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    let id = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTabContracts {
            contracts: vec![multisig.clone()],
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(id).unwrap();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.tab_contracts, vec![Addr::unchecked(multisig)]);
}

#[test]
fn a_migration_is_queued_by_curation_for_a_listed_contract_only() {
    let mut suite = Suite::new();
    let curation = suite.curation.clone();
    let owner = suite.owner.clone();
    let stranger_contract = suite.curation.to_string();
    let migrate = |contract: &str, new_code_id: u64, msg: Vec<u8>| Change::Migrate {
        contract: contract.to_string(),
        new_code_id,
        msg: Binary::from(msg),
    };
    let registry = suite.registry.to_string();
    let cases = [
        (
            migrate(&stranger_contract, 1, b"{}".to_vec()),
            ContractError::NotTabContract {
                address: stranger_contract.clone(),
            },
        ),
        (
            migrate(&registry, 0, b"{}".to_vec()),
            ContractError::InvalidCodeId,
        ),
        (
            // No code is stored under this id.
            migrate(&registry, 999, b"{}".to_vec()),
            ContractError::CodeUnknown { code_id: 999 },
        ),
        (
            migrate(&registry, 1, vec![b' '; MAX_MIGRATE_MSG_BYTES + 1]),
            ContractError::MigrateMsgTooLarge {
                got: MAX_MIGRATE_MSG_BYTES + 1,
                max: MAX_MIGRATE_MSG_BYTES,
            },
        ),
        (
            migrate("me1invalid", 1, b"{}".to_vec()),
            ContractError::InvalidAddress {
                field: "contract".into(),
                address: "me1invalid".into(),
            },
        ),
    ];
    for (change, want) in cases {
        let err = suite
            .queue(&curation, ChangeTarget::Config {}, change)
            .unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    let err = suite
        .queue(
            &owner,
            ChangeTarget::Config {},
            migrate(&registry, 1, b"{}".to_vec()),
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
}

#[test]
fn the_registry_migrates_a_listed_contract_and_itself_after_the_migrate_delay() {
    let mut suite = Suite::new();
    suite.register_default();
    let deployer = suite.chain.account("deployer");
    let next_code = suite.chain.app.store_code(registry_contract());

    // A second registry stands in for a Tab contract the registry administers.
    let curation = suite.curation.to_string();
    let registry = suite.registry.clone();
    let tab_contract = suite
        .chain
        .app
        .instantiate_contract(
            suite.registry_code,
            deployer.clone(),
            &tab_types::registry::InstantiateMsg {
                curation,
                timelock_secs: TIMELOCK,
                min_timelock_secs: MIN_TIMELOCK,
                max_settlement_window_secs: MAX_WINDOW,
                tab_contracts: vec![],
                migrate_delay_secs: MIGRATE_DELAY,
            },
            &[],
            "tab-contract",
            Some(registry.to_string()),
        )
        .unwrap();
    // The deployer hands the registry its own admin, as deploy will.
    suite
        .chain
        .app
        .execute(
            deployer,
            CosmosMsg::Wasm(WasmMsg::UpdateAdmin {
                contract_addr: registry.to_string(),
                admin: registry.to_string(),
            }),
        )
        .unwrap();

    let list = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTabContracts {
            contracts: vec![tab_contract.to_string()],
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(list).unwrap();

    let msg = Binary::from(b"{}".to_vec());
    let other = suite.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: tab_contract.to_string(),
            new_code_id: next_code,
            msg: msg.clone(),
        },
    );
    let own = suite.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: registry.to_string(),
            new_code_id: next_code,
            msg,
        },
    );
    // The timelock is not enough for a migration: it waits the migrate delay.
    suite.chain.advance(TIMELOCK);
    for id in [other, own] {
        assert!(matches!(
            contract_err(suite.apply(id).unwrap_err()),
            ContractError::TimelockPending { .. }
        ));
    }
    suite.chain.advance(MIGRATE_DELAY - TIMELOCK - 1);
    for id in [other, own] {
        assert!(matches!(
            contract_err(suite.apply(id).unwrap_err()),
            ContractError::TimelockPending { .. }
        ));
    }
    suite.chain.advance(1);

    // Migrations of different contracts do not supersede each other.
    let res = suite.apply(own).unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_APPLIED), key::KIND),
        "migrate"
    );
    assert!(!has_event(&res, kind::CHANGE_DROPPED));
    assert_eq!(code_of(&suite, &registry), next_code);
    suite.apply(other).unwrap();
    assert_eq!(code_of(&suite, &tab_contract), next_code);

    // State survives the registry's own migration.
    assert_eq!(suite.service(SERVICE).owner, suite.owner);
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.tab_contracts, vec![tab_contract]);
}

/// F5: curation cannot shorten the wait of a migration by lowering the
/// timelock first; every other change still waits only the timelock.
#[test]
fn lowering_the_timelock_never_shortens_a_migration() {
    let mut suite = Suite::new();
    suite.register_default();
    let registry = suite.registry.clone();
    let lower = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock { timelock_secs: 1 },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(lower).unwrap();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(
        (config.timelock_secs, config.migrate_delay_secs),
        (1, MIGRATE_DELAY)
    );

    let code = suite.registry_code;
    let queued_at = suite.chain.app.block_info().time.seconds();
    let migrate = suite.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: registry.to_string(),
            new_code_id: code,
            msg: Binary::from(b"{}".to_vec()),
        },
    );
    let pause = suite.curate_queue(service_target(SERVICE), Change::SetPaused { paused: true });
    let pending: PendingChangeResponse = suite
        .query(&QueryMsg::PendingChange { change_id: migrate })
        .unwrap();
    assert_eq!(pending.change.eta, queued_at + MIGRATE_DELAY);
    suite.chain.advance(1);
    suite.apply(pause).unwrap();
    suite.chain.advance(MIGRATE_DELAY - 2);
    assert!(matches!(
        contract_err(suite.apply(migrate).unwrap_err()),
        ContractError::TimelockPending { .. }
    ));
}

#[test]
fn pending_changes_pages_stay_small() {
    let mut suite = Suite::new();
    suite.register_default();
    let other_owner = suite.chain.people.level_two_b.clone();
    suite.register(&other_owner, "tab.other").unwrap();
    for i in 0..MAX_QUEUED_PER_KIND as u128 {
        suite.queue_service(Change::SetPrices {
            prices: vec![set_price(&format!("t{i}"), UMEC, 10 + i)],
        });
        suite
            .queue(
                &other_owner,
                service_target("tab.other"),
                Change::SetPrices {
                    prices: vec![set_price(&format!("t{i}"), UMEC, 10 + i)],
                },
            )
            .unwrap();
    }
    let max = MAX_PENDING_CHANGES_PAGE as usize;
    assert_eq!(pending_ids(&suite, None, Some(100)).len(), max);
    assert_eq!(pending_ids(&suite, None, None).len(), max);
    assert_eq!(pending_ids(&suite, Some(SERVICE), Some(100)).len(), 16);
}

/// Tab contracts listed at instantiation guard collections from the first
/// block, with the same rules as `set_tab_contracts` except that
/// an entry may be an address with no contract yet (a predicted instantiate2
/// address; the integration tests deploy bond and book at such addresses).
#[test]
fn tab_contracts_listed_at_instantiation_guard_collections_from_genesis() {
    let mut suite = Suite::new();
    let deployer = suite.chain.account("deployer");
    let code = suite.registry_code;
    let curation = suite.curation.to_string();
    let bond_like = suite.curation.clone();
    let account = suite.chain.account("not-a-contract").into_string();
    let msg = |contracts: Vec<String>| tab_types::registry::InstantiateMsg {
        curation: curation.clone(),
        timelock_secs: TIMELOCK,
        min_timelock_secs: MIN_TIMELOCK,
        max_settlement_window_secs: MAX_WINDOW,
        tab_contracts: contracts,
        migrate_delay_secs: MIGRATE_DELAY,
    };
    let cases = [
        (
            vec!["me1invalid".to_string()],
            ContractError::InvalidAddress {
                field: "tab contract".into(),
                address: "me1invalid".into(),
            },
        ),
        (
            vec![bond_like.to_string(), bond_like.to_string()],
            ContractError::DuplicateTabContract {
                address: bond_like.to_string(),
            },
        ),
        (
            vec![bond_like.to_string(); MAX_TAB_CONTRACTS + 1],
            ContractError::TooManyTabContracts {
                got: MAX_TAB_CONTRACTS + 1,
                max: MAX_TAB_CONTRACTS,
            },
        ),
    ];
    for (contracts, want) in cases {
        let err = suite
            .chain
            .app
            .instantiate_contract(code, deployer.clone(), &msg(contracts), &[], "r", None)
            .unwrap_err();
        assert_eq!(contract_err(err), want);
    }

    let registry = suite
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &msg(vec![bond_like.to_string(), account.clone()]),
            &[],
            "tab-registry-2",
            None,
        )
        .unwrap();
    suite.registry = registry;
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(
        config.tab_contracts,
        vec![bond_like.clone(), Addr::unchecked(account.clone())]
    );
    // Both guard collections at once, the one with no contract yet included.
    let owner = suite.owner.clone();
    for listed in [bond_like.to_string(), account.clone()] {
        let mut reg = suite.reg(SERVICE);
        reg.collections = vec![collection(UMEC, &Addr::unchecked(listed.clone()))];
        let err = suite.exec(&owner, &reg.msg()).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::CollectionIsTabContract { address: listed }
        );
    }
    // Later changes to the list still require real contracts.
    let curation = suite.curation.clone();
    let err = suite
        .queue(
            &curation,
            ChangeTarget::Config {},
            Change::SetTabContracts {
                contracts: vec![account.clone()],
            },
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotAContract {
            field: "tab contract".into(),
            address: account
        }
    );
}

/// Of two handovers queued by one curation, anyone may pick which applies, so
/// the one not meant to happen is cancelled first.
#[test]
fn an_unwanted_handover_is_cancelled_before_anyone_can_apply_it() {
    let mut suite = Suite::new();
    let code = suite.multisig_code;
    let stewards = suite.stewards.clone();
    let wanted = instantiate_multisig(&mut suite.chain, code, &stewards);
    let unwanted = instantiate_multisig(&mut suite.chain, code, &stewards);
    let to_unwanted = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: unwanted.to_string(),
        },
    );
    let to_wanted = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetCuration {
            curation: wanted.to_string(),
        },
    );
    suite
        .curate(&ExecuteMsg::CancelChange {
            change_id: to_unwanted,
        })
        .unwrap();
    suite.chain.advance(TIMELOCK);
    assert_eq!(
        contract_err(suite.apply(to_unwanted).unwrap_err()),
        ContractError::ChangeUnknown {
            change_id: to_unwanted
        }
    );
    suite.apply(to_wanted).unwrap();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(config.curation, wanted);
}

/// One price change per (tool, denom) is queued at a time, so an older price
/// never lands after a newer one: a second one is refused until the first is
/// cancelled, applied or expired, while changes to other tools or denoms queue
/// side by side.
#[test]
fn a_price_change_waits_for_any_queued_change_to_the_same_tool_and_denom() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let old = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 7)],
    });
    suite.chain.advance(10);
    let newer = Change::SetPrices {
        prices: vec![
            set_price("summarise", UMEC, 3),
            set_price("search", UMEC, 9),
        ],
    };
    let err = suite
        .queue(&owner, service_target(SERVICE), newer.clone())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::PriceChangeQueued {
            tool: "search".into(),
            denom: UMEC.into(),
            change_id: old
        }
    );
    // A removal of the same pair is refused the same way.
    let err = suite
        .queue(
            &owner,
            service_target(SERVICE),
            Change::SetPrices {
                prices: vec![remove_price("search", UMEC)],
            },
        )
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::PriceChangeQueued { .. }
    ));
    // Another tool queues beside it.
    suite.queue_service(Change::SetPrices {
        prices: vec![set_price("translate", UMEC, 4)],
    });

    // The owner cancels the old change, then the newer one queues and lands;
    // nothing older is left to land after it.
    suite.cancel(&owner, old).unwrap();
    let new = suite.queue_service(newer);
    suite.chain.advance(TIMELOCK);
    suite.apply(new).unwrap();
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(9));
    assert_eq!(
        contract_err(suite.apply(old).unwrap_err()),
        ContractError::ChangeUnknown { change_id: old }
    );

    // Once applied (or expired), a change no longer blocks the pair.
    let again = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 11)],
    });
    suite.chain.advance(TIMELOCK + APPLY_GRACE_SECS + 1);
    suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 12)],
    });
    assert!(matches!(
        contract_err(suite.apply(again).unwrap_err()),
        ContractError::ChangeExpired { .. }
    ));
}

#[test]
fn a_migrate_message_of_exactly_the_largest_size_is_queued() {
    let mut suite = Suite::new();
    let curation = suite.curation.clone();
    let registry = suite.registry.to_string();
    let change = |len: usize| Change::Migrate {
        contract: registry.clone(),
        new_code_id: 1,
        msg: Binary::from(vec![b' '; len]),
    };
    suite
        .queue(
            &curation,
            ChangeTarget::Config {},
            change(MAX_MIGRATE_MSG_BYTES),
        )
        .unwrap();
    assert_eq!(
        contract_err(
            suite
                .queue(
                    &curation,
                    ChangeTarget::Config {},
                    change(MAX_MIGRATE_MSG_BYTES + 1)
                )
                .unwrap_err()
        ),
        ContractError::MigrateMsgTooLarge {
            got: MAX_MIGRATE_MSG_BYTES + 1,
            max: MAX_MIGRATE_MSG_BYTES,
        }
    );
}
