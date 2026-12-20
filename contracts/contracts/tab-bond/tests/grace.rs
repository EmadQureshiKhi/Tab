//! The credit grace of a requested withdrawal (0.4.0) and the vault
//! proposal's wait of at least the registry's migrate delay.

mod common;

use common::*;
use cosmwasm_std::Addr;
use cw_multi_test::Executor;
use tab_bond::ContractError;
use tab_testing::UMEC;
use tab_types::bond::{FreeResponse, FreeSumResponse, InstantiateMsg, QueryMsg};
use tab_types::events::{key, kind};

/// The free Bond and the credit `free` answers, and the credit `free_sum`
/// answers, which must agree.
fn credit(suite: &Suite, service_id: &str) -> (u128, u128) {
    let one: FreeResponse = suite
        .query(&QueryMsg::Free {
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
        })
        .unwrap();
    let sum: FreeSumResponse = suite
        .query(&QueryMsg::FreeSum {
            service_ids: vec![service_id.to_string()],
            denom: UMEC.to_string(),
        })
        .unwrap();
    assert_eq!(sum.entries[0].free, one.free);
    assert_eq!(sum.entries[0].credit, one.credit, "free and free_sum agree");
    assert_eq!(sum.total, one.free, "the total sums the free Bonds");
    (one.free.u128(), one.credit.u128())
}

/// A request keeps counting toward credit for the grace, while the free Bond
/// falls at once and the withdrawal still waits the whole notice.
#[test]
fn a_requested_withdrawal_counts_toward_credit_until_the_grace_ends() {
    const _: () = assert!(CREDIT_GRACE < NOTICE);
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    assert_eq!(credit(&suite, SERVICE), (1_000, 1_000));
    let requested_at = suite.now();
    let res = suite.request(&owner, SERVICE, UMEC, 400).unwrap();
    // The request's event keeps its attributes.
    assert_eq!(
        attr(event(&res, kind::BOND_WITHDRAW_REQUESTED), key::FREE),
        "600"
    );
    assert_eq!(credit(&suite, SERVICE), (600, 1_000));
    let ledger = suite.ledger(SERVICE).positions;
    assert_eq!(ledger[0].credit_ends, Some(requested_at + CREDIT_GRACE));
    assert_eq!(ledger[0].notice_ends, Some(requested_at + NOTICE));

    suite.chain.advance(CREDIT_GRACE - 1);
    assert_eq!(credit(&suite, SERVICE), (600, 1_000));
    suite.chain.advance(1);
    assert_eq!(credit(&suite, SERVICE), (600, 600));
    // The withdrawal still waits the whole notice.
    let err = suite.withdraw(&owner, SERVICE, UMEC).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NoticeRunning {
            notice_ends: requested_at + NOTICE,
            now: requested_at + CREDIT_GRACE
        }
    );
    suite.chain.advance(NOTICE - CREDIT_GRACE);
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(credit(&suite, SERVICE), (600, 600));
    assert_eq!(suite.ledger(SERVICE).positions[0].credit_ends, None);
    suite.assert_balances_match_ledgers();
}

/// A second request restarts the grace with the notice, for the whole
/// pending amount; cancelling returns it to the free Bond.
#[test]
fn a_second_request_restarts_the_grace_and_a_cancel_ends_it() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 100).unwrap();
    suite.chain.advance(CREDIT_GRACE);
    assert_eq!(credit(&suite, SERVICE), (900, 900));
    let again = suite.now();
    suite.request(&owner, SERVICE, UMEC, 100).unwrap();
    assert_eq!(credit(&suite, SERVICE), (800, 1_000));
    assert_eq!(
        suite.ledger(SERVICE).positions[0].credit_ends,
        Some(again + CREDIT_GRACE)
    );
    suite.chain.advance(CREDIT_GRACE);
    assert_eq!(credit(&suite, SERVICE), (800, 800));
    suite.cancel(&owner, SERVICE, UMEC).unwrap();
    assert_eq!(credit(&suite, SERVICE), (1_000, 1_000));
    assert_eq!(suite.ledger(SERVICE).positions[0].credit_ends, None);
}

/// What the vault takes from the amount pending also leaves the credit at
/// once: credit never counts money the bond no longer holds.
#[test]
fn a_take_from_the_pending_amount_leaves_the_credit_at_once() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 1_000).unwrap();
    assert_eq!(credit(&suite, SERVICE), (0, 1_000));
    let to = suite.stranger.to_string();
    suite.vault_take(SERVICE, UMEC, 300, &to).unwrap();
    assert_eq!(credit(&suite, SERVICE), (0, 700));
    suite.assert_balances_match_ledgers();
}

#[test]
fn the_grace_is_fixed_at_instantiation_and_shorter_than_the_notice() {
    let mut suite = Suite::new();
    assert_eq!(suite.config().credit_grace_secs, CREDIT_GRACE);
    let deployer = suite.chain.account("deployer");
    let registry = suite.registry.to_string();
    let msg = |credit_grace_secs: u64| InstantiateMsg {
        registry: registry.clone(),
        notice_secs: NOTICE,
        credit_grace_secs,
    };
    for grace in [NOTICE, NOTICE + 1, u64::MAX] {
        let err = suite
            .chain
            .app
            .instantiate_contract(
                suite.bond_code,
                deployer.clone(),
                &msg(grace),
                &[],
                "tab-bond",
                None,
            )
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::InvalidCreditGrace {
                got: grace,
                notice: NOTICE
            }
        );
    }
    // Zero counts nothing pending, the rule before 0.4.0.
    for grace in [0, NOTICE - 1] {
        let bond: Addr = suite
            .chain
            .app
            .instantiate_contract(
                suite.bond_code,
                deployer.clone(),
                &msg(grace),
                &[],
                "tab-bond",
                None,
            )
            .unwrap();
        let config: tab_types::bond::ConfigResponse = suite
            .chain
            .app
            .wrap()
            .query_wasm_smart(&bond, &QueryMsg::Config {})
            .unwrap();
        assert_eq!(config.credit_grace_secs, grace);
    }
}

/// A vault can take from Bonds, so it never arrives sooner than a code
/// upgrade: the proposal waits the registry's migrate delay, here longer than
/// twice the notice plus one second.
#[test]
fn a_vault_proposal_waits_at_least_the_registrys_migrate_delay() {
    const _: () = assert!(2 * NOTICE + 1 < MIGRATE_DELAY);
    let mut suite = Suite::new();
    let proposed_at = suite.now();
    let res = suite.propose_vault().unwrap();
    let accept_after = proposed_at + MIGRATE_DELAY;
    assert_eq!(
        attr(event(&res, kind::VAULT_PROPOSED), key::ACCEPT_AFTER),
        accept_after.to_string()
    );
    suite.chain.advance(2 * NOTICE + 1);
    assert_eq!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::VaultDelayRunning {
            accept_after,
            now: proposed_at + 2 * NOTICE + 1
        }
    );
    suite.chain.advance(MIGRATE_DELAY - 2 * NOTICE - 2);
    assert!(matches!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::VaultDelayRunning { .. }
    ));
    suite.chain.advance(1);
    suite.accept_vault().unwrap();
    assert_eq!(suite.config().vault, Some(suite.vault.clone()));
}
