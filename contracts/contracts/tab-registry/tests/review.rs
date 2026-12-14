//! Rules at the registry's edges: a newer collection change drops the armed
//! older one, an armed change expires seven days after its eta, a lapsed ME ID
//! queues nothing, neither the registry nor a Tab contract can be a collection
//! address, and queries with an oversized denom never build a storage key.
//! Curation's edges (the old curation's changes, the squatter, curation as an
//! account) are pinned in `curation.rs`.

mod common;

use std::marker::PhantomData;

use common::*;
use cosmwasm_std::testing::{MockApi, MockQuerier, MockStorage};
use cosmwasm_std::{from_json, Addr, Order, OwnedDeps, Record, Storage};
use tab_registry::state::{Service, SERVICES};
use tab_registry::ContractError;
use tab_testing::UMEC;
use tab_types::events::{key, kind};
use tab_types::registry::{
    BillingResponse, Change, ChangeTarget, CollectionInfo, PriceResponse, QueryMsg, ServiceTier,
    APPLY_GRACE_SECS,
};

const USDT: &str = "uusdt";

/// An abandoned collection redirect cannot land after a newer one:
/// applying the newer change drops every earlier change of the same kind.
#[test]
fn a_newer_collection_change_drops_the_armed_older_one() {
    let mut suite = Suite::new();
    suite.register_default();
    let old_wallet = suite.chain.account("old-hot-wallet");
    let new_wallet = suite.chain.account("new-cold-wallet");
    let stale = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &old_wallet)],
    });
    let fresh = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &new_wallet)],
    });
    suite.chain.advance(TIMELOCK);
    let res = suite.apply(fresh).unwrap();
    let dropped = event(&res, kind::CHANGE_DROPPED);
    assert_eq!(attr(dropped, key::CHANGE_ID), stale.to_string());
    assert_eq!(attr(dropped, key::REASON), "superseded");
    assert_eq!(attr(dropped, key::SUPERSEDED_BY), fresh.to_string());
    assert_eq!(suite.service(SERVICE).collections[0].address, new_wallet);

    suite.chain.advance(100 * TIMELOCK);
    let err = suite.apply(stale).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ChangeUnknown { change_id: stale }
    );
    assert_eq!(suite.service(SERVICE).collections[0].address, new_wallet);
}

/// A price hike queued long ago cannot be fired at will: a change applies
/// only up to seven days after its eta.
#[test]
fn an_armed_price_hike_expires_seven_days_after_its_eta() {
    let mut suite = Suite::new();
    suite.register_default();
    let queued_at = suite.now();
    let hike = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", UMEC, 1_000_000)],
    });
    let expires_at = queued_at + TIMELOCK + APPLY_GRACE_SECS;
    assert_eq!(suite.pending(hike).unwrap().expires_at, expires_at);
    suite.chain.advance(TIMELOCK + APPLY_GRACE_SECS + 1);
    let err = suite.apply(hike).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::ChangeExpired {
            change_id: hike,
            expires_at,
            now: expires_at + 1
        }
    );
    assert_eq!(suite.price_of(SERVICE, "search", UMEC), Some(1_000));
}

/// A price change that failed at apply cannot come back months later when
/// its denom returns: by then it has expired.
#[test]
fn a_failed_price_change_does_not_return_with_its_denom() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let collector = suite.collector.clone();
    let mut reg = suite.reg(SERVICE);
    reg.collections = vec![collection(UMEC, &collector), collection(USDT, &collector)];
    suite.exec(&owner, &reg.msg()).unwrap();
    let price_usdt = suite.queue_service(Change::SetPrices {
        prices: vec![set_price("search", USDT, 777)],
    });
    let drop_usdt = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &collector)],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(drop_usdt).unwrap();
    assert_eq!(
        contract_err(suite.apply(price_usdt).unwrap_err()),
        ContractError::DenomNotAccepted { denom: USDT.into() }
    );
    suite.chain.advance(90 * 86_400);
    let readd = suite.queue_service(Change::SetCollections {
        collections: vec![collection(UMEC, &collector), collection(USDT, &collector)],
    });
    suite.chain.advance(TIMELOCK);
    suite.apply(readd).unwrap();
    assert!(matches!(
        contract_err(suite.apply(price_usdt).unwrap_err()),
        ContractError::ChangeExpired { .. }
    ));
    assert_eq!(suite.price_of(SERVICE, "search", USDT), None);
}

/// A lapsed or missing ME ID cannot queue changes to the service it
/// registered.
#[test]
fn a_lapsed_owner_cannot_queue_changes() {
    let mut suite = Suite::new();
    suite.register_default();
    let owner = suite.owner.clone();
    let elsewhere = suite.chain.account("elsewhere");
    let redirect = Change::SetCollections {
        collections: vec![collection(UMEC, &elsewhere)],
    };
    suite.chain.dids.deactivate(&owner);
    let err = suite
        .queue(&owner, service_target(SERVICE), redirect.clone())
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::MeIdInactive {
            address: owner.to_string()
        }
    );
    suite.chain.dids.not_found(&owner);
    let err = suite
        .queue(&owner, service_target(SERVICE), redirect)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::NoMeId {
            address: owner.to_string()
        }
    );
    assert_eq!(
        suite.service(SERVICE).collections[0].address,
        suite.collector
    );
}

/// Neither the registry nor a listed Tab contract can be a collection address.
#[test]
fn the_registry_and_tab_contracts_cannot_be_collections() {
    let mut suite = Suite::new();
    let owner = suite.owner.clone();
    let registry: Addr = suite.registry.clone();
    let mut reg = suite.reg(SERVICE);
    reg.collections = vec![collection(UMEC, &registry)];
    let err = suite.exec(&owner, &reg.msg()).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::CollectionIsTabContract {
            address: registry.to_string()
        }
    );

    // A listed Tab contract (here a second multisig standing in for the bond).
    let stewards = suite.stewards.clone();
    let code = suite.multisig_code;
    let bond_like = instantiate_multisig(&mut suite.chain, code, &stewards);
    let id = suite.curate_queue(
        ChangeTarget::Config {},
        Change::SetTabContracts {
            contracts: vec![bond_like.to_string()],
        },
    );
    suite.chain.advance(TIMELOCK);
    suite.apply(id).unwrap();
    reg.collections = vec![collection(UMEC, &bond_like)];
    let err = suite.exec(&owner, &reg.msg()).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::CollectionIsTabContract {
            address: bond_like.to_string()
        }
    );
    // And not through a change either.
    suite.register_default();
    let err = suite
        .queue(
            &owner,
            service_target(SERVICE),
            Change::SetCollections {
                collections: vec![collection(UMEC, &registry)],
            },
        )
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::CollectionIsTabContract { .. }
    ));
}

// ------------------------------------------------------------------ oversized keys

/// wasmvm refuses a storage key longer than 64 KiB and aborts the call; this
/// storage does the same, so a query that would reach storage with such a key
/// panics here as it fails on chain.
struct CappedStorage(MockStorage);

const MAX_DB_KEY: usize = 64 * 1024;

fn cap(key: &[u8]) {
    assert!(
        key.len() <= MAX_DB_KEY,
        "storage key of {} bytes",
        key.len()
    );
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

fn capped_deps_with_service() -> OwnedDeps<CappedStorage, MockApi, MockQuerier> {
    let mut deps = OwnedDeps {
        storage: CappedStorage(MockStorage::default()),
        api: MockApi::default(),
        querier: MockQuerier::default(),
        custom_query_type: PhantomData,
    };
    let service = Service {
        owner: Addr::unchecked("owner"),
        owner_did: OWNER_DID.into(),
        operator: Addr::unchecked("operator"),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: Addr::unchecked("collector"),
        }],
        settlement_window_secs: 300,
        dispute_window_secs: 240,
        tier: ServiceTier::Permissionless,
        paused: false,
        registered_at: 1,
    };
    SERVICES.save(&mut deps.storage, SERVICE, &service).unwrap();
    deps
}

/// Billing and price with an oversized denom answer "no price" without
/// building a storage key from it, instead of aborting on chain.
#[test]
fn queries_with_an_oversized_denom_never_reach_storage() {
    let deps = capped_deps_with_service();
    let denom = "u".repeat(70 * 1024);
    let billing: BillingResponse = from_json(
        tab_registry::query::query(
            deps.as_ref(),
            QueryMsg::Billing {
                service_id: SERVICE.into(),
                denom: denom.clone(),
                tools: vec!["search".into()],
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert!(billing.service.is_some());
    assert_eq!(billing.collection, None);
    assert_eq!(billing.prices[0].unit_price, None);

    let price: PriceResponse = from_json(
        tab_registry::query::query(
            deps.as_ref(),
            QueryMsg::Price {
                service_id: SERVICE.into(),
                tool: "search".into(),
                denom,
            },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(price.unit_price, None);
}
