//! The deploy order, the genesis cycle and how it is broken, and wasm admin.

use cosmwasm_std::{instantiate2_address, Addr, Api};
use cw_multi_test::Executor;
use tab_testing::MeChain;
use tab_tests_integration::*;
use tab_types::{bond, book, registry, rounds};

/// Where `code` lands when `creator` instantiates it through instantiate2 with
/// `salt`, as the deploy computes it (code checksum, creator, salt).
fn predict(chain: &MeChain, code: u64, creator: &Addr, salt: &[u8]) -> Addr {
    let checksum = chain
        .app
        .wrap()
        .query_wasm_code_info(code)
        .unwrap()
        .checksum;
    let api = chain.app.api();
    let creator = api.addr_canonicalize(creator.as_str()).unwrap();
    let canonical = instantiate2_address(checksum.as_slice(), &creator, salt).unwrap();
    api.addr_humanize(&canonical).unwrap()
}

/// Bond and book read the registry's config when they are instantiated, so
/// they cannot exist before it. The deploy therefore predicts their
/// instantiate2 addresses, lists them in the registry's genesis
/// `tab_contracts` (the registry accepts an address with no contract yet only
/// at instantiation), and then instantiates them at exactly those addresses.
/// Every listed address guards collections from the first block.
#[test]
fn genesis_lists_bond_and_book_at_their_predicted_addresses() {
    let mut chain = MeChain::new();
    let codes = store_codes(&mut chain);
    let deployer = chain.account("deployer");
    let treasury = chain.account("treasury");
    let stewards = [
        chain.account("steward-1"),
        chain.account("steward-2"),
        chain.account("steward-3"),
    ];
    let curation = chain
        .app
        .instantiate_contract(
            codes.multisig,
            deployer.clone(),
            &multisig_instantiate(&stewards),
            &[],
            "tab-curation",
            None,
        )
        .unwrap();
    let rounds = chain
        .app
        .instantiate_contract(
            codes.rounds,
            deployer.clone(),
            &rounds::InstantiateMsg {
                max_chunk: MAX_CHUNK,
            },
            &[],
            "tab-rounds",
            None,
        )
        .unwrap();

    // Addresses where bond and book will be: well-formed, no contract yet.
    let bond_at = predict(&chain, codes.bond, &deployer, b"tab-bond");
    let book_at = predict(&chain, codes.book, &deployer, b"tab-book");
    assert!(chain.app.wrap().query_wasm_contract_info(&bond_at).is_err());
    let registry = chain
        .app
        .instantiate_contract(
            codes.registry,
            deployer.clone(),
            &registry_instantiate(
                &curation,
                vec![rounds.to_string(), bond_at.to_string(), book_at.to_string()],
            ),
            &[],
            "tab-registry",
            None,
        )
        .unwrap();
    let config: registry::ConfigResponse = chain
        .app
        .wrap()
        .query_wasm_smart(&registry, &registry::QueryMsg::Config {})
        .unwrap();
    assert_eq!(
        config.tab_contracts,
        vec![rounds.clone(), bond_at.clone(), book_at.clone()]
    );

    // Before bond and book exist, a collection at either address is refused.
    let owner = chain.people.level_two.clone();
    let service = |collection: &Addr| registry::ExecuteMsg::RegisterService {
        service_id: "tab.demo.search".into(),
        operator: owner.to_string(),
        collections: vec![registry::Collection {
            denom: tab_testing::UMEC.into(),
            address: collection.to_string(),
        }],
        prices: vec![],
        settlement_window_secs: SETTLEMENT_WINDOW,
        dispute_window_secs: DISPUTE_WINDOW,
    };
    for listed in [&bond_at, &book_at] {
        let err = chain
            .app
            .execute_contract(owner.clone(), registry.clone(), &service(listed), &[])
            .unwrap_err();
        assert_eq!(
            err_as::<tab_registry::ContractError>(err),
            tab_registry::ContractError::CollectionIsTabContract {
                address: listed.to_string()
            }
        );
    }

    // Bond and book land at exactly the listed addresses.
    let bond = chain
        .app
        .instantiate2_contract(
            codes.bond,
            deployer.clone(),
            &bond_instantiate(registry.as_str()),
            &[],
            "tab-bond",
            Some(registry.to_string()),
            b"tab-bond".to_vec(),
        )
        .unwrap();
    assert_eq!(bond, bond_at);
    let book = chain
        .app
        .instantiate2_contract(
            codes.book,
            deployer.clone(),
            &book_instantiate(registry.as_str(), bond.as_str(), &curation, &treasury),
            &[],
            "tab-book",
            Some(registry.to_string()),
            b"tab-book".to_vec(),
        )
        .unwrap();
    assert_eq!(book, book_at);
    let bond_config: bond::ConfigResponse = chain
        .app
        .wrap()
        .query_wasm_smart(&bond, &bond::QueryMsg::Config {})
        .unwrap();
    assert_eq!(bond_config.registry, registry);
    let _: book::ConfigResponse = chain
        .app
        .wrap()
        .query_wasm_smart(&book, &book::QueryMsg::Config {})
        .unwrap();

    // Still refused once they exist; an ordinary collection is fine.
    let err = chain
        .app
        .execute_contract(owner.clone(), registry.clone(), &service(&bond), &[])
        .unwrap_err();
    assert!(matches!(
        err_as::<tab_registry::ContractError>(err),
        tab_registry::ContractError::CollectionIsTabContract { .. }
    ));
    let collector = chain.account("collector");
    chain
        .app
        .execute_contract(owner.clone(), registry, &service(&collector), &[])
        .unwrap();
}

#[test]
fn the_deploy_order_lists_every_tab_contract_and_hands_wasm_admin_to_the_registry() {
    let mut world = World::genesis();
    assert_eq!(
        world.registry_config().tab_contracts,
        vec![world.rounds.clone()]
    );
    world.list_tab_contracts();

    let registry = world.registry.to_string();
    for contract in [&world.registry, &world.bond, &world.book, &world.rounds] {
        assert_eq!(world.contract_admin(contract), Some(registry.clone()));
    }
    assert_eq!(world.contract_admin(&world.curation), None);

    let config = world.registry_config();
    assert_eq!(config.curation, world.curation);
    assert_eq!(config.timelock_secs, TIMELOCK);
    assert_eq!(config.max_settlement_window_secs, MAX_SETTLEMENT_WINDOW);

    let bond_config: bond::ConfigResponse = world.query(&world.bond, &bond::QueryMsg::Config {});
    assert_eq!(bond_config.registry, world.registry);
    assert_eq!(bond_config.notice_secs, NOTICE);
    assert_eq!(bond_config.vault, None);

    let book_config: book::ConfigResponse = world.book_query(&book::QueryMsg::Config {});
    assert_eq!(book_config.registry, world.registry);
    assert_eq!(book_config.bond, world.bond);
    assert_eq!(book_config.curation, world.curation);
    assert_eq!(book_config.treasury, world.treasury);
    assert_eq!(book_config.protocol_fee_bps, FEE_BPS);
    assert_eq!(book_config.claim_max_age_secs, CLAIM_MAX_AGE);
    assert_eq!(
        (
            book_config.response_window_secs,
            book_config.escalation_window_secs,
            book_config.ruling_window_secs
        ),
        (RESPONSE_WINDOW, ESCALATION_WINDOW, RULING_WINDOW)
    );
    assert_eq!(book_config.ramp_secs, RAMP_SECS);
    assert_eq!(
        (
            book_config.min_settlement_window_secs,
            book_config.min_dispute_window_secs
        ),
        (SETTLEMENT_WINDOW, DISPUTE_WINDOW)
    );
    assert_eq!(book_config.credit[0].tier_two.baseline.u128(), BASELINE);
    assert_eq!(book_config.credit[0].tier_two.ceiling.u128(), CEILING);

    let rounds_config: rounds::ConfigResponse =
        world.query(&world.rounds, &rounds::QueryMsg::Config {});
    assert_eq!(rounds_config.max_chunk, MAX_CHUNK);

    // No Tab contract can be a collection address once listed.
    world.register_demo_services(0);
    let owner = world.service_owner.clone();
    for contract in [world.book.clone(), world.bond.clone(), world.rounds.clone()] {
        let err = world
            .registry_exec(
                &owner,
                &registry::ExecuteMsg::RegisterService {
                    service_id: "tab.demo.x".into(),
                    operator: owner.to_string(),
                    collections: vec![registry::Collection {
                        denom: "umec".into(),
                        address: contract.to_string(),
                    }],
                    prices: vec![],
                    settlement_window_secs: SETTLEMENT_WINDOW,
                    dispute_window_secs: DISPUTE_WINDOW,
                },
            )
            .unwrap_err();
        assert!(
            err.root_cause().to_string().contains(contract.as_str()),
            "{err:?}"
        );
    }
    assert!(world.steps > 0);
    let _: &Addr = &world.deployer;
}
