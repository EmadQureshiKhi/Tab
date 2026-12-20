//! tab-registry on the ME harness: registration, the change queue and every
//! query, each execute with its success and every failure it names.

mod common;

use common::*;
use cosmwasm_std::{coins, Addr, Api, Uint128};
use cw_multi_test::Executor;
use me_id::MeIdError;
use tab_registry::contract::CONTRACT_NAME;
use tab_registry::state::PRICE_COUNTS;
use tab_registry::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, UMEC};
use tab_types::accounts::module_account_canonical;
use tab_types::common::MigrateMsg;
use tab_types::events::{key, kind};
use tab_types::registry::{
    BillingResponse, Change, ChangeTarget, CollectionInfo, ConfigResponse, ExecuteMsg,
    InstantiateMsg, PendingChangesResponse, PriceKey, PricesResponse, QueryMsg, ServiceTier,
    ServicesResponse, ToolPrice, MAX_BILLING_TOOLS, MAX_COLLECTIONS, MAX_MIGRATE_DELAY_SECS,
    MAX_PRICES_PER_MESSAGE, MAX_TIMELOCK_SECS, SETTLEMENT_WINDOW_CEILING_SECS,
};

const USDT: &str = "uusdt";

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
    suite.chain.app.instantiate_contract(
        suite.registry_code,
        deployer,
        msg,
        &[],
        "tab-registry",
        None,
    )
}

/// Number of stored prices in `denom`, read from the price list.
fn listed_prices(suite: &Suite, denom: &str) -> u32 {
    let list: PricesResponse = suite
        .query(&QueryMsg::Prices {
            service_id: SERVICE.into(),
            start_after: None,
            limit: Some(100),
        })
        .unwrap();
    list.prices.iter().filter(|p| p.denom == denom).count() as u32
}

/// The stored per-denom count, read raw from contract storage.
fn stored_count(suite: &Suite, denom: &str) -> u32 {
    let raw_key = PRICE_COUNTS.key((SERVICE, denom));
    match suite
        .chain
        .app
        .wrap()
        .query_wasm_raw(&suite.registry, raw_key.to_vec())
        .unwrap()
    {
        Some(bytes) => cosmwasm_std::from_json(bytes).unwrap(),
        None => 0,
    }
}

// ------------------------------------------------------------------ instantiate and migrate

#[test]
fn instantiate_records_config_and_version() {
    let suite = Suite::new();
    let config: ConfigResponse = suite.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(
        config,
        ConfigResponse {
            curation: suite.curation.clone(),
            timelock_secs: TIMELOCK,
            min_timelock_secs: MIN_TIMELOCK,
            max_settlement_window_secs: MAX_WINDOW,
            tab_contracts: vec![],
            migrate_delay_secs: MIGRATE_DELAY,
            upgrades_renounced: false,
        }
    );
    let floored = Suite::with_min_timelock(TESTNET_MIN_TIMELOCK);
    let config: ConfigResponse = floored.query(&QueryMsg::Config {}).unwrap();
    assert_eq!(
        (config.timelock_secs, config.min_timelock_secs),
        (TIMELOCK, TESTNET_MIN_TIMELOCK)
    );
    let info = cw2::query_contract_info(&suite.chain.app.wrap(), &suite.registry).unwrap();
    assert_eq!(info.contract, CONTRACT_NAME);
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}

#[test]
fn instantiate_refuses_bad_config_and_funds() {
    let mut suite = Suite::new();
    let good = InstantiateMsg {
        curation: suite.curation.to_string(),
        timelock_secs: TIMELOCK,
        min_timelock_secs: MIN_TIMELOCK,
        max_settlement_window_secs: MAX_WINDOW,
        tab_contracts: vec![],
        migrate_delay_secs: MIGRATE_DELAY,
    };
    let cases = [
        (
            InstantiateMsg {
                curation: "me1invalid".into(),
                ..good.clone()
            },
            ContractError::InvalidAddress {
                field: "curation".into(),
                address: "me1invalid".into(),
            },
        ),
        (
            InstantiateMsg {
                timelock_secs: 0,
                ..good.clone()
            },
            ContractError::InvalidTimelock {
                got: 0,
                max: MAX_TIMELOCK_SECS,
            },
        ),
        (
            InstantiateMsg {
                timelock_secs: MAX_TIMELOCK_SECS + 1,
                ..good.clone()
            },
            ContractError::InvalidTimelock {
                got: MAX_TIMELOCK_SECS + 1,
                max: MAX_TIMELOCK_SECS,
            },
        ),
        (
            InstantiateMsg {
                min_timelock_secs: 0,
                ..good.clone()
            },
            ContractError::InvalidMinTimelock {
                got: 0,
                timelock: TIMELOCK,
            },
        ),
        (
            InstantiateMsg {
                min_timelock_secs: TIMELOCK + 1,
                ..good.clone()
            },
            ContractError::InvalidMinTimelock {
                got: TIMELOCK + 1,
                timelock: TIMELOCK,
            },
        ),
        (
            InstantiateMsg {
                max_settlement_window_secs: 0,
                ..good.clone()
            },
            ContractError::InvalidMaxSettlementWindow {
                got: 0,
                max: SETTLEMENT_WINDOW_CEILING_SECS,
            },
        ),
        (
            InstantiateMsg {
                max_settlement_window_secs: SETTLEMENT_WINDOW_CEILING_SECS + 1,
                ..good.clone()
            },
            ContractError::InvalidMaxSettlementWindow {
                got: SETTLEMENT_WINDOW_CEILING_SECS + 1,
                max: SETTLEMENT_WINDOW_CEILING_SECS,
            },
        ),
        (
            InstantiateMsg {
                migrate_delay_secs: 0,
                ..good.clone()
            },
            ContractError::InvalidMigrateDelay {
                got: 0,
                max: MAX_MIGRATE_DELAY_SECS,
            },
        ),
        (
            InstantiateMsg {
                migrate_delay_secs: MAX_MIGRATE_DELAY_SECS + 1,
                ..good.clone()
            },
            ContractError::InvalidMigrateDelay {
                got: MAX_MIGRATE_DELAY_SECS + 1,
                max: MAX_MIGRATE_DELAY_SECS,
            },
        ),
    ];
    for (msg, want) in cases {
        let err = instantiate(&mut suite, &msg).unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    // Curation must be a contract, not a key someone holds.
    let account = suite.chain.account("one-key").into_string();
    let err = instantiate(
        &mut suite,
        &InstantiateMsg {
            curation: account.clone(),
            ..good.clone()
        },
    )
    .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NotAContract {
            field: "curation".into(),
            address: account
        }
    );
    // The boundaries themselves are accepted.
    instantiate(
        &mut suite,
        &InstantiateMsg {
            timelock_secs: MAX_TIMELOCK_SECS,
            min_timelock_secs: MAX_TIMELOCK_SECS,
            max_settlement_window_secs: SETTLEMENT_WINDOW_CEILING_SECS,
            migrate_delay_secs: MAX_MIGRATE_DELAY_SECS,
            ..good.clone()
        },
    )
    .unwrap();

    let rich = suite.chain.people.level_two.clone();
    let err = suite
        .chain
        .app
        .instantiate_contract(
            suite.registry_code,
            rich,
            &good,
            &coins(1, UMEC),
            "tab-registry",
            None,
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn migrate_keeps_state_and_refuses_another_contract() {
    let mut suite = Suite::new();
    suite.register_default();
    let deployer = suite.chain.account("deployer");
    suite
        .chain
        .app
        .migrate_contract(
            deployer.clone(),
            suite.registry.clone(),
            &MigrateMsg {},
            suite.registry_code,
        )
        .unwrap();
    assert_eq!(suite.service(SERVICE).owner, suite.owner);

    // A multisig migrated onto this code is refused: its stored name differs.
    let stewards = suite.stewards.clone();
    let other = suite
        .chain
        .app
        .instantiate_contract(
            suite.multisig_code,
            deployer.clone(),
            &cw3_fixed_multisig::msg::InstantiateMsg {
                voters: stewards
                    .iter()
                    .map(|a| cw3_fixed_multisig::msg::Voter {
                        addr: a.to_string(),
                        weight: 1,
                    })
                    .collect(),
                threshold: cw_utils::Threshold::AbsoluteCount { weight: 2 },
                max_voting_period: cw_utils::Duration::Time(VOTING_SECS),
            },
            &[],
            "other",
            Some(deployer.to_string()),
        )
        .unwrap();
    let err = suite
        .chain
        .app
        .migrate_contract(deployer, other, &MigrateMsg {}, suite.registry_code)
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::WrongContract { .. }
    ));
}

// ------------------------------------------------------------------ register_service

#[test]
fn register_records_owner_did_operator_and_prices() {
    let mut suite = Suite::new();
    let usdt_collector = suite.chain.account("collector-usdt");
    let owner = suite.owner.clone();
    let msg = ExecuteMsg::RegisterService {
        service_id: SERVICE.into(),
        operator: suite.operator.to_string(),
        // Given out of order; stored sorted by denom.
        collections: vec![
            collection(USDT, &usdt_collector),
            collection(UMEC, &suite.collector),
        ],
        prices: vec![
            price("search", UMEC, 1_000),
            price("search", USDT, 7),
            price("summarise", UMEC, 2_500),
        ],
        settlement_window_secs: 300,
        dispute_window_secs: 240,
    };
    let now = suite.now();
    let res = suite.exec(&owner, &msg).unwrap();

    let ev = event(&res, kind::SERVICE_REGISTERED);
    assert_eq!(attr(ev, key::SERVICE_ID), SERVICE);
    assert_eq!(attr(ev, key::OWNER), owner.as_str());
    assert_eq!(attr(ev, key::OWNER_DID), "2612120000001");
    assert_eq!(attr(ev, key::OPERATOR), suite.operator.as_str());
    assert_eq!(attr(ev, key::DENOMS), "umec,uusdt");
    assert_eq!(attr(ev, key::PRICES), "3");
    assert_eq!(attr(ev, key::SETTLEMENT_WINDOW_SECS), "300");
    assert_eq!(attr(ev, key::DISPUTE_WINDOW_SECS), "240");

    let service = suite.service(SERVICE);
    assert_eq!(service.service_id, SERVICE);
    assert_eq!(service.owner, owner);
    assert_eq!(service.owner_did, "2612120000001");
    assert_eq!(service.operator, suite.operator);
    assert_ne!(service.operator, service.owner);
    assert_eq!(
        service.collections,
        vec![
            CollectionInfo {
                denom: UMEC.into(),
                address: suite.collector.clone()
            },
            CollectionInfo {
                denom: USDT.into(),
                address: usdt_collector
            },
        ]
    );
    assert_eq!(service.settlement_window_secs, 300);
    assert_eq!(service.dispute_window_secs, 240);
    assert_eq!(service.tier, ServiceTier::Permissionless);
    assert_eq!(service.registered_at, now);

    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(1_000));
    assert_eq!(suite.price_of(SERVICE, "search", USDT), Some(7));
    assert_eq!(suite.price_of(SERVICE, "summarise", UMEC), Some(2_500));
    assert_eq!(suite.price_of(SERVICE, "summarise", USDT), None);
    assert_eq!(stored_count(&suite, UMEC), 2);
    assert_eq!(stored_count(&suite, USDT), 1);
    // Exactly one live ME ID read.
    assert_eq!(suite.chain.dids.reads_of(&owner), 1);
}

#[test]
fn register_accepts_level_one_and_no_prices() {
    let mut suite = Suite::new();
    let level_one = suite.chain.people.level_one.clone();
    let msg = Reg {
        prices: vec![],
        ..suite.reg("tab.level.one")
    }
    .msg();
    let res = suite.exec(&level_one, &msg).unwrap();
    assert_eq!(
        attr(event(&res, kind::SERVICE_REGISTERED), key::OWNER_DID),
        "2612120000003"
    );
    assert_eq!(
        attr(event(&res, kind::SERVICE_REGISTERED), key::PRICES),
        "0"
    );
    assert_eq!(suite.service("tab.level.one").owner, level_one);
}

#[test]
fn register_refuses_without_a_usable_me_id() {
    let mut suite = Suite::new();
    let people = suite.chain.people.clone();
    let level_zero = suite.chain.account("level-zero");
    suite.chain.dids.found(
        &level_zero,
        DidRecord::active("2612120000009", 0, HOME_REGION),
    );

    let cases = [
        (
            people.no_id.clone(),
            ContractError::NoMeId {
                address: people.no_id.to_string(),
            },
        ),
        (
            people.sub_account.clone(),
            ContractError::NoMeId {
                address: people.sub_account.to_string(),
            },
        ),
        (
            people.inactive.clone(),
            ContractError::MeIdInactive {
                address: people.inactive.to_string(),
            },
        ),
        (
            level_zero.clone(),
            ContractError::KycTooLow {
                address: level_zero.to_string(),
                level: 0,
            },
        ),
    ];
    for (who, want) in cases {
        let err = suite.register(&who, "tab.refused").unwrap_err();
        assert_eq!(contract_err(err), want, "{who}");
    }

    // Any other read failure aborts rather than counting as "no ID".
    let err = suite
        .register(&people.query_error, "tab.refused")
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MeId(MeIdError::MeIdQueryFailed {
            reason: INVALID_ADDRESS_ERROR.into()
        })
    );

    // An ID that lapses after registration does not affect the service, but
    // the same person cannot register another one.
    suite.register_default();
    let owner = suite.owner.clone();
    suite.chain.dids.deactivate(&owner);
    let err = suite.register(&owner, "tab.second").unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MeIdInactive {
            address: owner.to_string()
        }
    );
    assert!(suite
        .query::<ServicesResponse>(&QueryMsg::Services {
            start_after: None,
            limit: None
        })
        .unwrap()
        .services
        .iter()
        .all(|s| s.service_id == SERVICE));
}

#[test]
fn register_refuses_funds_and_a_taken_or_malformed_id() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();

    let err = suite.register(&owner, SERVICE).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceExists {
            service_id: SERVICE.into()
        }
    );

    for bad in [
        "ab",
        "Tab.demo",
        "tab demo",
        "tab/demo",
        &"a".repeat(65),
        "",
    ] {
        let err = suite.register(&owner, bad).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::InvalidServiceId {
                service_id: bad.into()
            }
        );
    }

    let msg = suite.reg("tab.paid").msg();
    let err = suite
        .chain
        .app
        .execute_contract(owner, suite.registry.clone(), &msg, &coins(5, UMEC))
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn register_validates_operator_collections_prices_and_windows() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let collector = suite.collector.clone();
    let fee_collector = blocked_address(&suite, "fee_collector");
    let base = suite.reg("tab.checked");
    let with = |f: &dyn Fn(&mut Reg)| {
        let mut reg = base.clone();
        f(&mut reg);
        reg.msg()
    };

    let cases: Vec<(ExecuteMsg, ContractError)> = vec![
        (
            with(&|m| m.operator = "me1invalid".into()),
            ContractError::InvalidAddress {
                field: "operator".into(),
                address: "me1invalid".into(),
            },
        ),
        (
            with(&|m| m.collections.clear()),
            ContractError::CollectionCount {
                got: 0,
                max: MAX_COLLECTIONS,
            },
        ),
        (
            with(&|m| {
                m.collections = (0..=MAX_COLLECTIONS)
                    .map(|i| collection(&format!("denom{i}"), &collector))
                    .collect();
                m.prices.clear();
            }),
            ContractError::CollectionCount {
                got: MAX_COLLECTIONS + 1,
                max: MAX_COLLECTIONS,
            },
        ),
        (
            with(&|m| m.collections[0].denom = "u".into()),
            ContractError::InvalidDenom { denom: "u".into() },
        ),
        (
            with(&|m| m.collections.push(collection(UMEC, &collector))),
            ContractError::DuplicateDenom { denom: UMEC.into() },
        ),
        (
            with(&|m| m.collections[0].address = "ME1NOTNORMAL".into()),
            ContractError::InvalidAddress {
                field: "collection".into(),
                address: "ME1NOTNORMAL".into(),
            },
        ),
        (
            with(&|m| m.collections[0].address = fee_collector.clone()),
            ContractError::BlockedCollection {
                address: fee_collector.clone(),
            },
        ),
        (
            with(&|m| {
                m.prices = (0..=MAX_PRICES_PER_MESSAGE)
                    .map(|i| price(&format!("tool{i}"), UMEC, 1))
                    .collect()
            }),
            ContractError::TooManyPrices {
                got: MAX_PRICES_PER_MESSAGE + 1,
                max: MAX_PRICES_PER_MESSAGE,
            },
        ),
        (
            with(&|m| m.prices[0].tool = "Search".into()),
            ContractError::InvalidTool {
                tool: "Search".into(),
            },
        ),
        (
            with(&|m| m.prices[0].tool = String::new()),
            ContractError::InvalidTool { tool: "".into() },
        ),
        (
            with(&|m| m.prices[0].unit_price = Uint128::zero()),
            ContractError::ZeroPrice {
                tool: "search".into(),
                denom: UMEC.into(),
            },
        ),
        (
            with(&|m| m.prices.push(price("search", UMEC, 3))),
            ContractError::DuplicatePrice {
                tool: "search".into(),
                denom: UMEC.into(),
            },
        ),
        (
            with(&|m| m.prices.push(price("search", USDT, 3))),
            ContractError::DenomNotAccepted { denom: USDT.into() },
        ),
        (
            with(&|m| m.dispute_window_secs = 0),
            ContractError::InvalidWindows {
                settlement: 300,
                dispute: 0,
                max: MAX_WINDOW,
            },
        ),
        (
            with(&|m| m.dispute_window_secs = 301),
            ContractError::InvalidWindows {
                settlement: 300,
                dispute: 301,
                max: MAX_WINDOW,
            },
        ),
        (
            with(&|m| m.settlement_window_secs = MAX_WINDOW + 1),
            ContractError::InvalidWindows {
                settlement: MAX_WINDOW + 1,
                dispute: 240,
                max: MAX_WINDOW,
            },
        ),
    ];
    for (msg, want) in cases {
        let err = suite.exec(&owner, &msg).unwrap_err();
        assert_eq!(contract_err(err), want);
    }
    // Nothing was read from ME ID for malformed input.
    assert_eq!(suite.chain.dids.reads_of(&owner), 0);

    // The bounds themselves: 8 collections, 64 prices, equal windows at the maximum.
    let msg = with(&|m| {
        m.collections = (0..MAX_COLLECTIONS)
            .map(|i| collection(&format!("denom{i}"), &collector))
            .collect();
        m.prices = (0..MAX_PRICES_PER_MESSAGE)
            .map(|i| price(&format!("tool{i}"), "denom0", 1))
            .collect();
        m.settlement_window_secs = MAX_WINDOW;
        m.dispute_window_secs = MAX_WINDOW;
    });
    suite.exec(&owner, &msg).unwrap();
}

// ------------------------------------------------------------------ queue_change

#[test]
fn owner_queues_a_price_change_behind_the_timelock() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let now = suite.now();
    let change = Change::SetPrices {
        prices: vec![set_price("search", UMEC, 1_500)],
    };
    let res = suite
        .queue(&owner, service_target(SERVICE), change.clone())
        .unwrap();
    let ev = event(&res, kind::CHANGE_QUEUED);
    assert_eq!(attr(ev, key::CHANGE_ID), "1");
    assert_eq!(attr(ev, key::TARGET), SERVICE);
    assert_eq!(attr(ev, key::KIND), "set_prices");
    assert_eq!(attr(ev, key::PROPOSER), owner.as_str());
    assert_eq!(attr(ev, key::ETA), (now + TIMELOCK).to_string());

    let pending = suite.pending(1).unwrap();
    assert_eq!(pending.id, 1);
    assert_eq!(pending.target, service_target(SERVICE));
    assert_eq!(pending.change, change);
    assert_eq!(pending.proposer, owner);
    assert_eq!(pending.queued_at, now);
    assert_eq!(pending.eta, now + TIMELOCK);
    // Queued is not applied.
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(1_000));

    // Ids increase.
    let second = suite.queue_service(Change::SetOperator {
        operator: owner.to_string(),
    });
    assert_eq!(second, 2);
}

#[test]
fn queue_change_refuses_the_wrong_sender() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let operator = suite.operator.clone();
    let stranger = suite.stranger.clone();
    let curation = suite.curation.clone();
    let prices = Change::SetPrices {
        prices: vec![set_price("search", UMEC, 1)],
    };

    // Not the owner: a stranger, the operator, and curation itself.
    for who in [&stranger, &operator, &curation] {
        let err = suite
            .queue(who, service_target(SERVICE), prices.clone())
            .unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::NotServiceOwner {
                service_id: SERVICE.into()
            }
        );
    }
    // The owner cannot set a tier or touch the config.
    let err = suite
        .queue(
            &owner,
            service_target(SERVICE),
            set_tier(ServiceTier::Curated),
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
    for change in [
        Change::SetTimelock { timelock_secs: 60 },
        Change::SetMaxSettlementWindow {
            max_settlement_window_secs: 60,
        },
        Change::SetCuration {
            curation: owner.to_string(),
        },
    ] {
        let err = suite
            .queue(&owner, ChangeTarget::Config {}, change)
            .unwrap_err();
        assert_eq!(contract_err(err), ContractError::NotCuration);
    }
    // A steward alone is not curation either.
    let steward = suite.stewards[0].clone();
    let err = suite
        .queue(
            &steward,
            service_target(SERVICE),
            set_tier(ServiceTier::Curated),
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::NotCuration);
}

#[test]
fn queue_change_refuses_a_mismatched_target_unknown_service_and_funds() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let curation = suite.curation.clone();

    let err = suite
        .queue(
            &curation,
            ChangeTarget::Config {},
            set_tier(ServiceTier::Curated),
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::WrongTarget {
            kind: "set_tier".into()
        }
    );
    let err = suite
        .queue(
            &owner,
            ChangeTarget::Config {},
            Change::SetPrices {
                prices: vec![set_price("search", UMEC, 1)],
            },
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::WrongTarget {
            kind: "set_prices".into()
        }
    );
    let err = suite
        .queue(
            &curation,
            service_target(SERVICE),
            Change::SetTimelock { timelock_secs: 60 },
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::WrongTarget {
            kind: "set_timelock".into()
        }
    );

    let err = suite
        .queue(
            &owner,
            service_target("tab.unknown"),
            Change::SetOperator {
                operator: owner.to_string(),
            },
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ServiceUnknown {
            service_id: "tab.unknown".into()
        }
    );

    let err = suite
        .chain
        .app
        .execute_contract(
            owner.clone(),
            suite.registry.clone(),
            &ExecuteMsg::QueueChange {
                target: service_target(SERVICE),
                change: Change::SetOperator {
                    operator: owner.to_string(),
                },
            },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn queue_change_validates_every_service_change_now() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let collector = suite.collector.clone();
    let wasm_module = blocked_address(&suite, "wasm");
    let cases: Vec<(Change, ContractError)> = vec![
        (
            Change::SetPrices { prices: vec![] },
            ContractError::NoPrices,
        ),
        (
            Change::SetPrices {
                prices: (0..=MAX_PRICES_PER_MESSAGE)
                    .map(|i| set_price(&format!("t{i}"), UMEC, 1))
                    .collect(),
            },
            ContractError::TooManyPrices {
                got: MAX_PRICES_PER_MESSAGE + 1,
                max: MAX_PRICES_PER_MESSAGE,
            },
        ),
        (
            Change::SetPrices {
                prices: vec![set_price("search", UMEC, 0)],
            },
            ContractError::ZeroPrice {
                tool: "search".into(),
                denom: UMEC.into(),
            },
        ),
        (
            Change::SetPrices {
                prices: vec![set_price("search", USDT, 4)],
            },
            ContractError::DenomNotAccepted { denom: USDT.into() },
        ),
        (
            Change::SetPrices {
                prices: vec![set_price("a b", UMEC, 4)],
            },
            ContractError::InvalidTool { tool: "a b".into() },
        ),
        (
            Change::SetPrices {
                prices: vec![remove_price("search", "x")],
            },
            ContractError::InvalidDenom { denom: "x".into() },
        ),
        (
            Change::SetPrices {
                prices: vec![set_price("search", UMEC, 4), remove_price("search", UMEC)],
            },
            ContractError::DuplicatePrice {
                tool: "search".into(),
                denom: UMEC.into(),
            },
        ),
        (
            Change::SetCollections {
                collections: vec![],
            },
            ContractError::CollectionCount {
                got: 0,
                max: MAX_COLLECTIONS,
            },
        ),
        (
            Change::SetCollections {
                collections: vec![collection(UMEC, &collector), collection(UMEC, &collector)],
            },
            ContractError::DuplicateDenom { denom: UMEC.into() },
        ),
        (
            Change::SetCollections {
                collections: vec![collection(UMEC, &Addr::unchecked(wasm_module.clone()))],
            },
            ContractError::BlockedCollection {
                address: wasm_module.clone(),
            },
        ),
        (
            // Dropping umec while it still has prices.
            Change::SetCollections {
                collections: vec![collection(USDT, &collector)],
            },
            ContractError::DenomHasPrices { denom: UMEC.into() },
        ),
        (
            Change::SetWindows {
                settlement_window_secs: 100,
                dispute_window_secs: 101,
            },
            ContractError::InvalidWindows {
                settlement: 100,
                dispute: 101,
                max: MAX_WINDOW,
            },
        ),
        (
            Change::SetWindows {
                settlement_window_secs: MAX_WINDOW + 1,
                dispute_window_secs: 1,
            },
            ContractError::InvalidWindows {
                settlement: MAX_WINDOW + 1,
                dispute: 1,
                max: MAX_WINDOW,
            },
        ),
        (
            Change::SetOperator {
                operator: "me1invalid".into(),
            },
            ContractError::InvalidAddress {
                field: "operator".into(),
                address: "me1invalid".into(),
            },
        ),
    ];
    for (change, want) in cases {
        let err = suite
            .queue(&owner, service_target(SERVICE), change.clone())
            .unwrap_err();
        assert_eq!(contract_err(err), want, "{change:?}");
    }
    let all: PendingChangesResponse = suite
        .query(&QueryMsg::PendingChanges {
            service_id: None,
            start_after: None,
            limit: None,
        })
        .unwrap();
    assert!(all.changes.is_empty());
}

#[test]
fn queue_change_validates_every_config_change_now() {
    let mut suite = Suite::new();
    let curation = suite.curation.clone();
    let cases = [
        (
            Change::SetTimelock { timelock_secs: 0 },
            ContractError::InvalidTimelock {
                got: 0,
                max: MAX_TIMELOCK_SECS,
            },
        ),
        (
            Change::SetTimelock {
                timelock_secs: MAX_TIMELOCK_SECS + 1,
            },
            ContractError::InvalidTimelock {
                got: MAX_TIMELOCK_SECS + 1,
                max: MAX_TIMELOCK_SECS,
            },
        ),
        (
            Change::SetMaxSettlementWindow {
                max_settlement_window_secs: 0,
            },
            ContractError::InvalidMaxSettlementWindow {
                got: 0,
                max: SETTLEMENT_WINDOW_CEILING_SECS,
            },
        ),
        (
            Change::SetCuration {
                curation: "me1invalid".into(),
            },
            ContractError::InvalidAddress {
                field: "curation".into(),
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
}

// ------------------------------------------------------------------ apply_change: the price path

#[test]
fn a_price_change_applies_at_eta_and_not_a_second_before() {
    let mut suite = Suite::new();
    suite.register_default();
    let queued_at = suite.now();
    let id = suite.queue_service(Change::SetPrices {
        prices: vec![
            set_price("search", UMEC, 1_500),
            remove_price("summarise", UMEC),
            set_price("translate", UMEC, 900),
        ],
    });
    let eta = queued_at + TIMELOCK;

    // eta - 1: refused, nothing changes.
    suite.chain.advance(TIMELOCK - 1);
    assert_eq!(suite.now(), eta - 1);
    let err = suite.apply(id).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TimelockPending {
            change_id: id,
            eta,
            now: eta - 1
        }
    );
    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: vec!["search".into(), "summarise".into(), "translate".into()],
        })
        .unwrap();
    assert_eq!(
        billing.prices,
        vec![
            ToolPrice {
                tool: "search".into(),
                unit_price: Some(Uint128::new(1_000))
            },
            ToolPrice {
                tool: "summarise".into(),
                unit_price: Some(Uint128::new(2_500))
            },
            ToolPrice {
                tool: "translate".into(),
                unit_price: None
            },
        ]
    );

    // eta exactly: applied, by anyone.
    suite.chain.advance(1);
    assert_eq!(suite.now(), eta);
    let res = suite.apply(id).unwrap();
    let ev = event(&res, kind::CHANGE_APPLIED);
    assert_eq!(attr(ev, key::CHANGE_ID), id.to_string());
    assert_eq!(attr(ev, key::TARGET), SERVICE);
    assert_eq!(attr(ev, key::KIND), "set_prices");
    assert!(!has_event(&res, kind::SERVICE_TIER));

    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: vec!["search".into(), "summarise".into(), "translate".into()],
        })
        .unwrap();
    assert_eq!(
        billing.prices,
        vec![
            ToolPrice {
                tool: "search".into(),
                unit_price: Some(Uint128::new(1_500))
            },
            ToolPrice {
                tool: "summarise".into(),
                unit_price: None
            },
            ToolPrice {
                tool: "translate".into(),
                unit_price: Some(Uint128::new(900))
            },
        ]
    );
    assert_eq!(stored_count(&suite, UMEC), listed_prices(&suite, UMEC));
    assert_eq!(stored_count(&suite, UMEC), 2);

    // Applied once only.
    let err = suite.apply(id).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ChangeUnknown { change_id: id }
    );
    assert!(suite.pending(id).is_err());
}

#[test]
fn apply_change_refuses_an_unknown_id_and_funds() {
    let mut suite = Suite::new();
    let err = suite.apply(42).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ChangeUnknown { change_id: 42 }
    );
    let funded = suite.chain.people.level_two_b.clone();
    let err = suite
        .chain
        .app
        .execute_contract(
            funded,
            suite.registry.clone(),
            &ExecuteMsg::ApplyChange { change_id: 1 },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn price_counts_follow_every_set_and_removal() {
    let mut suite = Suite::new();
    suite.register_default();
    let steps = vec![
        // A new price, an overwrite and a no-op removal.
        vec![
            set_price("translate", UMEC, 10),
            set_price("search", UMEC, 11),
            remove_price("absent", UMEC),
        ],
        // Remove two, add another.
        vec![
            remove_price("search", UMEC),
            remove_price("summarise", UMEC),
            set_price("lookup", UMEC, 12),
        ],
        // Remove everything left.
        vec![
            remove_price("lookup", UMEC),
            remove_price("translate", UMEC),
        ],
    ];
    let expected = [3, 2, 0];
    for (prices, want) in steps.into_iter().zip(expected) {
        let id = suite.queue_service(Change::SetPrices { prices });
        suite.chain.advance(TIMELOCK);
        suite.apply(id).unwrap();
        assert_eq!(listed_prices(&suite, UMEC), want);
        assert_eq!(stored_count(&suite, UMEC), want);
    }
    // With no prices left, umec can be dropped.
    let usdt_collector = suite.chain.account("collector-usdt");
    let id = suite.queue_service(Change::SetCollections {
        collections: vec![collection(USDT, &usdt_collector)],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(id).unwrap();
    assert_eq!(
        suite.service(SERVICE).collections,
        vec![CollectionInfo {
            denom: USDT.into(),
            address: usdt_collector
        }]
    );
}

#[test]
fn a_price_change_fails_at_apply_once_its_denom_is_dropped() {
    let mut suite = Suite::new();
    let usdt_collector = suite.chain.account("collector-usdt");
    let owner = suite.owner.clone();
    let msg = Reg {
        collections: vec![
            collection(UMEC, &suite.collector),
            collection(USDT, &usdt_collector),
        ],
        ..suite.reg(SERVICE)
    }
    .msg();
    suite.exec(&owner, &msg).unwrap();

    // Both valid when queued: uusdt has no prices and is accepted.
    let drop_usdt = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &suite.collector.clone())],
    });
    let price_usdt = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", USDT, 3)],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(drop_usdt).unwrap();
    let err = suite.apply(price_usdt).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::DenomNotAccepted { denom: USDT.into() }
    );
    // The failed change stays queued until cancelled; the price never appeared.
    assert!(suite.pending(price_usdt).is_ok());
    assert_eq!(suite.price_of(SERVICE, "search", USDT), None);
    suite.cancel(&owner, price_usdt).unwrap();
    assert!(suite.pending(price_usdt).is_err());
}

#[test]
fn a_collection_change_fails_at_apply_once_the_dropped_denom_has_prices() {
    let mut suite = Suite::new();
    let usdt_collector = suite.chain.account("collector-usdt");
    let owner = suite.owner.clone();
    let msg = Reg {
        collections: vec![
            collection(UMEC, &suite.collector),
            collection(USDT, &usdt_collector),
        ],
        ..suite.reg(SERVICE)
    }
    .msg();
    suite.exec(&owner, &msg).unwrap();

    let price_usdt = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", USDT, 3)],
    });
    let drop_usdt = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &suite.collector.clone())],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(price_usdt).unwrap();
    let err = suite.apply(drop_usdt).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::DenomHasPrices { denom: USDT.into() }
    );
    assert_eq!(suite.service(SERVICE).collections.len(), 2);
    assert_eq!(suite.price_of(SERVICE, "search", USDT), Some(3));
}

#[test]
fn a_window_change_fails_at_apply_once_curation_lowers_the_maximum() {
    let mut suite = Suite::new();
    suite.register_default();
    let windows = suite.queue_service(Change::SetWindows {
        settlement_window_secs: 3_600,
        dispute_window_secs: 3_600,
    });
    let lower = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetMaxSettlementWindow {
            max_settlement_window_secs: 1_800,
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(lower).unwrap();
    let err = suite.apply(windows).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::InvalidWindows {
            settlement: 3_600,
            dispute: 3_600,
            max: 1_800
        }
    );
    // The service keeps its windows; existing windows above a new maximum stay.
    let service = suite.service(SERVICE);
    assert_eq!(
        (service.settlement_window_secs, service.dispute_window_secs),
        (300, 240)
    );
}

#[test]
fn collections_windows_and_operator_apply_after_the_timelock() {
    let mut suite = Suite::new();
    suite.register_default();
    let new_collector = suite.chain.account("collector-2");
    let usdt_collector = suite.chain.account("collector-usdt");
    let new_operator = suite.chain.account("operator-2");

    let collections = suite.queue_service(Change::SetCollections {
        collections: vec![
            collection(USDT, &usdt_collector),
            collection(UMEC, &new_collector),
        ],
    });
    let windows = suite.queue_service(Change::SetWindows {
        settlement_window_secs: 21_600,
        dispute_window_secs: 21_600,
    });
    let operator = suite.queue_service(Change::SetOperator {
        operator: new_operator.to_string(),
    });
    suite.chain.advance(TIMELOCK);
    for (id, kind_name) in [
        (collections, "set_collections"),
        (windows, "set_windows"),
        (operator, "set_operator"),
    ] {
        let res = suite.apply(id).unwrap();
        assert_eq!(
            attr(event(&res, kind::CHANGE_APPLIED), key::KIND),
            kind_name
        );
    }
    let service = suite.service(SERVICE);
    assert_eq!(
        service.collections,
        vec![
            CollectionInfo {
                denom: UMEC.into(),
                address: new_collector.clone()
            },
            CollectionInfo {
                denom: USDT.into(),
                address: usdt_collector
            },
        ]
    );
    assert_eq!(
        (service.settlement_window_secs, service.dispute_window_secs),
        (21_600, 21_600)
    );
    assert_eq!(service.operator, new_operator);
    // Owner and DID never change.
    assert_eq!(service.owner, suite.owner);
    assert_eq!(service.owner_did, "2612120000001");

    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: vec![],
        })
        .unwrap();
    assert_eq!(billing.collection, Some(new_collector));
}

#[test]
fn queued_changes_apply_without_reading_me_id() {
    // Only registration reads ME ID: a change queued by an owner whose ID has
    // since lapsed still applies, and applying reads nothing.
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let new_operator = suite.chain.account("operator-2");
    let id = suite.queue_service(Change::SetOperator {
        operator: new_operator.to_string(),
    });
    suite.chain.dids.deactivate(&owner);
    suite.chain.advance(TIMELOCK);
    suite.chain.dids.reset_reads();
    suite.apply(id).unwrap();
    assert_eq!(suite.service(SERVICE).operator, new_operator);
    assert_eq!(suite.chain.dids.reads(), 0);
}

// ------------------------------------------------------------------ cancel_change

#[test]
fn the_proposer_or_curation_cancels_and_nobody_else() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let operator = suite.operator.clone();
    let stranger = suite.stranger.clone();
    let first = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 9)],
    });
    let second = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("summarise", UMEC, 8)],
    });

    for who in [&stranger, &operator] {
        let err = suite.cancel(who, first).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::NotProposerOrCuration { change_id: first }
        );
    }

    let res = suite.cancel(&owner, first).unwrap();
    let ev = event(&res, kind::CHANGE_CANCELLED);
    assert_eq!(attr(ev, key::CHANGE_ID), first.to_string());
    assert_eq!(attr(ev, key::TARGET), SERVICE);
    assert_eq!(attr(ev, key::KIND), "set_prices");
    assert_eq!(attr(ev, key::BY), owner.as_str());

    // Curation cancels the owner's change through a real proposal.
    let res = suite
        .curate(&ExecuteMsg::CancelChange { change_id: second })
        .unwrap();
    assert_eq!(
        attr(event(&res, kind::CHANGE_CANCELLED), key::BY),
        suite.curation.as_str()
    );

    // Cancelled changes are gone and cannot be applied.
    suite.chain.advance(TIMELOCK);
    for id in [first, second] {
        let err = suite.apply(id).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::ChangeUnknown { change_id: id }
        );
        let err = suite.cancel(&owner, id).unwrap_err();
        assert_eq!(
            contract_err(err),
            ContractError::ChangeUnknown { change_id: id }
        );
    }
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(1_000));
    let listed: PendingChangesResponse = suite
        .query(&QueryMsg::PendingChanges {
            service_id: Some(SERVICE.into()),
            start_after: None,
            limit: None,
        })
        .unwrap();
    assert!(listed.changes.is_empty());

    let err = suite
        .chain
        .app
        .execute_contract(
            owner,
            suite.registry.clone(),
            &ExecuteMsg::CancelChange { change_id: 1 },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

// ------------------------------------------------------------------ queries

#[test]
fn services_page_in_id_order() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let other = suite.chain.people.level_two_b.clone();
    for (who, id) in [
        (&owner, "tab.c"),
        (&other, "tab.a"),
        (&owner, "tab.b"),
        (&other, "tab.d"),
    ] {
        suite.register(who, id).unwrap();
    }
    let page = |suite: &Suite, start_after: Option<&str>, limit: Option<u32>| -> Vec<String> {
        suite
            .query::<ServicesResponse>(&QueryMsg::Services {
                start_after: start_after.map(String::from),
                limit,
            })
            .unwrap()
            .services
            .into_iter()
            .map(|s| s.service_id)
            .collect()
    };
    assert_eq!(
        page(&suite, None, None),
        ["tab.a", "tab.b", "tab.c", "tab.d"]
    );
    assert_eq!(page(&suite, None, Some(2)), ["tab.a", "tab.b"]);
    assert_eq!(page(&suite, Some("tab.b"), Some(2)), ["tab.c", "tab.d"]);
    assert_eq!(page(&suite, Some("tab.d"), None), Vec::<String>::new());
    assert_eq!(page(&suite, None, Some(0)), ["tab.a"]);
    assert_eq!(suite.service("tab.a").owner, other);

    let err = suite
        .query::<cosmwasm_std::Empty>(&QueryMsg::Service {
            service_id: "tab.none".into(),
        })
        .unwrap_err();
    assert!(
        err.to_string().contains("unknown service tab.none"),
        "{err}"
    );
}

#[test]
fn price_and_prices_queries() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let usdt_collector = suite.chain.account("collector-usdt");
    let msg = Reg {
        collections: vec![
            collection(UMEC, &suite.collector),
            collection(USDT, &usdt_collector),
        ],
        prices: vec![
            price("b", UMEC, 2),
            price("a", UMEC, 1),
            price("c", UMEC, 3),
            price("a.x", UMEC, 4),
            price("a", USDT, 5),
            price("a-z", UMEC, 6),
        ],
        ..suite.reg(SERVICE)
    }
    .msg();
    suite.exec(&owner, &msg).unwrap();

    assert_eq!(suite.price_of(SERVICE, "a", UMEC), Some(1));
    assert_eq!(suite.price_of(SERVICE, "a", USDT), Some(5));
    assert_eq!(suite.price_of(SERVICE, "b", USDT), None);
    assert_eq!(suite.price_of(SERVICE, "a umec", UMEC), None);
    assert_eq!(suite.price_of("tab.none", "a", UMEC), None);
    assert_eq!(suite.price_of(&"x".repeat(70_000), "a", UMEC), None);
    assert_eq!(suite.price_of(SERVICE, &"t".repeat(70_000), UMEC), None);

    let page = |suite: &Suite, start_after: Option<PriceKey>, limit: Option<u32>| -> Vec<String> {
        suite
            .query::<PricesResponse>(&QueryMsg::Prices {
                service_id: SERVICE.into(),
                start_after,
                limit,
            })
            .unwrap()
            .prices
            .into_iter()
            .map(|p| format!("{}:{}:{}", p.tool, p.denom, p.unit_price))
            .collect()
    };
    // Ordered by (tool, denom), whatever the tool lengths.
    assert_eq!(
        page(&suite, None, None),
        [
            "a:umec:1",
            "a:uusdt:5",
            "a-z:umec:6",
            "a.x:umec:4",
            "b:umec:2",
            "c:umec:3"
        ]
    );
    let key = |tool: &str, denom: &str| {
        Some(PriceKey {
            tool: tool.into(),
            denom: denom.into(),
        })
    };
    assert_eq!(
        page(&suite, key("a", UMEC), Some(2)),
        ["a:uusdt:5", "a-z:umec:6"]
    );
    assert_eq!(page(&suite, key("a.x", UMEC), Some(1)), ["b:umec:2"]);
    assert_eq!(page(&suite, key("c", UMEC), None), Vec::<String>::new());
    let err = suite
        .query::<PricesResponse>(&QueryMsg::Prices {
            service_id: "tab.none".into(),
            start_after: None,
            limit: None,
        })
        .unwrap_err();
    assert!(
        err.to_string().contains("unknown service tab.none"),
        "{err}"
    );
}

#[test]
fn billing_answers_in_request_order_and_never_fails_for_an_unknown_service() {
    let mut suite = Suite::new();
    suite.register_default();
    let tools = vec![
        "summarise".to_string(),
        "missing".to_string(),
        "Not A Tool".to_string(),
        "search".to_string(),
        "search".to_string(),
    ];
    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: tools.clone(),
        })
        .unwrap();
    assert_eq!(billing.service, Some(suite.service(SERVICE)));
    assert_eq!(billing.collection, Some(suite.collector.clone()));
    let prices: Vec<Option<u128>> = billing
        .prices
        .iter()
        .map(|p| p.unit_price.map(|v| v.u128()))
        .collect();
    assert_eq!(prices, [Some(2_500), None, None, Some(1_000), Some(1_000)]);
    assert_eq!(
        billing
            .prices
            .iter()
            .map(|p| p.tool.clone())
            .collect::<Vec<_>>(),
        tools
    );

    // A denom the service does not accept: no collection, no prices.
    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: USDT.into(),
            tools: vec!["search".into()],
        })
        .unwrap();
    assert!(billing.service.is_some());
    assert_eq!(billing.collection, None);
    assert_eq!(billing.prices[0].unit_price, None);

    // Unknown and malformed services answer with `None`.
    for service_id in [
        "tab.none".to_string(),
        "Bad Id".to_string(),
        "x".repeat(70_000),
    ] {
        let billing: BillingResponse = suite
            .query(&QueryMsg::Billing {
                service_id,
                denom: UMEC.into(),
                tools: vec!["search".into()],
            })
            .unwrap();
        assert_eq!(billing.service, None);
        assert_eq!(billing.collection, None);
        assert_eq!(
            billing.prices,
            vec![ToolPrice {
                tool: "search".into(),
                unit_price: None
            }]
        );
    }

    // Twenty tools is the most.
    let twenty: Vec<String> = (0..MAX_BILLING_TOOLS).map(|i| format!("t{i}")).collect();
    let billing: BillingResponse = suite
        .query(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: twenty.clone(),
        })
        .unwrap();
    assert_eq!(billing.prices.len(), MAX_BILLING_TOOLS);
    let mut too_many = twenty;
    too_many.push("search".into());
    let err = suite
        .query::<BillingResponse>(&QueryMsg::Billing {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            tools: too_many,
        })
        .unwrap_err();
    assert!(
        err.to_string()
            .contains("at most 20 tools per billing query"),
        "{err}"
    );
}

#[test]
fn pending_changes_list_by_service_and_all() {
    let mut suite = Suite::new();
    suite.register_default();
    let other_owner = suite.chain.people.level_two_b.clone();
    suite.register(&other_owner, "tab.other").unwrap();

    let a1 = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 2)],
    });
    let cfg = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTimelock { timelock_secs: 600 },
    );
    let b1 = attr(
        event(
            &suite
                .queue(
                    &other_owner,
                    service_target("tab.other"),
                    Change::SetOperator {
                        operator: other_owner.to_string(),
                    },
                )
                .unwrap(),
            kind::CHANGE_QUEUED,
        ),
        key::CHANGE_ID,
    )
    .parse::<u64>()
    .unwrap();
    let a2 = suite.queue_service(Change::SetOperator {
        operator: suite.owner.to_string(),
    });

    let list = |suite: &Suite, service_id: Option<&str>, start_after, limit| -> Vec<u64> {
        suite
            .query::<PendingChangesResponse>(&QueryMsg::PendingChanges {
                service_id: service_id.map(String::from),
                start_after,
                limit,
            })
            .unwrap()
            .changes
            .into_iter()
            .map(|c| c.id)
            .collect()
    };
    assert_eq!(list(&suite, None, None, None), [a1, cfg, b1, a2]);
    assert_eq!(list(&suite, Some(SERVICE), None, None), [a1, a2]);
    assert_eq!(list(&suite, Some(SERVICE), Some(a1), None), [a2]);
    assert_eq!(list(&suite, Some("tab.other"), None, None), [b1]);
    assert_eq!(list(&suite, None, Some(a1), Some(2)), [cfg, b1]);
    assert_eq!(
        list(&suite, Some("tab.none"), None, None),
        Vec::<u64>::new()
    );
    assert_eq!(
        list(&suite, Some(&"x".repeat(70_000)), None, None),
        Vec::<u64>::new()
    );

    let config_change = suite.pending(cfg).unwrap();
    assert_eq!(config_change.target, ChangeTarget::Config {});
    assert_eq!(config_change.proposer, suite.curation);

    // Applied changes leave both lists.
    suite.chain.advance(TIMELOCK);
    suite.apply(a1).unwrap();
    suite.apply(cfg).unwrap();
    assert_eq!(list(&suite, None, None, None), [b1, a2]);
    assert_eq!(list(&suite, Some(SERVICE), None, None), [a2]);

    let err = suite.pending(999).unwrap_err();
    assert!(err.to_string().contains("no queued change 999"), "{err}");
}
