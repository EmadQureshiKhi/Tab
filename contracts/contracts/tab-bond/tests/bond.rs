//! tab-bond on the ME harness with a real registry, curation through the stock
//! cw3-fixed-multisig and a mock vault: every execute with its success and
//! every failure it names, every query, and the balance invariant.

mod common;

use common::*;
use cosmwasm_std::{coin, coins, Addr, Api, Uint128};
use cw_multi_test::Executor;
use tab_bond::contract::CONTRACT_NAME;
use tab_bond::ContractError;
use tab_testing::UMEC;
use tab_types::accounts::module_account_canonical;
use tab_types::bond::{
    BondPosition, ExecuteMsg, FreeEntry, FreeSumResponse, InstantiateMsg, QueryMsg, VaultProposal,
    MAX_FREE_SUM_SERVICES,
};
use tab_types::common::MigrateMsg;
use tab_types::events::{key, kind};

fn blocked_address(suite: &Suite, name: &str) -> String {
    suite
        .chain
        .app
        .api()
        .addr_humanize(&module_account_canonical(name))
        .unwrap()
        .into_string()
}

fn instantiate(suite: &mut Suite, msg: &InstantiateMsg) -> anyhow::Result<Addr> {
    let deployer = suite.chain.account("deployer");
    suite
        .chain
        .app
        .instantiate_contract(suite.bond_code, deployer, msg, &[], "tab-bond", None)
}

fn free_sum(suite: &Suite, ids: &[&str], denom: &str) -> cosmwasm_std::StdResult<FreeSumResponse> {
    suite.query(&QueryMsg::FreeSum {
        service_ids: ids.iter().map(|s| s.to_string()).collect(),
        denom: denom.to_string(),
    })
}

// ------------------------------------------------------------------ instantiate and migrate

#[test]
fn instantiate_records_config_and_version() {
    let suite = Suite::new();
    let config = suite.config();
    assert_eq!(config.registry, suite.registry);
    assert_eq!(config.vault, None);
    assert_eq!(config.proposed_vault, None);
    assert_eq!(config.notice_secs, NOTICE);
    let info = cw2::query_contract_info(&suite.chain.app.wrap(), &suite.bond).unwrap();
    assert_eq!(info.contract, CONTRACT_NAME);
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}

/// The longest notice the registry's migrate delay allows: twice it plus one
/// second (the wait of a vault proposal) stays shorter than the delay.
const MAX_NOTICE: u64 = (MIGRATE_DELAY - 2) / 2;

#[test]
fn instantiate_refuses_bad_addresses_notice_and_funds() {
    let mut suite = Suite::new();
    let good = InstantiateMsg {
        registry: suite.registry.to_string(),
        notice_secs: NOTICE,
        credit_grace_secs: CREDIT_GRACE,
    };
    let cases = [
        (
            InstantiateMsg {
                registry: "me1invalid".into(),
                ..good.clone()
            },
            ContractError::InvalidAddress {
                field: "registry".into(),
                address: "me1invalid".into(),
            },
        ),
        (
            // Shorter than the registry's longest settlement window.
            InstantiateMsg {
                notice_secs: MAX_WINDOW - 1,
                ..good.clone()
            },
            ContractError::InvalidNotice {
                got: MAX_WINDOW - 1,
                min: MAX_WINDOW,
                max: MAX_NOTICE,
            },
        ),
        (
            // As long as the registry's migrate delay: a migration queued
            // when the owner starts leaving could land first.
            InstantiateMsg {
                notice_secs: MIGRATE_DELAY,
                ..good.clone()
            },
            ContractError::InvalidNotice {
                got: MIGRATE_DELAY,
                min: MAX_WINDOW,
                max: MAX_NOTICE,
            },
        ),
        (
            // Under the delay, but a withdrawal while the vault does not
            // answer (twice the notice plus a second) lands exactly on it.
            InstantiateMsg {
                notice_secs: MAX_NOTICE + 1,
                ..good.clone()
            },
            ContractError::InvalidNotice {
                got: MAX_NOTICE + 1,
                min: MAX_WINDOW,
                max: MAX_NOTICE,
            },
        ),
    ];
    for (msg, want) in cases {
        assert_eq!(
            contract_err(instantiate(&mut suite, &msg).unwrap_err()),
            want
        );
    }
    // A registry address that is not a registry: its config cannot be read.
    let not_registry = InstantiateMsg {
        registry: suite.curation.to_string(),
        ..good.clone()
    };
    assert!(matches!(
        contract_err(instantiate(&mut suite, &not_registry).unwrap_err()),
        ContractError::Std(_)
    ));
    // Both notice bounds are accepted; at the longest, the slow exit is one
    // second shorter than the migrate delay.
    const _: () = assert!(2 * MAX_NOTICE + 1 == MIGRATE_DELAY - 1);
    for notice_secs in [MAX_WINDOW, MAX_NOTICE] {
        instantiate(
            &mut suite,
            &InstantiateMsg {
                notice_secs,
                credit_grace_secs: notice_secs - 1,
                ..good.clone()
            },
        )
        .unwrap();
    }
    let rich = suite.owner.clone();
    let err = suite
        .chain
        .app
        .instantiate_contract(
            suite.bond_code,
            rich,
            &good,
            &coins(1, UMEC),
            "tab-bond",
            None,
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn migrate_keeps_state_and_refuses_another_contract() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 500, UMEC).unwrap();
    let deployer = suite.chain.account("deployer");
    suite
        .chain
        .app
        .migrate_contract(
            deployer.clone(),
            suite.bond.clone(),
            &MigrateMsg {},
            suite.bond_code,
        )
        .unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 500);

    // At the same version the stored config must read with this layout.
    {
        let bond = suite.bond.clone();
        let mut storage = suite.chain.app.contract_storage_mut(&bond);
        storage.set(b"config", b"{\"registry\":\"me1old\"}");
    }
    let err = suite
        .chain
        .app
        .migrate_contract(
            deployer.clone(),
            suite.bond.clone(),
            &MigrateMsg {},
            suite.bond_code,
        )
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::MigrateLayout { .. }
    ));

    // A registry (instantiated with an admin) migrated onto this code is refused.
    let registry_code = suite.registry_code;
    let curation = suite.curation.to_string();
    let other = suite
        .chain
        .app
        .instantiate_contract(
            registry_code,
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
            "other",
            Some(deployer.to_string()),
        )
        .unwrap();
    let err = suite
        .chain
        .app
        .migrate_contract(deployer, other, &MigrateMsg {}, suite.bond_code)
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::WrongContract { .. }
    ));
}

// ------------------------------------------------------------------ deposit

#[test]
fn anyone_deposits_for_a_service_in_a_denom_it_accepts() {
    let mut suite = Suite::new();
    let stranger = suite.stranger.clone();
    let owner = suite.owner.clone();
    // A depositor needs no ME ID and no role, and nothing reads one.
    suite.chain.dids.reset_reads();
    let res = suite.deposit(&stranger, SERVICE, 700, UMEC).unwrap();
    let ev = event(&res, kind::BOND_DEPOSITED);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::DENOM), UMEC);
    assert_eq!(attr(ev, key::AMOUNT), "700");
    assert_eq!(attr(ev, key::FROM), stranger.as_str());
    assert_eq!(attr(ev, key::FREE), "700");
    assert_eq!(suite.chain.dids.reads(), 0);

    let res = suite.deposit(&owner, SERVICE, 300, UMEC).unwrap();
    assert_eq!(attr(event(&res, kind::BOND_DEPOSITED), key::FREE), "1000");
    suite.deposit(&owner, SERVICE, 50, USDT).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 1_000);
    assert_eq!(suite.free(SERVICE, USDT), 50);
    assert_eq!(suite.chain.balance(&suite.bond, UMEC), 1_000);
    assert_eq!(suite.chain.balance(&suite.bond, USDT), 50);
    suite.assert_balances_match_ledgers();
}

#[test]
fn deposit_refuses_missing_or_mixed_funds_unknown_services_and_other_denoms() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let other_owner = suite.other_owner.clone();
    let msg = |service_id: &str| ExecuteMsg::Deposit {
        service_id: service_id.to_string(),
    };

    let err = suite.exec(&owner, &msg(SERVICE)).unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
    let err = suite
        .exec_with(&owner, &msg(SERVICE), &[coin(5, UMEC), coin(5, USDT)])
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));

    let err = suite.deposit(&owner, "tab.unknown", 5, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: "tab.unknown".into()
        }
    );
    let err = suite.deposit(&owner, "Not An Id", 5, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: "Not An Id".into()
        }
    );
    // OTHER accepts umec only.
    let err = suite.deposit(&other_owner, OTHER, 5, USDT).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::DenomNotAccepted {
            service_id: OTHER.into(),
            denom: USDT.into()
        }
    );
    assert_eq!(suite.chain.balance(&suite.bond, UMEC), 0);
    assert_eq!(suite.chain.balance(&suite.bond, USDT), 0);
}

// ------------------------------------------------------------------ request and cancel

#[test]
fn the_owner_requests_a_withdrawal_and_the_notice_restarts() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();

    let first = suite.now();
    let res = suite.request(&owner, SERVICE, UMEC, 300).unwrap();
    let ev = event(&res, kind::BOND_WITHDRAW_REQUESTED);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::DENOM), UMEC);
    assert_eq!(attr(ev, key::AMOUNT), "300");
    assert_eq!(attr(ev, key::PENDING), "300");
    assert_eq!(attr(ev, key::NOTICE_ENDS), (first + NOTICE).to_string());
    assert_eq!(attr(ev, key::FREE), "700");
    assert_eq!(suite.free(SERVICE, UMEC), 700);

    // A second request adds to pending and restarts the clock.
    suite.chain.advance(100);
    let second = suite.now();
    let res = suite.request(&owner, SERVICE, UMEC, 200).unwrap();
    let ev = event(&res, kind::BOND_WITHDRAW_REQUESTED);
    assert_eq!(attr(ev, key::PENDING), "500");
    assert_eq!(attr(ev, key::NOTICE_ENDS), (second + NOTICE).to_string());
    assert_eq!(attr(ev, key::FREE), "500");

    // The whole free Bond may be requested.
    suite.request(&owner, SERVICE, UMEC, 500).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 0);
    suite.assert_balances_match_ledgers();
}

#[test]
fn request_withdraw_refuses_others_zero_too_much_and_funds() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let other_owner = suite.other_owner.clone();
    let operator = suite.operator.clone();
    let curation = suite.curation.clone();
    let stranger = suite.stranger.clone();
    suite.deposit(&stranger, SERVICE, 1_000, UMEC).unwrap();

    // The depositor, the operator, curation and another service's owner are not the owner.
    for who in [&stranger, &operator, &curation, &other_owner] {
        let err = suite.request(who, SERVICE, UMEC, 1).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::NotServiceOwner {
                service_id: SERVICE.into()
            }
        );
    }
    let err = suite.request(&owner, SERVICE, UMEC, 0).unwrap_err();
    assert_eq!(contract_err(err), ContractError::ZeroAmount);
    let err = suite.request(&owner, SERVICE, UMEC, 1_001).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InsufficientFree {
            free: Uint128::new(1_000),
            amount: Uint128::new(1_001)
        }
    );
    // A denom with no Bond has nothing free.
    let err = suite.request(&owner, SERVICE, USDT, 1).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InsufficientFree {
            free: Uint128::zero(),
            amount: Uint128::new(1)
        }
    );
    let err = suite.request(&owner, "tab.unknown", UMEC, 1).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: "tab.unknown".into()
        }
    );
    let err = suite
        .exec_with(
            &owner,
            &ExecuteMsg::RequestWithdraw {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                amount: Uint128::new(1),
            },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
    assert_eq!(suite.free(SERVICE, UMEC), 1_000);
}

#[test]
fn the_owner_cancels_a_pending_withdrawal() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let stranger = suite.stranger.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 400).unwrap();

    let err = suite.cancel(&stranger, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotServiceOwner {
            service_id: SERVICE.into()
        }
    );
    let err = suite
        .exec_with(
            &owner,
            &ExecuteMsg::CancelWithdraw {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
            },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));

    let res = suite.cancel(&owner, SERVICE, UMEC).unwrap();
    let ev = event(&res, kind::BOND_WITHDRAW_CANCELLED);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::DENOM), UMEC);
    assert_eq!(attr(ev, key::AMOUNT), "400");
    assert_eq!(attr(ev, key::FREE), "1000");
    let position = &suite.ledger(SERVICE).positions[0];
    assert_eq!(position.pending, Uint128::zero());
    assert_eq!(position.notice_ends, None);

    // Nothing left to cancel or withdraw.
    let err = suite.cancel(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(contract_err(err), ContractError::NothingPending);
    suite.chain.advance(NOTICE);
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(contract_err(err), ContractError::NothingPending);
    suite.assert_balances_match_ledgers();
}

// ------------------------------------------------------------------ withdraw

#[test]
fn withdraw_pays_the_owner_at_the_end_of_the_notice_and_not_before() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let stranger = suite.stranger.clone();
    suite.deposit(&stranger, SERVICE, 1_000, UMEC).unwrap();
    let requested = suite.now();
    suite.request(&owner, SERVICE, UMEC, 600).unwrap();
    let notice_ends = requested + NOTICE;

    suite.chain.advance(NOTICE - 1);
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NoticeRunning {
            notice_ends,
            now: notice_ends - 1
        }
    );
    // Only the owner, even once the notice is over.
    suite.chain.advance(1);
    let err = suite.withdraw(&stranger, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotServiceOwner {
            service_id: SERVICE.into()
        }
    );
    let err = suite
        .exec_with(
            &owner,
            &ExecuteMsg::Withdraw {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
            },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));

    let before = suite.chain.balance(&owner, UMEC);
    let res = suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    let ev = event(&res, kind::BOND_WITHDRAWN);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::DENOM), UMEC);
    assert_eq!(attr(ev, key::AMOUNT), "600");
    assert_eq!(attr(ev, key::TO), owner.as_str());
    assert_eq!(attr(ev, key::FREE), "400");
    assert_eq!(suite.chain.balance(&owner, UMEC), before + 600);
    assert_eq!(
        suite.ledger(SERVICE).positions,
        vec![BondPosition {
            denom: UMEC.into(),
            staked: Uint128::new(1_000),
            withdrawn: Uint128::new(600),
            taken: Uint128::zero(),
            pending: Uint128::zero(),
            notice_ends: None,
            credit_ends: None,
            free: Uint128::new(400),
        }]
    );
    // Paid once.
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(contract_err(err), ContractError::NothingPending);
    suite.assert_balances_match_ledgers();
}

#[test]
fn withdraw_refuses_before_any_request() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(contract_err(err), ContractError::NothingPending);
    let err = suite.withdraw(&owner, "tab.unknown", UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: "tab.unknown".into()
        }
    );
}

#[test]
fn the_owner_can_still_withdraw_a_denom_the_service_dropped() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 900, USDT).unwrap();
    // Drop uusdt from the service's collections through the registry queue.
    let collector = suite.chain.account("collector");
    let registry = suite.registry.clone();
    let res = suite
        .chain
        .app
        .execute_contract(
            owner.clone(),
            registry.clone(),
            &tab_types::registry::ExecuteMsg::QueueChange {
                target: tab_types::registry::ChangeTarget::Service {
                    service_id: SERVICE.into(),
                },
                change: tab_types::registry::Change::SetCollections {
                    collections: vec![tab_types::registry::Collection {
                        denom: UMEC.into(),
                        address: collector.to_string(),
                    }],
                },
            },
            &[],
        )
        .unwrap();
    let change_id: u64 = attr(event(&res, kind::CHANGE_QUEUED), key::CHANGE_ID)
        .parse()
        .unwrap();
    suite.chain.advance(TIMELOCK);
    suite
        .chain
        .app
        .execute_contract(
            owner.clone(),
            registry,
            &tab_types::registry::ExecuteMsg::ApplyChange { change_id },
            &[],
        )
        .unwrap();

    // No new deposits in uusdt, but the existing Bond can leave.
    let err = suite.deposit(&owner, SERVICE, 1, USDT).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::DenomNotAccepted { .. }
    ));
    suite.request(&owner, SERVICE, USDT, 900).unwrap();
    suite.chain.advance(NOTICE);
    suite.withdraw(&owner, SERVICE, USDT).unwrap();
    assert_eq!(suite.free(SERVICE, USDT), 0);
    suite.assert_balances_match_ledgers();
}

// ------------------------------------------------------------------ the vault requirement

#[test]
fn no_vault_means_no_requirement() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    // The mock vault would require everything, but it is not set yet.
    suite.set_required(SERVICE, UMEC, 1_000);
    suite.request(&owner, SERVICE, UMEC, 1_000).unwrap();
    suite.chain.advance(NOTICE);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 0);
}

#[test]
fn a_request_may_not_leave_less_free_than_the_vault_requires() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.set_required(SERVICE, UMEC, 400);

    let err = suite.request(&owner, SERVICE, UMEC, 601).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::BelowRequired {
            required: Uint128::new(400),
            free_after: Uint128::new(399)
        }
    );
    // Exactly the requirement may stay.
    suite.request(&owner, SERVICE, UMEC, 600).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 400);
    let err = suite.request(&owner, SERVICE, UMEC, 1).unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::BelowRequired { .. }
    ));
    // The requirement is per service and denom.
    let other_owner = suite.other_owner.clone();
    suite.deposit(&other_owner, OTHER, 500, UMEC).unwrap();
    suite.request(&other_owner, OTHER, UMEC, 500).unwrap();
}

#[test]
fn a_withdrawal_checks_the_requirement_again() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.set_required(SERVICE, UMEC, 300);
    suite.request(&owner, SERVICE, UMEC, 700).unwrap();
    // The vault's exposure grows during the notice.
    suite.set_required(SERVICE, UMEC, 301);
    suite.chain.advance(NOTICE);
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::BelowRequired {
            required: Uint128::new(301),
            free_after: Uint128::new(300)
        }
    );
    // The owner can put the pending amount back, or wait for the exposure to fall.
    suite.set_required(SERVICE, UMEC, 300);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 300);
    suite.assert_balances_match_ledgers();
}

#[test]
fn a_failing_vault_holds_a_withdrawal_one_more_notice_then_never() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.set_required(SERVICE, UMEC, 900);
    suite.set_vault_failing(true);

    // A request moves nothing out of the vault's reach (pending stays first
    // loss), so it goes ahead while the vault does not answer.
    let requested_at = suite.now();
    suite.request(&owner, SERVICE, UMEC, 400).unwrap();
    suite.chain.advance(NOTICE);
    // The withdrawal itself waits one more notice for the vault (time for
    // curation to replace it)...
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::VaultUnresponsive {
            until: requested_at + 2 * NOTICE
        }
    );
    // ...and an answering vault's requirement still applies.
    suite.set_vault_failing(false);
    assert!(matches!(
        contract_err(suite.withdraw(&owner, SERVICE, UMEC).unwrap_err()),
        ContractError::BelowRequired { .. }
    ));
    // A vault that stays silent never keeps the Bond for good.
    suite.set_vault_failing(true);
    suite.chain.advance(NOTICE);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 600);
    suite.assert_balances_match_ledgers();
}

#[test]
fn an_answer_above_the_bond_holds_the_whole_bond_while_the_vault_answers() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    // An honest vault whose cover was tightened (or a hostile one) answers
    // more than the Bond: that holds the whole Bond, capped at it.
    suite.set_required(SERVICE, UMEC, 20_000);
    let err = suite.request(&owner, SERVICE, UMEC, 1).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::BelowRequired {
            required: Uint128::new(1_000),
            free_after: Uint128::new(999)
        }
    );
    // A withdrawal requested before the answer grew waits for it for good,
    // not one extra notice: the vault answers.
    suite.set_required(SERVICE, UMEC, 0);
    suite.request(&owner, SERVICE, UMEC, 400).unwrap();
    suite.set_required(SERVICE, UMEC, 20_000);
    suite.chain.advance(3 * NOTICE);
    assert!(matches!(
        contract_err(suite.withdraw(&owner, SERVICE, UMEC).unwrap_err()),
        ContractError::BelowRequired { .. }
    ));
    // Once the answer falls, the exit goes ahead.
    suite.set_required(SERVICE, UMEC, 600);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 600);
    suite.assert_balances_match_ledgers();
}

// ------------------------------------------------------------------ take

#[test]
fn the_vault_takes_from_free_first_and_then_from_pending() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let stranger = suite.stranger.clone();
    suite.install_vault();
    suite.deposit(&stranger, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 300).unwrap();
    let lenders = suite.chain.account("lenders");

    let res = suite
        .vault_take(SERVICE, UMEC, 650, lenders.as_str())
        .unwrap();
    let ev = event(&res, kind::BOND_TAKEN);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::DENOM), UMEC);
    assert_eq!(attr(ev, key::AMOUNT), "650");
    assert_eq!(attr(ev, key::TO), lenders.as_str());
    assert_eq!(attr(ev, key::FREE), "50");
    assert_eq!(attr(ev, key::PENDING), "300");
    assert_eq!(suite.chain.balance(&lenders, UMEC), 650);

    // Past the free Bond, a take reaches the amount pending withdrawal.
    let res = suite
        .vault_take(SERVICE, UMEC, 51, lenders.as_str())
        .unwrap();
    let ev = event(&res, kind::BOND_TAKEN);
    assert_eq!(attr(ev, key::FREE), "0");
    assert_eq!(attr(ev, key::PENDING), "299");
    let err = suite
        .vault_take(SERVICE, UMEC, 300, lenders.as_str())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InsufficientBond {
            available: Uint128::new(299),
            amount: Uint128::new(300)
        }
    );
    // What is left pending still pays out after the notice.
    suite.chain.advance(NOTICE);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    let position = &suite.ledger(SERVICE).positions[0];
    assert_eq!(
        (
            position.staked.u128(),
            position.withdrawn.u128(),
            position.taken.u128(),
            position.free.u128()
        ),
        (1_000, 299, 701, 0)
    );
    suite.assert_balances_match_ledgers();
}

#[test]
fn taking_all_that_is_pending_ends_the_notice() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 500, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 200).unwrap();
    let lenders = suite.chain.account("lenders");
    let res = suite
        .vault_take(SERVICE, UMEC, 500, lenders.as_str())
        .unwrap();
    let ev = event(&res, kind::BOND_TAKEN);
    assert_eq!((attr(ev, key::FREE), attr(ev, key::PENDING)), ("0", "0"));
    let position = &suite.ledger(SERVICE).positions[0];
    assert_eq!(position.notice_ends, None);
    suite.chain.advance(NOTICE);
    assert_eq!(
        contract_err(suite.withdraw(&owner, SERVICE, UMEC).unwrap_err()),
        ContractError::NothingPending
    );
    suite.assert_balances_match_ledgers();
}

#[test]
fn only_the_vault_takes_and_never_to_a_blocked_account() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let stranger = suite.stranger.clone();
    let curation = suite.curation.clone();
    let lenders = suite.chain.account("lenders");
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();

    // Before a vault is set, nobody can take, not even the future vault.
    let err = suite
        .vault_take(SERVICE, UMEC, 1, lenders.as_str())
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotVault);

    suite.install_vault();
    let take = Suite::take_msg(SERVICE, UMEC, 1, lenders.as_str());
    for who in [&owner, &stranger, &curation] {
        let err = suite.exec(who, &take).unwrap_err();
        assert_eq!(contract_err(err), ContractError::NotVault);
    }
    let err = suite
        .vault_take(SERVICE, UMEC, 0, lenders.as_str())
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::ZeroAmount);
    let distribution = blocked_address(&suite, "distribution");
    let err = suite
        .vault_take(SERVICE, UMEC, 1, &distribution)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::BlockedRecipient {
            address: distribution
        }
    );
    let err = suite
        .vault_take(SERVICE, UMEC, 1, "me1invalid")
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidAddress {
            field: "recipient".into(),
            address: "me1invalid".into()
        }
    );
    let bond = suite.bond.to_string();
    let err = suite.vault_take(SERVICE, UMEC, 1, &bond).unwrap_err();
    assert_eq!(contract_err(err), ContractError::RecipientIsBond);
    let err = suite
        .vault_take(SERVICE, UMEC, 1_001, lenders.as_str())
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InsufficientBond { .. }
    ));
    let err = suite
        .vault_take("tab.unknown", UMEC, 1, lenders.as_str())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InsufficientBond {
            available: Uint128::zero(),
            amount: Uint128::new(1)
        }
    );
    // Funds attached to a take are refused (sent here by the vault itself).
    let vault = suite.vault.clone();
    suite.chain.fund(&vault, 10, UMEC);
    let err = suite
        .chain
        .app
        .execute_contract(vault, suite.bond.clone(), &take, &coins(1, UMEC))
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
    assert_eq!(suite.free(SERVICE, UMEC), 1_000);
}

// ------------------------------------------------------------------ the vault, in two steps

#[test]
fn curation_proposes_and_anyone_accepts_the_vault_after_twice_the_notice() {
    let mut suite = Suite::new();
    let proposed_at = suite.now();
    let res = suite.propose_vault().unwrap();
    let ev = event(&res, kind::VAULT_PROPOSED);
    let accept_after = proposed_at + VAULT_DELAY;
    assert_eq!(attr(ev, key::VAULT), suite.vault.as_str());
    assert_eq!(attr(ev, key::PROPOSED_BY), suite.curation.as_str());
    assert_eq!(attr(ev, key::ACCEPT_AFTER), accept_after.to_string());
    assert_eq!(
        suite.config().proposed_vault,
        Some(VaultProposal {
            vault: suite.vault.clone(),
            proposed_by: suite.curation.clone(),
            accept_after
        })
    );
    // Not a vault yet: nothing can be taken.
    assert_eq!(suite.config().vault, None);

    suite.chain.advance(VAULT_DELAY - 1);
    let err = suite.accept_vault().unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::VaultDelayRunning {
            accept_after,
            now: accept_after - 1
        }
    );
    suite.chain.advance(1);
    let res = suite.accept_vault().unwrap();
    assert_eq!(
        attr(event(&res, kind::VAULT_SET), key::VAULT),
        suite.vault.as_str()
    );
    let config = suite.config();
    assert_eq!(config.vault, Some(suite.vault.clone()));
    assert_eq!(config.proposed_vault, None);

    // Proposing the vault in force again is refused; a replacement goes
    // through the same proposal and delay (tests-integration, vault.rs).
    assert_eq!(
        contract_err(suite.propose_vault().unwrap_err()),
        ContractError::VaultAlreadySet
    );
    assert_eq!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::NoVaultProposal
    );
}

#[test]
fn propose_vault_refuses_others_accounts_and_contracts_that_are_not_vaults() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let steward = suite.stewards[0].clone();
    let vault = suite.vault.to_string();
    for who in [&owner, &steward] {
        let err = suite
            .exec(
                who,
                &ExecuteMsg::ProposeVault {
                    vault: vault.clone(),
                },
            )
            .unwrap_err();
        assert_eq!(contract_err(err), ContractError::NotCuration);
    }
    let account = suite.chain.account("not-a-contract").into_string();
    let registry = suite.registry.to_string();
    for not_a_vault in [account, registry] {
        let err = suite
            .curate(&ExecuteMsg::ProposeVault {
                vault: not_a_vault.clone(),
            })
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::NotAVault {
                address: not_a_vault
            }
        );
    }
    // A working vault curation could not migrate (its admin is not the
    // registry) is refused.
    let code = suite.chain.app.store_code(vault_contract());
    let deployer = suite.chain.account("deployer");
    let unmigratable = suite
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &cosmwasm_std::Empty {},
            &[],
            "no admin",
            None,
        )
        .unwrap()
        .to_string();
    let err = suite
        .curate(&ExecuteMsg::ProposeVault {
            vault: unmigratable.clone(),
        })
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::VaultAdminNotRegistry {
            address: unmigratable
        }
    );
    let err = suite
        .curate(&ExecuteMsg::ProposeVault {
            vault: "me1invalid".into(),
        })
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidAddress {
            field: "vault".into(),
            address: "me1invalid".into()
        }
    );
    // Funds are refused, here sent by curation itself.
    let curation = suite.curation.clone();
    suite.chain.fund(&curation, 10, UMEC);
    let err = suite
        .chain
        .app
        .execute_contract(
            curation,
            suite.bond.clone(),
            &ExecuteMsg::ProposeVault { vault },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
    // Nothing to accept or cancel.
    assert_eq!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::NoVaultProposal
    );
    assert_eq!(
        contract_err(suite.curate(&ExecuteMsg::CancelVault {}).unwrap_err()),
        ContractError::NoVaultProposal
    );
    assert_eq!(suite.config().proposed_vault, None);
}

#[test]
fn curation_replaces_or_cancels_a_proposal() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.propose_vault().unwrap();
    // A second candidate replaces the first and restarts the delay.
    let code = suite.chain.app.store_code(vault_contract());
    let deployer = suite.chain.account("deployer");
    let second = suite
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &cosmwasm_std::Empty {},
            &[],
            "vault-2",
            Some(suite.registry.to_string()),
        )
        .unwrap();
    suite.chain.advance(VAULT_DELAY - 1);
    let replaced_at = suite.now();
    suite
        .curate(&ExecuteMsg::ProposeVault {
            vault: second.to_string(),
        })
        .unwrap();
    let proposal = suite.config().proposed_vault.unwrap();
    assert_eq!(proposal.vault, second);
    assert_eq!(proposal.accept_after, replaced_at + VAULT_DELAY);
    suite.chain.advance(1);
    assert!(matches!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::VaultDelayRunning { .. }
    ));

    // Only curation cancels.
    let err = suite.exec(&owner, &ExecuteMsg::CancelVault {}).unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
    let res = suite.curate(&ExecuteMsg::CancelVault {}).unwrap();
    let ev = event(&res, kind::VAULT_PROPOSAL_CANCELLED);
    assert_eq!(attr(ev, key::VAULT), second.as_str());
    assert_eq!(attr(ev, key::BY), suite.curation.as_str());
    suite.chain.advance(VAULT_DELAY);
    assert_eq!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::NoVaultProposal
    );
    assert_eq!(suite.config().vault, None);
}

#[test]
fn a_vault_that_stops_answering_is_not_accepted() {
    let mut suite = Suite::new();
    suite.propose_vault().unwrap();
    suite.set_vault_failing(true);
    suite.chain.advance(VAULT_DELAY);
    let err = suite.accept_vault().unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotAVault {
            address: suite.vault.to_string()
        }
    );
    suite.set_vault_failing(false);
    suite.accept_vault().unwrap();
}

// ------------------------------------------------------------------ queries

#[test]
fn free_is_zero_for_unknown_services_and_denoms() {
    let suite = Suite::new();
    assert_eq!(suite.free(SERVICE, UMEC), 0);
    assert_eq!(suite.free("tab.unknown", UMEC), 0);
    assert_eq!(suite.free(&"x".repeat(70_000), UMEC), 0);
    assert!(suite.ledger("tab.unknown").positions.is_empty());
    assert!(suite.ledger(&"x".repeat(70_000)).positions.is_empty());
}

#[test]
fn free_sum_adds_up_to_32_distinct_services_in_request_order() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.deposit(&owner, OTHER, 250, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 100).unwrap();

    let answer = free_sum(&suite, &[OTHER, "tab.unknown", SERVICE], UMEC).unwrap();
    assert_eq!(answer.denom, UMEC);
    assert_eq!(
        answer.entries,
        vec![
            FreeEntry {
                service_id: OTHER.into(),
                free: Uint128::new(250),
                credit: Uint128::new(250),
            },
            FreeEntry {
                service_id: "tab.unknown".into(),
                free: Uint128::zero(),
                credit: Uint128::zero(),
            },
            // The 100 just requested still counts toward credit.
            FreeEntry {
                service_id: SERVICE.into(),
                free: Uint128::new(900),
                credit: Uint128::new(1_000),
            },
        ]
    );
    assert_eq!(answer.total, Uint128::new(1_150));
    let empty = free_sum(&suite, &[], UMEC).unwrap();
    assert!(empty.entries.is_empty() && empty.total.is_zero());

    let err = free_sum(&suite, &[SERVICE, OTHER, SERVICE], UMEC).unwrap_err();
    assert!(
        err.to_string()
            .contains(&format!("service {SERVICE} is listed twice")),
        "{err}"
    );
    let ids: Vec<String> = (0..MAX_FREE_SUM_SERVICES)
        .map(|i| format!("tab.s{i}"))
        .collect();
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    assert_eq!(
        free_sum(&suite, &refs, UMEC).unwrap().entries.len(),
        MAX_FREE_SUM_SERVICES
    );
    let mut too_many = refs.clone();
    too_many.push(SERVICE);
    let err = free_sum(&suite, &too_many, UMEC).unwrap_err();
    assert!(
        err.to_string().contains("at most 32 services per query"),
        "{err}"
    );
}

#[test]
fn ledger_lists_every_denom_in_order() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 80, USDT).unwrap();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    let requested = suite.now();
    suite.request(&owner, SERVICE, USDT, 30).unwrap();
    let ledger = suite.ledger(SERVICE);
    assert_eq!(ledger.service_id, SERVICE);
    assert_eq!(
        ledger.positions,
        vec![
            BondPosition {
                denom: UMEC.into(),
                staked: Uint128::new(1_000),
                withdrawn: Uint128::zero(),
                taken: Uint128::zero(),
                pending: Uint128::zero(),
                notice_ends: None,
                credit_ends: None,
                free: Uint128::new(1_000),
            },
            BondPosition {
                denom: USDT.into(),
                staked: Uint128::new(80),
                withdrawn: Uint128::zero(),
                taken: Uint128::zero(),
                pending: Uint128::new(30),
                notice_ends: Some(requested + NOTICE),
                credit_ends: Some(requested + CREDIT_GRACE),
                free: Uint128::new(50),
            },
        ]
    );
}

// ------------------------------------------------------------------ the balance invariant

#[test]
fn the_bank_balance_always_equals_the_ledgers() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let other_owner = suite.other_owner.clone();
    let stranger = suite.stranger.clone();
    let lenders = suite.chain.account("lenders");
    suite.install_vault();

    suite.deposit(&stranger, SERVICE, 5_000, UMEC).unwrap();
    suite.assert_balances_match_ledgers();
    suite.deposit(&owner, SERVICE, 700, USDT).unwrap();
    suite.deposit(&other_owner, OTHER, 2_000, UMEC).unwrap();
    suite.assert_balances_match_ledgers();
    suite.request(&owner, SERVICE, UMEC, 1_200).unwrap();
    suite.request(&other_owner, OTHER, UMEC, 2_000).unwrap();
    suite.assert_balances_match_ledgers();
    suite
        .vault_take(SERVICE, UMEC, 800, lenders.as_str())
        .unwrap();
    suite.assert_balances_match_ledgers();
    suite.cancel(&other_owner, OTHER, UMEC).unwrap();
    suite.request(&owner, SERVICE, USDT, 700).unwrap();
    suite.chain.advance(NOTICE);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    suite.withdraw(&owner, SERVICE, USDT).unwrap();
    suite.assert_balances_match_ledgers();
    suite
        .vault_take(OTHER, UMEC, 2_000, lenders.as_str())
        .unwrap();
    suite.assert_balances_match_ledgers();

    assert_eq!(suite.free(SERVICE, UMEC), 5_000 - 1_200 - 800);
    assert_eq!(suite.free(SERVICE, USDT), 0);
    assert_eq!(suite.free(OTHER, UMEC), 0);
    assert_eq!(suite.chain.balance(&suite.bond, UMEC), 3_000);
    assert_eq!(suite.chain.balance(&suite.bond, USDT), 0);
    assert_eq!(suite.chain.balance(&lenders, UMEC), 2_800);
}
