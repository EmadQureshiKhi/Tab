//! Migrations through the registry's timelocked `migrate`, the registry's own
//! included, on the contracts as deployed.

use cosmwasm_std::{Binary, CosmosMsg, WasmMsg};
use cw_multi_test::Executor;
use tab_registry::ContractError;
use tab_testing::MEC;
use tab_tests_integration::*;
use tab_types::book;
use tab_types::registry::{self, Change, ChangeTarget};

fn migrate(contract: &str, new_code_id: u64) -> Change {
    Change::Migrate {
        contract: contract.to_string(),
        new_code_id,
        msg: Binary::from(b"{}".to_vec()),
    }
}

/// The registry's own error from inside a curation proposal.
fn refused(err: anyhow::Error) -> ContractError {
    err_as(err)
}

/// The bond's own error from a migration the registry sent.
fn refused_bond(err: anyhow::Error) -> tab_bond::ContractError {
    err_as(err)
}

#[test]
fn the_registry_migrates_itself_and_every_listed_contract_after_the_timelock() {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("migration agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    world.deliver_ok(&a, SERVICE_A, 2);

    let next = Codes {
        multisig: world.codes.multisig,
        registry: world.chain.app.store_code(registry_contract()),
        bond: world.chain.app.store_code(bond_contract()),
        book: world.chain.app.store_code(book_contract()),
        rounds: world.chain.app.store_code(rounds_contract()),
        vault: world.codes.vault,
    };
    let versions_before: Vec<cw2::ContractVersion> =
        [&world.registry, &world.bond, &world.book, &world.rounds]
            .iter()
            .map(|c| cw2::query_contract_info(&world.chain.app.wrap(), c.to_string()).unwrap())
            .collect();

    for (contract, code) in [
        (world.book.clone(), next.book),
        (world.bond.clone(), next.bond),
        (world.rounds.clone(), next.rounds),
        (world.registry.clone(), next.registry),
    ] {
        world.migrate_through_registry(&contract, code);
    }
    // A migration to the same code id is allowed too, as a no-op upgrade.
    let book = world.book.clone();
    world.migrate_through_registry(&book, next.book);

    let versions_after: Vec<cw2::ContractVersion> =
        [&world.registry, &world.bond, &world.book, &world.rounds]
            .iter()
            .map(|c| cw2::query_contract_info(&world.chain.app.wrap(), c.to_string()).unwrap())
            .collect();
    assert_eq!(versions_before, versions_after);
    let names: Vec<&str> = versions_after.iter().map(|v| v.contract.as_str()).collect();
    assert_eq!(
        names,
        ["tab-registry", "tab-bond", "tab-book", "tab-rounds"]
    );

    // State survived and the contracts still work together.
    assert_eq!(world.tab(DID_A, SERVICE_A).open.u128(), 2_000_000);
    assert_eq!(world.service(SERVICE_B).owner, world.service_owner);
    world.deliver_ok(&a, SERVICE_A, 1);
    world.settle_all(&owner, DID_A, SERVICE_A);
    // The registry is still admin of everything, itself included.
    for contract in [&world.registry, &world.bond, &world.book, &world.rounds] {
        assert_eq!(
            world.contract_admin(contract),
            Some(world.registry.to_string())
        );
    }
}

#[test]
fn before_bond_and_book_are_listed_only_rounds_and_the_registry_can_be_migrated() {
    let mut world = World::genesis();
    let registry = world.registry.clone();
    let book = world.book.to_string();
    let book_code = world.codes.book;
    let err = world
        .curate(
            &registry,
            &registry::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: migrate(&book, book_code),
            },
        )
        .unwrap_err();
    assert_eq!(
        refused(err),
        ContractError::NotTabContract { address: book }
    );

    let rounds = world.rounds.clone();
    let rounds_code = world.codes.rounds;
    world.migrate_through_registry(&rounds, rounds_code);
    let registry_code = world.codes.registry;
    world.migrate_through_registry(&registry, registry_code);

    // Once listed, the book can be migrated too.
    world.list_tab_contracts();
    let book = world.book.clone();
    world.migrate_through_registry(&book, book_code);
}

#[test]
fn nothing_else_can_migrate_a_tab_contract() {
    let mut world = World::deploy();
    // Curation itself is not a Tab contract.
    let registry = world.registry.clone();
    let curation = world.curation.to_string();
    let multisig_code = world.codes.multisig;
    let err = world
        .curate(
            &registry,
            &registry::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: migrate(&curation, multisig_code),
            },
        )
        .unwrap_err();
    assert_eq!(
        refused(err),
        ContractError::NotTabContract { address: curation }
    );

    // A service owner cannot queue a migration.
    world.register_demo_services(0);
    let owner = world.service_owner.clone();
    let book = world.book.to_string();
    let book_code = world.codes.book;
    let err = world
        .registry_exec(
            &owner,
            &registry::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: migrate(&book, book_code),
            },
        )
        .unwrap_err();
    assert_eq!(refused(err), ContractError::NotCuration);

    // The deployer handed over admin: a direct migration is refused by wasm.
    let deployer = world.deployer.clone();
    for contract in [&world.registry, &world.bond, &world.book, &world.rounds] {
        let code = world.contract_code(contract);
        assert!(world
            .chain
            .app
            .execute(
                deployer.clone(),
                CosmosMsg::Wasm(WasmMsg::Migrate {
                    contract_addr: contract.to_string(),
                    new_code_id: code,
                    msg: Binary::from(b"{}".to_vec()),
                }),
            )
            .is_err());
    }

    // A queued migration that curation cancels never applies: after the
    // migrate delay the change is unknown.
    let id = world.curate_queue(ChangeTarget::Config {}, migrate(&book, book_code));
    world
        .curate(
            &registry,
            &registry::ExecuteMsg::CancelChange { change_id: id },
        )
        .unwrap();
    world.advance(MIGRATE_DELAY);
    let err = world.apply(id).unwrap_err();
    assert_eq!(refused(err), ContractError::ChangeUnknown { change_id: id });
}

/// F5: the testnet migrate delay outlasts every exit the deployed contracts
/// allow, and a bond or book whose exits would not fit under it is refused.
#[test]
fn every_exit_fits_under_the_migrate_delay() {
    let mut world = World::deploy();
    assert_eq!(world.registry_config().migrate_delay_secs, MIGRATE_DELAY);
    const _: () = assert!(2 * NOTICE + 1 < MIGRATE_DELAY);
    const _: () = assert!(RESPONSE_WINDOW + ESCALATION_WINDOW + RULING_WINDOW < MIGRATE_DELAY);
    // Every round is out within 28 days, under the 35-day mainnet delay.
    const _: () = assert!(tab_types::rounds::MAX_ROUND_SECS < 35 * 86_400);

    let deployer = world.deployer.clone();
    let registry = world.registry.to_string();
    let mut bond_msg = bond_instantiate(&registry);
    // The slowest Bond exit, a withdrawal while the vault does not answer,
    // takes twice the notice plus a second: refused unless that is shorter
    // than the migrate delay.
    bond_msg.notice_secs = MIGRATE_DELAY / 2;
    let err = world
        .chain
        .app
        .instantiate_contract(
            world.codes.bond,
            deployer.clone(),
            &bond_msg,
            &[],
            "bond",
            None,
        )
        .unwrap_err();
    assert!(matches!(
        err_as::<tab_bond::ContractError>(err),
        tab_bond::ContractError::InvalidNotice { .. }
    ));
    bond_msg.notice_secs = (MIGRATE_DELAY - 2) / 2;
    assert!(2 * bond_msg.notice_secs + 1 < MIGRATE_DELAY);
    world
        .chain
        .app
        .instantiate_contract(
            world.codes.bond,
            deployer.clone(),
            &bond_msg,
            &[],
            "bond",
            None,
        )
        .unwrap();

    let (bond, curation, treasury) = (
        world.bond.to_string(),
        world.curation.clone(),
        world.treasury.clone(),
    );
    let mut book_msg = book_instantiate(&registry, &bond, &curation, &treasury);
    book_msg.ruling_window_secs = MIGRATE_DELAY - RESPONSE_WINDOW - ESCALATION_WINDOW;
    let err = world
        .chain
        .app
        .instantiate_contract(
            world.codes.book,
            deployer.clone(),
            &book_msg,
            &[],
            "book",
            None,
        )
        .unwrap_err();
    assert!(matches!(
        err_as::<tab_book::ContractError>(err),
        tab_book::ContractError::InvalidConfig { .. }
    ));
    book_msg.ruling_window_secs -= 1;
    world
        .chain
        .app
        .instantiate_contract(world.codes.book, deployer, &book_msg, &[], "book", None)
        .unwrap();
}

/// tab-book 0.5.0 holding records written before 0.5.0 (as the testnet book
/// does) and tab-bond 0.2.0 state migrate: a tab financed before 0.5.0 (no
/// recorded financing vault) still repays the vault in force, a config
/// without `min_bond` and a cached limit without `bonds_used` read, and a
/// bond config without `retiring` reads as none retiring.
#[test]
fn book_from_0_5_0_with_older_records_and_bond_from_0_2_0_migrate() {
    use cosmwasm_std::to_json_vec;
    use tab_testing::UMEC;

    let mut world = World::deploy();
    world.register_demo_services(MEC);
    world.make_curated(SERVICE_A);
    let vault = world.deploy_vault(World::vault_params());
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("old layout agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    let lender = world.account("old layout lender");
    world.chain.fund(&lender, 10 * MEC, UMEC);
    world.lend(&lender, 10 * MEC);
    let seq = world.deliver_ok(&a, SERVICE_A, 5);
    world.take_advance(SERVICE_A, DID_A, seq).unwrap();

    // Rewrite the state as the testnet book (0.5.0, records from 0.4.0) and
    // a 0.2.0 bond stored it.
    let (book, bond) = (world.book.clone(), world.bond.clone());
    {
        let mut storage = world.chain.app.contract_storage_mut(&book);
        let key = tab_book::state::TABS.key((DID_A, SERVICE_A, UMEC));
        let tab = tab_book::state::TABS
            .load(storage.as_ref(), (DID_A, SERVICE_A, UMEC))
            .unwrap();
        let json = String::from_utf8(to_json_vec(&tab).unwrap()).unwrap();
        let old = json.replace(&format!(",\"financed_by\":\"{vault}\""), "");
        assert_ne!(old, json, "the 0.5.0 field was there to remove");
        storage.as_mut().set(&key, old.as_bytes());
        // 0.4.0 had no minimum Bond and cached no Bonds with a limit.
        let config = tab_book::state::CONFIG.load(storage.as_ref()).unwrap();
        let json = String::from_utf8(to_json_vec(&config).unwrap()).unwrap();
        let old = json.replace(&format!(",\"min_bond\":\"{MIN_BOND}\""), "");
        assert_ne!(old, json);
        storage
            .as_mut()
            .set(tab_book::state::CONFIG.as_slice(), old.as_bytes());
        let key = tab_book::state::LIMIT_CACHE.key((DID_A, UMEC));
        let cache = tab_book::state::LIMIT_CACHE
            .load(storage.as_ref(), (DID_A, UMEC))
            .unwrap();
        let json = String::from_utf8(to_json_vec(&cache).unwrap()).unwrap();
        let cut = json.find(",\"bonds_used\"").expect("the 0.5.0 field");
        storage
            .as_mut()
            .set(&key, format!("{}}}", &json[..cut]).as_bytes());
        cw2::set_contract_version(storage.as_mut(), "tab-book", "0.5.0").unwrap();
    }
    {
        let mut storage = world.chain.app.contract_storage_mut(&bond);
        let config = tab_bond::state::CONFIG.load(storage.as_ref()).unwrap();
        let json = String::from_utf8(to_json_vec(&config).unwrap()).unwrap();
        let old = json
            .replace(",\"retiring\":[]", "")
            .replace(&format!(",\"credit_grace_secs\":{CREDIT_GRACE}"), "");
        assert_ne!(old, json);
        storage
            .as_mut()
            .set(tab_bond::state::CONFIG.as_slice(), old.as_bytes());
        cw2::set_contract_version(storage.as_mut(), "tab-bond", "0.2.0").unwrap();
    }

    let next_book = world.chain.app.store_code(book_contract());
    let next_bond = world.chain.app.store_code(bond_contract());
    world.migrate_through_registry(&book, next_book);
    // A bond from before 0.4.0 needs its credit grace.
    let id = world.curate_queue(ChangeTarget::Config {}, migrate(bond.as_str(), next_bond));
    world.advance(MIGRATE_DELAY);
    assert!(matches!(
        refused_bond(world.apply(id).unwrap_err()),
        tab_bond::ContractError::MigrateMsgMismatch { .. }
    ));
    let grace = format!("{{\"credit_grace_secs\":{CREDIT_GRACE}}}");
    world.migrate_through_registry_with(&bond, next_bond, grace.as_bytes());
    for (contract, version) in [
        (&book, tab_book::contract::CONTRACT_VERSION),
        (&bond, tab_bond::contract::CONTRACT_VERSION),
    ] {
        let info = cw2::query_contract_info(&world.chain.app.wrap(), contract.to_string()).unwrap();
        assert_eq!(info.version, version);
    }

    // The old config reads with a zero minimum Bond, which means one base
    // unit; the old cache reads with no Bonds, so it is recomputed.
    let book_config: tab_types::book::ConfigResponse =
        world.query(&book, &tab_types::book::QueryMsg::Config {});
    assert!(book_config.credit[0].min_bond.is_zero());
    assert_eq!(world.credit_limit(DID_A).cached.unwrap().bonds_used, None);
    assert_eq!(world.headroom(DID_A).limit.u128(), BASELINE);

    // The old financed tab repays the vault in force; the bond reads no retiring vault.
    let settled = world.settle_all(&owner, DID_A, SERVICE_A);
    assert!(world.history(DID_A).last().unwrap().bonded);
    assert_eq!(
        world.credit_limit(DID_A).cached.unwrap().bonds_used,
        Some(vec![])
    );
    assert_eq!(settled.settlements[0].to_vault.u128(), 5_000_000);
    assert_eq!(world.vault_pool().advanced.u128(), 0);
    let config: tab_types::bond::ConfigResponse =
        world.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty());
    assert_eq!(config.vault, Some(vault));
}

/// `json` without the field `"name":<value>`, for a value that is a string,
/// a number, a boolean, `null` or a flat list, as 0.5.0 stored it before the
/// field existed.
fn without(json: &str, name: &str) -> String {
    let key = format!(",\"{name}\":");
    let start = json
        .find(&key)
        .unwrap_or_else(|| panic!("{name} in {json}"));
    let value = &json[start + key.len()..];
    let len = match value.as_bytes()[0] {
        b'"' => value[1..].find('"').unwrap() + 2,
        b'[' => value.find(']').unwrap() + 1,
        _ => value.find([',', '}']).unwrap(),
    };
    format!("{}{}", &json[..start], &value[len..])
}

/// Rewrites every stored value under `namespace` without `fields`.
fn strip(storage: &mut dyn cosmwasm_std::Storage, namespace: &[u8], fields: &[&str]) -> usize {
    let mut prefix = (namespace.len() as u16).to_be_bytes().to_vec();
    prefix.extend_from_slice(namespace);
    let entries: Vec<(Vec<u8>, Vec<u8>)> = storage
        .range(Some(&prefix), None, cosmwasm_std::Order::Ascending)
        .take_while(|(k, _)| k.starts_with(&prefix))
        .collect();
    for (key, value) in &entries {
        let mut json = String::from_utf8(value.clone()).unwrap();
        for field in fields {
            json = without(&json, field);
        }
        storage.set(key, json.as_bytes());
    }
    entries.len()
}

/// tab-book 0.5.0 state migrates: settlement records with no service owner
/// count under the owners the registry names, a cache computed by the earlier
/// rule is recomputed, agents and owners with no stop moments or service
/// list read as before (a revoked agent refuses every claim, any service is
/// allowed), and deliveries with no request hash read as unbound.
#[test]
fn book_from_0_5_0_migrates_with_its_layout() {
    use tab_testing::UMEC;

    let mut world = World::deploy();
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("0.5.0 layout agent");
    world.add_agent(&owner, DID_A, &a, 100 * MEC);
    let services = ["svc.old.one", "svc.old.two", "svc.old.three"];
    for (i, service_id) in services.iter().enumerate() {
        let owner_did = format!("26121300003{i:02}");
        world.register_service_owned_by(&owner_did, service_id, "old.tool", 1_000_000, MIN_BOND);
        world.make_curated(service_id);
        world.authorise(&a, service_id, 100 * MEC);
    }
    for service_id in services {
        world.deliver_ok(&a, service_id, 8);
        world.advance(5);
        world.settle_all(&owner, DID_A, service_id);
    }
    world.advance(RAMP_SECS);
    world.refresh_limit(DID_A);
    let grown = world.checked_limit(DID_A);
    assert!(grown > BASELINE);
    let revoked = agent("revoked under 0.5.0");
    world.add_agent(&owner, DID_A, &revoked, MEC);
    world.authorise(&revoked, services[0], MEC);
    let early = world.item(&revoked, services[0], 1);
    world.advance(5);
    world.book_ok(
        &owner,
        book::ExecuteMsg::RevokeAgent {
            agent: revoked.addr.to_string(),
        },
        &[],
    );

    // Rewrite the state as tab-book 0.5.0 stored it.
    let book = world.book.clone();
    {
        let mut storage = world.chain.app.contract_storage_mut(&book);
        let storage = storage.as_mut();
        assert_eq!(strip(storage, b"his", &["owner_did"]), 3);
        assert_eq!(strip(storage, b"lim", &["by_owner"]), 1);
        assert_eq!(strip(storage, b"agt", &["revoked_at", "services"]), 2);
        assert_eq!(strip(storage, b"own", &["frozen_at", "last_revoked_at"]), 1);
        assert!(strip(storage, b"dlv", &["request_hash"]) >= 3);
        cw2::set_contract_version(storage, "tab-book", "0.5.0").unwrap();
    }
    assert!(world.history(DID_A).iter().all(|r| r.owner_did.is_none()));

    let next_book = world.chain.app.store_code(book_contract());
    world.migrate_through_registry(&book, next_book);
    let info = cw2::query_contract_info(&world.chain.app.wrap(), book.to_string()).unwrap();
    assert_eq!(info.version, "0.6.0");

    // The old records count under the owners the registry names.
    assert_eq!(world.credit_limit(DID_A).computed.u128(), grown);
    let cached = world.credit_limit(DID_A).cached.unwrap();
    assert!(!cached.by_owner, "read as the earlier rule's cache");
    assert_eq!(world.headroom(DID_A).limit.u128(), grown);
    // The agent revoked under 0.5.0 has no moment, so even its earlier claim is refused.
    let (_, result) = world.record(services[0], vec![early]);
    assert_eq!(
        result.rejected[0].code,
        tab_types::codes::RejectCode::AgentRevoked.as_u16()
    );
    // The live agent may authorise any service, and the old deliveries read unbound.
    let info: book::AgentResponse = world.query(
        &book,
        &book::QueryMsg::Agent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!((info.agent.services, info.agent.revoked_at), (None, None));
    assert!(world
        .deliveries(DID_A, services[0])
        .iter()
        .all(|d| d.request_hash.is_none()));
    world.deliver_ok(&a, services[1], 1);
    world.refresh_limit(DID_A);
    assert!(world.credit_limit(DID_A).cached.unwrap().by_owner);
    assert_eq!(world.tab(DID_A, services[1]).denom, UMEC);
}
