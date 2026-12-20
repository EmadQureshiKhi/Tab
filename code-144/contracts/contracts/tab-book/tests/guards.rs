//! Guards against sibling contracts and upgrades: curation read live from the
//! registry, answers carrying fields the book does not know, a paused
//! service, Tab contracts never paid as a service, and the migrate guard.

mod common;

use common::doubles::{BondControl, RegistryControl};
use common::*;
use cw_multi_test::{ContractWrapper, Executor};
use tab_book::contract;
use tab_book::ContractError;
use tab_testing::UMEC;
use tab_types::book::{ExecuteMsg, QueryMsg};
use tab_types::codes::RejectCode;
use tab_types::common::MigrateMsg;
use tab_types::events::{key as k, kind};
use tab_types::registry::CollectionInfo;

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

// ------------------------------------------------------------------ curation

#[test]
fn instantiate_refuses_a_curation_the_registry_does_not_name() {
    let mut t = Book::new();
    let code = t.chain.app.store_code(Box::new(ContractWrapper::new(
        contract::execute,
        contract::instantiate,
        contract::query,
    )));
    let stranger = t.chain.account("stranger");
    let msg = instantiate_msg(&t.registry, &t.bond, &stranger, &t.treasury);
    let deployer = t.chain.account("deployer");
    let err = t
        .chain
        .app
        .instantiate_contract(code, deployer.clone(), &msg, &[], "book", None)
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidConfig { .. }
    ));
    let msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    t.chain
        .app
        .instantiate_contract(code, deployer, &msg, &[], "book", None)
        .unwrap();
}

#[test]
fn rulings_follow_the_registrys_curation() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        &umec(PRICE),
    );
    let target = |m: &str| -> ExecuteMsg {
        let (did, service_id, denom, seq) = (DID_TWO.into(), SERVICE.into(), UMEC.into(), 1);
        match m {
            "contest" => ExecuteMsg::ContestDispute {
                did,
                service_id,
                denom,
                seq,
                reason_hash: cosmwasm_std::HexBinary::from([2u8; 32]),
            },
            "escalate" => ExecuteMsg::EscalateDispute {
                did,
                service_id,
                denom,
                seq,
            },
            _ => ExecuteMsg::RuleDispute {
                did,
                service_id,
                denom,
                seq,
                for_owner: true,
            },
        }
    };
    let operator = t.operator.clone();
    t.ok(&operator, target("contest"));
    t.ok(&owner, target("escalate"));
    let successor = t.chain.account("successor curation");
    t.control_registry(RegistryControl::SetCuration {
        curation: successor.to_string(),
    });
    let former = t.curation.clone();
    assert!(matches!(
        t.err(&former, target("rule")),
        ContractError::Unauthorized { .. }
    ));
    let res = t.ok(&successor, target("rule"));
    assert_eq!(attr(one(&res, kind::DISPUTE_RULED), k::TO), owner.as_str());
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.curation, successor);
}

// ------------------------------------------------------------------ unknown fields

#[test]
fn answers_with_fields_the_book_does_not_know_still_work() {
    let (mut t, a) = Book::ready();
    t.control_registry(RegistryControl::ExtraFields { on: true });
    t.control_bond(BondControl::ExtraFields { on: true });
    let owner = t.owner_two();
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 2,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        &umec(PRICE),
    );
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::AcceptDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 2,
        },
    );
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 5, 4 * PRICE);
    assert_eq!(result.settlements[0].due.u128(), 4 * PRICE);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::RefreshLimit {
            did: DID_TWO.into(),
            denom: UMEC.into(),
        },
    );
    assert_eq!(t.credit_limit(DID_TWO).computed.u128(), BASELINE);
    assert_eq!(t.headroom(DID_TWO).limit.u128(), BASELINE);
    t.chain.fund(&keeper, PRICE, UMEC);
    t.ok_with(
        &keeper,
        ExecuteMsg::Prepay {
            service_id: SERVICE.into(),
            reference: "r-1".into(),
        },
        &umec(1),
    );
    t.set_vault();
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.curation, t.curation);
    t.check_invariants();
}

// ------------------------------------------------------------------ a paused service

#[test]
fn a_paused_service_is_not_billed_authorised_or_prepaid_but_settles_and_disputes() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    // An explicit `paused: false` is the same as no field.
    t.control_registry(RegistryControl::SetPaused {
        service_id: SERVICE.into(),
        paused: Some(false),
    });
    t.deliver_ok(&a, SERVICE, 1);
    t.control_registry(RegistryControl::SetPaused {
        service_id: SERVICE.into(),
        paused: Some(true),
    });
    let nonce = t.next_nonce(&a, SERVICE);
    let item = t.item(&a, SERVICE, 1, PRICE, nonce);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.rejected[0].code, RejectCode::ServicePaused.as_u16());
    let e = one(&res, kind::DELIVERY_REJECTED);
    assert_eq!(attr(e, k::CODE), "23");
    assert_eq!(attr(e, k::REASON), "service_paused");

    // Paying and disputing still work.
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 6,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        &umec(PRICE),
    );
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::AcceptDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 6,
        },
    );
    t.settle(&owner, DID_TWO, SERVICE, 6, 5 * PRICE);
    // No new prepaid call and no new authorisation while paused.
    assert_eq!(
        t.err_with(
            &owner,
            ExecuteMsg::Prepay {
                service_id: SERVICE.into(),
                reference: "while-paused".into(),
            },
            &umec(PRICE)
        ),
        ContractError::ServicePaused {
            service_id: SERVICE.into()
        }
    );
    let expiry = t.now() + 60;
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::Authorise {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                max: cosmwasm_std::Uint128::new(1),
                expiry,
            }
        ),
        ContractError::ServicePaused {
            service_id: SERVICE.into()
        }
    );
    // Resumed, it records again.
    t.control_registry(RegistryControl::SetPaused {
        service_id: SERVICE.into(),
        paused: None,
    });
    t.deliver_ok(&a, SERVICE, 1);
    t.check_invariants();
}

// ------------------------------------------------------------------ Tab contracts are never paid

#[test]
fn a_tab_contract_is_never_paid_as_a_collection_address() {
    let (mut t, a) = Book::ready();
    t.set_vault();
    let owner = t.owner_two();
    let service_owner = t.service_owner.clone();
    let targets = [
        t.book.clone(),
        t.registry.clone(),
        t.bond.clone(),
        t.vault.clone(),
    ];
    for target in targets {
        t.control_registry(RegistryControl::SetCollections {
            service_id: SERVICE.into(),
            collections: vec![CollectionInfo {
                denom: UMEC.into(),
                address: target.clone(),
            }],
        });
        let seq = t.deliver_ok(&a, SERVICE, 2);
        let before = (t.balance(&service_owner), t.balance(&target));
        t.settle(&owner, DID_TWO, SERVICE, seq, 2 * PRICE);
        assert_eq!(
            t.balance(&service_owner) - before.0,
            2 * PRICE - fee(2 * PRICE)
        );
        assert_eq!(t.balance(&target), before.1, "{target} was paid");
        assert_eq!(
            t.err_with(
                &owner,
                ExecuteMsg::Prepay {
                    service_id: SERVICE.into(),
                    reference: "r".into(),
                },
                &umec(PRICE)
            ),
            ContractError::TabContractDestination {
                address: target.to_string()
            }
        );
        t.check_invariants();
    }
}

#[test]
fn a_release_to_a_tab_contract_goes_to_the_service_owner() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    let book = t.book.clone();
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: book,
        }],
    });
    let msg = |kind: &str| match kind {
        "open" => ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
            reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
        },
        "contest" => ExecuteMsg::ContestDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
            reason_hash: cosmwasm_std::HexBinary::from([2u8; 32]),
        },
        _ => ExecuteMsg::ResolveExpired {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
        },
    };
    t.ok_with(&owner, msg("open"), &umec(PRICE));
    let operator = t.operator.clone();
    t.ok(&operator, msg("contest"));
    t.advance(ESCALATION_WINDOW + 1);
    let service_owner = t.service_owner.clone();
    let before = t.balance(&service_owner);
    let keeper = t.chain.account("keeper");
    let res = t.ok(&keeper, msg("expire"));
    assert_eq!(
        attr(one(&res, kind::DISPUTE_EXPIRED), k::TO),
        service_owner.as_str()
    );
    assert_eq!(t.balance(&service_owner) - before, PRICE - fee(PRICE));
    t.check_invariants();
}

// ------------------------------------------------------------------ migrate

fn set_stored_version(t: &mut Book, name: &str, version: &str) {
    let book = t.book.clone();
    let mut storage = t.chain.app.contract_storage_mut(&book);
    cw2::set_contract_version(&mut *storage, name, version).unwrap();
}

fn migrate(t: &mut Book) -> anyhow::Result<cw_multi_test::AppResponse> {
    let deployer = t.chain.account("deployer");
    let book = t.book.clone();
    t.chain
        .app
        .migrate_contract(deployer, book, &MigrateMsg {}, BOOK_CODE)
}

#[test]
fn migrate_only_from_tab_book_and_never_to_an_older_version() {
    let mut t = Book::new();
    // From an older deployed version of the book: allowed, and the version moves up.
    set_stored_version(&mut t, "tab-book", "0.2.0");
    migrate(&mut t).unwrap();
    let info = cw2::query_contract_info(&t.chain.app.wrap(), &t.book).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    // The same version again: allowed.
    migrate(&mut t).unwrap();

    set_stored_version(&mut t, "tab-book", "9.0.0");
    assert_eq!(
        contract_err(migrate(&mut t).unwrap_err()),
        ContractError::MigrateVersion {
            stored: "9.0.0".into(),
            new: env!("CARGO_PKG_VERSION").into()
        }
    );
    set_stored_version(&mut t, "tab-book", "0.1");
    assert!(matches!(
        contract_err(migrate(&mut t).unwrap_err()),
        ContractError::MigrateVersion { .. }
    ));
    // Nothing before 0.2.0 was ever deployed: refused, not guessed at.
    for never in ["0.1.0", "0.0.9"] {
        set_stored_version(&mut t, "tab-book", never);
        assert_eq!(
            contract_err(migrate(&mut t).unwrap_err()),
            ContractError::MigrateUnsupported {
                stored: never.into(),
                oldest: "0.2.0".into()
            }
        );
    }
    set_stored_version(&mut t, "tab-registry", "0.0.1");
    assert_eq!(
        contract_err(migrate(&mut t).unwrap_err()),
        ContractError::MigrateFromOther {
            stored: "tab-registry".into()
        }
    );
}
