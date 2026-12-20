//! Rules at the bond's edges: the bond follows the registry's curation and
//! never installs a vault at once, a contract that is not a vault is refused,
//! the vault reaches a pending withdrawal, the registry's answers are read
//! leniently, queries with an oversized denom never build a storage key, and
//! a withdrawal requested within one notice always comes before the vault can
//! take it.

mod common;

use std::marker::PhantomData;

use common::*;
use cosmwasm_std::testing::{MockApi, MockQuerier, MockStorage};
use cosmwasm_std::{
    from_json, Addr, Binary, Deps, DepsMut, Empty, Env, MessageInfo, Order, OwnedDeps, Record,
    Response, StdError, StdResult, Storage, Uint128,
};
use cw_multi_test::{ContractWrapper, Executor};
use cw_utils::{Duration, Threshold};
use tab_bond::state::{Position, BONDS};
use tab_bond::ContractError;
use tab_testing::UMEC;
use tab_types::bond::{ExecuteMsg, FreeSumResponse, InstantiateMsg, QueryMsg};
use tab_types::registry;

/// A second 2-of-3 multisig over new stewards.
fn successor(suite: &mut Suite) -> (Addr, [Addr; 3]) {
    let stewards = [
        suite.chain.account("steward-d"),
        suite.chain.account("steward-e"),
        suite.chain.account("steward-f"),
    ];
    let code = suite.multisig_code;
    let deployer = suite.chain.account("deployer");
    let multisig = suite
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &cw3_fixed_multisig::msg::InstantiateMsg {
                voters: stewards
                    .iter()
                    .map(|a| cw3_fixed_multisig::msg::Voter {
                        addr: a.to_string(),
                        weight: 1,
                    })
                    .collect(),
                threshold: Threshold::AbsoluteCount { weight: 2 },
                max_voting_period: Duration::Time(VOTING_SECS),
            },
            &[],
            "tab-curation-2",
            None,
        )
        .unwrap();
    (multisig, stewards)
}

/// Hands the registry's curation to `next` through the current multisig.
fn hand_over(suite: &mut Suite, next: &Addr) {
    let registry = suite.registry.clone();
    let res = suite
        .curate_on(
            &registry,
            &registry::ExecuteMsg::QueueChange {
                target: registry::ChangeTarget::Config {},
                change: registry::Change::SetCuration {
                    curation: next.to_string(),
                },
            },
        )
        .unwrap();
    let change_id: u64 = attr(
        event(&res, tab_types::events::kind::CHANGE_QUEUED),
        tab_types::events::key::CHANGE_ID,
    )
    .parse()
    .unwrap();
    suite.chain.advance(TIMELOCK);
    let anyone = suite.stranger.clone();
    suite
        .chain
        .app
        .execute_contract(
            anyone,
            registry,
            &registry::ExecuteMsg::ApplyChange { change_id },
            &[],
        )
        .unwrap();
}

/// The bond follows the registry's curation: after a handover the retired
/// multisig can neither propose a vault nor see an earlier proposal accepted,
/// and the new curation can. Nothing becomes a vault at once.
#[test]
fn the_bond_follows_the_registrys_curation_and_never_sets_a_vault_at_once() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 500_000, UMEC).unwrap();

    // The old curation proposes, then the registry hands curation over.
    suite.propose_vault().unwrap();
    assert_eq!(suite.config().vault, None);
    let (new_curation, new_stewards) = successor(&mut suite);
    hand_over(&mut suite, &new_curation);

    // Its proposal can no longer be accepted, and it can no longer propose.
    suite.chain.advance(VAULT_DELAY);
    assert_eq!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::CurationChanged
    );
    assert_eq!(
        contract_err(suite.propose_vault().unwrap_err()),
        ContractError::NotCuration
    );
    let thief = suite.chain.account("thief");
    assert_eq!(
        contract_err(
            suite
                .vault_take(SERVICE, UMEC, 500_000, thief.as_str())
                .unwrap_err()
        ),
        ContractError::NotVault
    );

    // The new curation proposes, and the vault is set only after the delay.
    suite.curation = new_curation;
    suite.stewards = new_stewards;
    suite.propose_vault().unwrap();
    suite.chain.advance(VAULT_DELAY);
    suite.accept_vault().unwrap();
    assert_eq!(suite.config().vault, Some(suite.vault.clone()));
}

/// A contract that does not answer `required_bond` (here the registry) is
/// refused as a vault instead of freezing every withdrawal once set.
#[test]
fn a_contract_that_is_not_a_vault_is_refused() {
    let mut suite = Suite::new();
    let registry = suite.registry.to_string();
    let err = suite
        .curate(&ExecuteMsg::ProposeVault {
            vault: registry.clone(),
        })
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotAVault { address: registry }
    );
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 500_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 1).unwrap();
}

/// A pending withdrawal blocked by a risen requirement is still first loss:
/// the vault can take it, so the notice period resolves the standoff.
#[test]
fn the_vault_reaches_a_pending_withdrawal() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.install_vault();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 900).unwrap();
    suite.set_required(SERVICE, UMEC, 500);
    suite.chain.advance(NOTICE);
    assert!(matches!(
        contract_err(suite.withdraw(&owner, SERVICE, UMEC).unwrap_err()),
        ContractError::BelowRequired { .. }
    ));
    let payee = suite.chain.account("payee");
    suite
        .vault_take(SERVICE, UMEC, 600, payee.as_str())
        .unwrap();
    assert_eq!(suite.chain.balance(&payee, UMEC), 600);
    let position = &suite.ledger(SERVICE).positions[0];
    assert_eq!((position.free.u128(), position.pending.u128()), (0, 400));
    suite.assert_balances_match_ledgers();
}

// ------------------------------------------------------------------ answers with fields added later

mod newer_registry {
    //! A registry whose answers carry fields this bond has never heard of.

    use super::*;

    pub fn instantiate(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
        Ok(Response::new())
    }

    pub fn execute(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
        Ok(Response::new())
    }

    pub fn query(_deps: Deps, _env: Env, msg: registry::QueryMsg) -> StdResult<Binary> {
        let json = match msg {
            registry::QueryMsg::Config {} => format!(
                r#"{{"curation":"{curation}","timelock_secs":120,"max_settlement_window_secs":300,
                    "tab_contracts":[],"fee_schedule":{{"steps":[1,2,{{"bps":50}}]}},"version":-1}}"#,
                curation = OWNER.with(|o| o.borrow().clone()),
            ),
            registry::QueryMsg::Billing { .. } => format!(
                r#"{{"service":{{"service_id":"tab.demo.search","owner":"{owner}","owner_did":"1",
                    "operator":"{owner}","collections":[],"settlement_window_secs":300,
                    "dispute_window_secs":300,"tier":"curated","paused":false,"registered_at":1,
                    "badges":["new"]}},"collection":"{owner}","paused":false,"prices":[],
                    "region_rules":{{"ken":true}}}}"#,
                owner = OWNER.with(|o| o.borrow().clone()),
            ),
            _ => return Err(StdError::generic_err("not answered here")),
        };
        Ok(Binary::from(json.into_bytes()))
    }

    thread_local! {
        pub static OWNER: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
    }
}

/// The bond reads the registry's answers leniently: fields added later (of any
/// shape) do not break instantiation, deposits or the owner check.
#[test]
fn the_bond_reads_registry_answers_with_unknown_fields() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    newer_registry::OWNER.with(|o| *o.borrow_mut() = owner.to_string());
    let code = suite
        .chain
        .app
        .store_code(Box::new(ContractWrapper::new_with_empty(
            newer_registry::execute,
            newer_registry::instantiate,
            newer_registry::query,
        )));
    let deployer = suite.chain.account("deployer");
    let newer = suite
        .chain
        .app
        .instantiate_contract(code, deployer.clone(), &Empty {}, &[], "newer", None)
        .unwrap();
    let bond = suite
        .chain
        .app
        .instantiate_contract(
            suite.bond_code,
            deployer,
            &InstantiateMsg {
                registry: newer.to_string(),
                notice_secs: NOTICE,
                credit_grace_secs: CREDIT_GRACE,
            },
            &[],
            "tab-bond-2",
            None,
        )
        .unwrap();
    suite.bond = bond;
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.request(&owner, SERVICE, UMEC, 400).unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 600);
}

// ------------------------------------------------------------------ oversized keys

/// wasmvm refuses a storage key longer than 64 KiB and aborts the call; this
/// storage does the same.
struct CappedStorage(MockStorage);

fn cap(key: &[u8]) {
    assert!(key.len() <= 64 * 1024, "storage key of {} bytes", key.len());
}

impl Storage for CappedStorage {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        cap(key);
        self.0.get(key)
    }

    fn range<'a>(
        &'a self,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        order: Order,
    ) -> Box<dyn Iterator<Item = Record> + 'a> {
        start.map(cap);
        end.map(cap);
        self.0.range(start, end, order)
    }

    fn set(&mut self, key: &[u8], value: &[u8]) {
        cap(key);
        self.0.set(key, value)
    }

    fn remove(&mut self, key: &[u8]) {
        cap(key);
        self.0.remove(key)
    }
}

/// `free_sum` and `free` with an oversized denom answer zero without building a
/// storage key from it, instead of aborting on chain.
#[test]
fn free_queries_with_an_oversized_denom_never_reach_storage() {
    let mut deps = OwnedDeps {
        storage: CappedStorage(MockStorage::default()),
        api: MockApi::default(),
        querier: MockQuerier::<Empty>::default(),
        custom_query_type: PhantomData,
    };
    BONDS
        .save(
            &mut deps.storage,
            (SERVICE, UMEC),
            &Position {
                staked: Uint128::new(5),
                ..Position::default()
            },
        )
        .unwrap();
    let denom = "u".repeat(70 * 1024);
    let env = cosmwasm_std::testing::mock_env();
    let sum: FreeSumResponse = from_json(
        tab_bond::contract::query(
            deps.as_ref(),
            env.clone(),
            QueryMsg::FreeSum {
                service_ids: vec![SERVICE.into()],
                denom: denom.clone(),
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(sum.total, Uint128::zero());
    let free: tab_types::bond::FreeResponse = from_json(
        tab_bond::contract::query(
            deps.as_ref(),
            env,
            QueryMsg::Free {
                service_id: SERVICE.into(),
                denom,
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(free.free, Uint128::zero());
    // An ordinary denom still reads its position.
    let free: tab_types::bond::FreeResponse = from_json(
        tab_bond::contract::query(
            deps.as_ref(),
            cosmwasm_std::testing::mock_env(),
            QueryMsg::Free {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(free.free, Uint128::new(5));
}

/// An owner who requests at the very end of the first notice never meets the
/// vault's acceptance in the same block: the vault is accepted no sooner than
/// one second later (here the registry's migrate delay after the proposal,
/// which is longer), so the withdrawal always comes strictly first.
#[test]
fn an_owner_who_requests_within_one_notice_withdraws_before_the_vault_can_take() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    suite.deposit(&owner, SERVICE, 1_000, UMEC).unwrap();
    suite.propose_vault().unwrap();
    suite.chain.advance(NOTICE);
    suite.request(&owner, SERVICE, UMEC, 1_000).unwrap();
    suite.chain.advance(NOTICE);
    assert!(matches!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::VaultDelayRunning { .. }
    ));
    suite.withdraw(&owner, SERVICE, UMEC).unwrap();
    const _: () = assert!(VAULT_DELAY > 2 * NOTICE);
    suite.chain.advance(VAULT_DELAY - 2 * NOTICE - 1);
    assert!(matches!(
        contract_err(suite.accept_vault().unwrap_err()),
        ContractError::VaultDelayRunning { .. }
    ));
    suite.chain.advance(1);
    suite.accept_vault().unwrap();
    assert_eq!(suite.free(SERVICE, UMEC), 0);
    suite.assert_balances_match_ledgers();
}
