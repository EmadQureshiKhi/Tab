//! The upgrade from 0.5.0, the version every tab-book on chain runs, with
//! records shaped exactly as the deployed books store them.

mod common;

use common::*;
use cosmwasm_std::{to_json_vec, Uint128};
use cw_multi_test::Executor;
use tab_book::state::{
    DeliveryRecord, DisputeRecord, TabRecord, CONFIG, DELIVERIES, DISPUTES, OWNERS,
    PERSON_DISPUTES, PERSON_OPEN, SERVICE_STATS, TABS,
};
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::{
    ConfigResponse, DeliveryState, DisputeResolver, DisputeStatus, ExecuteMsg, MigrateMsg,
    QueryMsg, DEFAULT_COVER_SHARE_BPS, DEFAULT_LOST_DISPUTE_COOLDOWN_SECS,
    MAX_LOST_DISPUTE_COOLDOWN_SECS,
};
use tab_types::registry::ServiceTier;

fn migrate_with(t: &mut Book, msg: &MigrateMsg) -> anyhow::Result<cw_multi_test::AppResponse> {
    let deployer = t.chain.account("deployer");
    let book = t.book.clone();
    t.chain.app.migrate_contract(deployer, book, msg, BOOK_CODE)
}

fn set_version(t: &mut Book, version: &str) {
    let book = t.book.clone();
    let mut storage = t.chain.app.contract_storage_mut(&book);
    cw2::set_contract_version(storage.as_mut(), "tab-book", version).unwrap();
}

fn migrate_from_0_5_0(t: &mut Book) -> anyhow::Result<cw_multi_test::AppResponse> {
    set_version(t, "0.5.0");
    migrate_with(t, &MigrateMsg::default())
}

/// The config as 0.5.0 stores it: without the settings 0.6.0 adds.
fn store_0_5_0_config(t: &mut Book) {
    let config = {
        let storage = t.chain.app.contract_storage(&t.book);
        CONFIG.load(storage.as_ref()).unwrap()
    };
    let json = String::from_utf8(to_json_vec(&config).unwrap()).unwrap();
    let old = json
        .replace(&format!(",\"cover_share_bps\":{COVER_SHARE_BPS}"), "")
        .replace(
            &format!(",\"lost_dispute_cooldown_secs\":{LOST_DISPUTE_COOLDOWN}"),
            "",
        );
    assert!(!old.contains("cover_share_bps") && !old.contains("lost_dispute_cooldown_secs"));
    store_json(t, CONFIG.as_slice(), &old);
}

fn store<T: serde::Serialize>(t: &mut Book, key: &[u8], value: &T) {
    let book = t.book.clone();
    let mut storage = t.chain.app.contract_storage_mut(&book);
    storage.set(key, &to_json_vec(value).unwrap());
}

fn store_json(t: &mut Book, key: &[u8], json: &str) {
    let book = t.book.clone();
    let mut storage = t.chain.app.contract_storage_mut(&book);
    storage.set(key, json.as_bytes());
}

fn tab_record(t: &Book, service_id: &str) -> TabRecord {
    let storage = t.chain.app.contract_storage(&t.book);
    TABS.load(storage.as_ref(), (DID_TWO, service_id, UMEC))
        .unwrap()
}

/// The migration is refused while any tab holds prepaid credit, has an
/// unsettled delivery paid from it, or has an open dispute with a credit
/// part: 0.6.0 keeps none, so it would be lost. Nothing on chain holds any.
#[test]
fn the_upgrade_refuses_a_book_still_holding_prepaid_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    let tab_key = TABS.key((DID_TWO, SERVICE, UMEC));
    let refused = ContractError::LegacyCredit {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
    };

    // Credit on the tab.
    let clean = tab_record(&t, SERVICE);
    let mut tab = clean.clone();
    tab.prepaid = Uint128::one();
    store(&mut t, &tab_key, &tab);
    assert_eq!(
        contract_err(migrate_from_0_5_0(&mut t).unwrap_err()),
        refused
    );

    // An unsettled delivery paid from credit: its running total is above the settled one.
    let mut tab = clean.clone();
    tab.cum_prepaid = Uint128::one();
    store(&mut t, &tab_key, &tab);
    assert_eq!(
        contract_err(migrate_from_0_5_0(&mut t).unwrap_err()),
        refused
    );

    // An open dispute with a credit part.
    store(&mut t, &tab_key, &clean);
    let open = ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq: 1,
        reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
    };
    t.ok_with(&owner, open, &umec(PRICE));
    let dispute_key = DISPUTES.key((DID_TWO, SERVICE, (UMEC, 1)));
    let mut dispute = {
        let storage = t.chain.app.contract_storage(&t.book);
        DISPUTES
            .load(storage.as_ref(), (DID_TWO, SERVICE, (UMEC, 1)))
            .unwrap()
    };
    dispute.credit = Uint128::one();
    store(&mut t, &dispute_key, &dispute);
    assert_eq!(
        contract_err(migrate_from_0_5_0(&mut t).unwrap_err()),
        refused
    );

    // Without any, it goes ahead.
    dispute.credit = Uint128::zero();
    store(&mut t, &dispute_key, &dispute);
    migrate_from_0_5_0(&mut t).unwrap();
    let info = cw2::query_contract_info(&t.chain.app.wrap(), &t.book).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}

/// The testnet book's one tab touched by prepaid credit, as stored at testnet
/// height 5,953,294: 45 settled deliveries paid from credit (running prepaid
/// total 22,500,000 at the tab and at its settled end), 79 settled, and one
/// unsettled delivery whose dispute was upheld. Its config predates
/// `min_bond`, and an older dispute predates the credit part. After the
/// upgrade it settles, takes new deliveries and settles them.
#[test]
fn the_testnet_tab_paid_from_legacy_credit_upgrades_and_settles() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let owner = t.owner_two();
    let agent = a.addr.clone();
    let id = 99u64;

    // The config as the testnet book stores it: no `min_bond`, and none of
    // the settings 0.6.0 adds.
    let config = {
        let storage = t.chain.app.contract_storage(&t.book);
        CONFIG.load(storage.as_ref()).unwrap()
    };
    let json = String::from_utf8(to_json_vec(&config).unwrap()).unwrap();
    let old = json
        .replace(&format!(",\"min_bond\":\"{MIN_BOND}\""), "")
        .replace(&format!(",\"cover_share_bps\":{COVER_SHARE_BPS}"), "")
        .replace(
            &format!(",\"lost_dispute_cooldown_secs\":{LOST_DISPUTE_COOLDOWN}"),
            "",
        );
    assert!(!old.contains("min_bond") && !old.contains("cover_share_bps"));
    assert!(!old.contains("lost_dispute_cooldown_secs"));
    store_json(&mut t, CONFIG.as_slice(), &old);

    // Eighty deliveries of one call at 500,000: 28 to 72 paid from credit.
    let price = 500_000u128;
    let (mut cum_total, mut cum_prepaid) = (0u128, 0u128);
    for seq in 1..=80u64 {
        let from_prepaid = if (28..=72).contains(&seq) { price } else { 0 };
        cum_total += price;
        cum_prepaid += from_prepaid;
        let record = DeliveryRecord {
            agent: agent.clone(),
            tool: "text.stats".into(),
            units: 1,
            unit_price: Uint128::new(price),
            amount: Uint128::new(price),
            at: 1_797_146_794,
            settle_by: 1_797_147_094,
            dispute_by: 1_797_147_034,
            claim_hash: cosmwasm_std::HexBinary::from([seq as u8; 32]),
            request_hash: None,
            from_prepaid: Uint128::new(from_prepaid),
            cum_total: Uint128::new(cum_total),
            cum_prepaid: Uint128::new(cum_prepaid),
            state: if seq == 80 {
                DeliveryState::Upheld
            } else {
                DeliveryState::Open
            },
        };
        // Written by 0.5.0, so without the request hash 0.6.0 added.
        let json = String::from_utf8(to_json_vec(&record).unwrap()).unwrap();
        let old = json.replace(",\"request_hash\":null", "");
        assert_ne!(old, json);
        store_json(&mut t, &DELIVERIES.key((id, seq)), &old);
    }
    assert_eq!(cum_prepaid, 22_500_000);
    // The tab as stored on testnet: written before `financed_by` existed.
    store_json(
        &mut t,
        &TABS.key((DID_TWO, SERVICE_B, UMEC)),
        &format!(
            "{{\"id\":{id},\"last_seq\":80,\"settled_seq\":79,\"open\":\"0\",\"prepaid\":\"0\",\
             \"first_delivery_at\":1797146150,\"delinquent_seq\":null,\"financed_seq\":0,\
             \"cum_total\":\"{cum_total}\",\"cum_prepaid\":\"22500000\",\
             \"settled_cum_total\":\"{}\",\"settled_cum_prepaid\":\"22500000\",\
             \"disputed\":\"{price}\",\"open_disputes\":[]}}",
            cum_total - price
        ),
    );
    // The upheld dispute on delivery 80, and one from before the credit part existed.
    store_json(
        &mut t,
        &DISPUTES.key((DID_TWO, SERVICE_B, (UMEC, 80))),
        "{\"amount\":\"500000\",\"credit\":\"0\",\"opened_at\":1797245720,\
         \"reason_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\
         \"contest_hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\
         \"status\":\"upheld\",\"deadline\":1797246055,\"resolved_by\":\"curation\",\
         \"resolved_at\":1797245809,\"financed\":false}",
    );
    store_json(
        &mut t,
        &DISPUTES.key((DID_TWO, SERVICE_B, (UMEC, 20))),
        "{\"amount\":\"500000\",\"opened_at\":1797146592,\
         \"reason_hash\":\"0000000000000000000000000000000000000000000000000000000000000000\",\
         \"contest_hash\":null,\"status\":\"refunded\",\"deadline\":1797146712,\
         \"resolved_by\":\"service\",\"resolved_at\":1797146602,\"financed\":false}",
    );
    // The person's totals: one unsettled delivery, in dispute.
    store_json(
        &mut t,
        &PERSON_DISPUTES.key((DID_TWO, UMEC)),
        "{\"unsettled\":\"500000\",\"disputed\":\"500000\"}",
    );
    store_json(&mut t, &PERSON_OPEN.key((DID_TWO, UMEC)), "\"0\"");
    // The owner record and service stats as 0.5.0 stores them.
    store_json(
        &mut t,
        &OWNERS.key(DID_TWO),
        &format!(
            "{{\"main\":\"{owner}\",\"guardian\":null,\"frozen\":false,\
             \"registered_at\":1797145594,\"delinquent_tabs\":0}}"
        ),
    );
    store_json(
        &mut t,
        &SERVICE_STATS.key(SERVICE_B),
        "{\"lost\":0,\"upheld\":1,\"open\":0}",
    );

    migrate_from_0_5_0(&mut t).unwrap();
    t.check_invariants();

    // The old records read: the old dispute has no credit part.
    let old = t.dispute(DID_TWO, SERVICE_B, 20);
    assert_eq!(
        (old.credit.u128(), old.status),
        (0, DisputeStatus::Refunded)
    );
    assert_eq!(
        t.dispute(DID_TWO, SERVICE_B, 80).resolved_by,
        Some(DisputeResolver::Curation)
    );
    let legacy = &t.deliveries(DID_TWO, SERVICE_B)[71];
    assert_eq!(
        (
            legacy.seq,
            legacy.from_prepaid.u128(),
            legacy.cum_prepaid.u128()
        ),
        (72, price, 22_500_000)
    );

    // Delivery 80 settles for nothing (its value went to the service on the ruling).
    let due = t.due(DID_TWO, SERVICE_B, 80);
    assert_eq!(
        (due.total.u128(), due.disputed.u128(), due.due.u128()),
        (price, price, 0)
    );
    t.settle(&owner, DID_TWO, SERVICE_B, 80, 0);

    // A new delivery carries the frozen prepaid total and settles for its price.
    let seq = t.deliver_ok(&a, SERVICE_B, 2);
    assert_eq!(seq, 81);
    let new = &t.deliveries(DID_TWO, SERVICE_B)[80];
    assert_eq!(
        (new.from_prepaid.u128(), new.cum_prepaid.u128()),
        (0, 22_500_000)
    );
    let due = t.due(DID_TWO, SERVICE_B, 81);
    assert_eq!((due.prepaid.u128(), due.due.u128()), (0, 2 * PRICE));
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE_B, 81, 2 * PRICE);
    assert_eq!(result.settlements[0].due.u128(), 2 * PRICE);
    let tab = tab_record(&t, SERVICE_B);
    assert_eq!(
        (tab.settled_seq, tab.cum_prepaid, tab.settled_cum_prepaid),
        (81, Uint128::new(22_500_000), Uint128::new(22_500_000))
    );
    t.check_invariants();

    // The config without `min_bond` still reads (zero means one base unit),
    // and the new settings took their defaults.
    let config: ConfigResponse = t.query(&QueryMsg::Config {});
    assert!(config.credit[0].min_bond.is_zero());
    assert_eq!(config.cover_share_bps, DEFAULT_COVER_SHARE_BPS);
    assert_eq!(
        config.lost_dispute_cooldown_secs,
        DEFAULT_LOST_DISPUTE_COOLDOWN_SECS
    );
    assert_eq!(t.owner(DID_TWO).lost_dispute_at, None);
    let stats: tab_types::book::ServiceStatsResponse = t.query(&QueryMsg::ServiceStats {
        service_id: SERVICE_B.into(),
    });
    assert_eq!((stats.upheld_disputes, stats.split_disputes), (1, 0));
    assert_eq!(t.tab(DID_TWO, SERVICE_B).covered.u128(), 0);
}

/// The new settings come from the migrate message when it gives them, from
/// their defaults when it does not (only when upgrading from 0.5.0), and are
/// checked as at instantiation.
#[test]
fn the_upgrade_takes_its_settings_from_the_message_or_their_defaults() {
    let mut t = Book::new();
    store_0_5_0_config(&mut t);
    set_version(&mut t, "0.5.0");
    let refused = migrate_with(
        &mut t,
        &MigrateMsg {
            cover_share_bps: Some(10_001),
            ..MigrateMsg::default()
        },
    )
    .unwrap_err();
    assert!(matches!(
        contract_err(refused),
        ContractError::InvalidConfig { .. }
    ));
    migrate_with(
        &mut t,
        &MigrateMsg {
            cover_share_bps: Some(2_500),
            ..MigrateMsg::default()
        },
    )
    .unwrap();
    let config: ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.cover_share_bps, 2_500);
    // At the same version a value left out is kept, and one given replaces it.
    migrate_with(&mut t, &MigrateMsg::default()).unwrap();
    let config: ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.cover_share_bps, 2_500);
    migrate_with(
        &mut t,
        &MigrateMsg {
            cover_share_bps: Some(0),
            ..MigrateMsg::default()
        },
    )
    .unwrap();
    let config: ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.cover_share_bps, 0);
    // The cooldown: 1 s to 365 days.
    for secs in [0, MAX_LOST_DISPUTE_COOLDOWN_SECS + 1] {
        let refused = migrate_with(
            &mut t,
            &MigrateMsg {
                lost_dispute_cooldown_secs: Some(secs),
                ..MigrateMsg::default()
            },
        )
        .unwrap_err();
        assert!(matches!(
            contract_err(refused),
            ContractError::InvalidConfig { .. }
        ));
    }
    migrate_with(
        &mut t,
        &MigrateMsg {
            lost_dispute_cooldown_secs: Some(600),
            ..MigrateMsg::default()
        },
    )
    .unwrap();
    let config: ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.lost_dispute_cooldown_secs, 600);
    // The empty message every Tab contract took before, `{}`, still migrates.
    let deployer = t.chain.account("deployer");
    let book = t.book.clone();
    t.chain
        .app
        .migrate_contract(deployer, book, &tab_types::common::MigrateMsg {}, BOOK_CODE)
        .unwrap();
}

/// A dispute record has no `credit` field before 0.4.0 and reads with zero;
/// new disputes escrow the whole delivery and write a zero credit part.
#[test]
fn a_new_dispute_escrows_the_whole_delivery() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 3);
    let open = ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        seq: 1,
        reason_hash: cosmwasm_std::HexBinary::from([1u8; 32]),
    };
    assert!(matches!(
        t.err_with(&owner, open.clone(), &umec(3 * PRICE - 1)),
        ContractError::FundsMismatch { .. }
    ));
    t.ok_with(&owner, open, &umec(3 * PRICE));
    let storage = t.chain.app.contract_storage(&t.book);
    let record: DisputeRecord = DISPUTES
        .load(storage.as_ref(), (DID_TWO, SERVICE, (UMEC, 1)))
        .unwrap();
    assert_eq!((record.amount.u128(), record.credit.u128()), (3 * PRICE, 0));
}

/// Instantiation checks the new settings' bounds.
#[test]
fn instantiate_checks_the_cover_share_and_the_cooldown() {
    let mut t = Book::new();
    let code = t
        .chain
        .app
        .store_code(Box::new(cw_multi_test::ContractWrapper::new(
            tab_book::contract::execute,
            tab_book::contract::instantiate,
            tab_book::contract::query,
        )));
    let deployer = t.chain.account("deployer");
    let bad: [fn(&mut tab_types::book::InstantiateMsg); 3] = [
        |m| m.cover_share_bps = 10_001,
        |m| m.lost_dispute_cooldown_secs = 0,
        |m| m.lost_dispute_cooldown_secs = MAX_LOST_DISPUTE_COOLDOWN_SECS + 1,
    ];
    for adjust in bad {
        let mut msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
        adjust(&mut msg);
        let err = t
            .chain
            .app
            .instantiate_contract(code, deployer.clone(), &msg, &[], "book", None)
            .unwrap_err();
        assert!(matches!(
            contract_err(err),
            ContractError::InvalidConfig { .. }
        ));
    }
    let mut msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    msg.cover_share_bps = 10_000;
    msg.lost_dispute_cooldown_secs = MAX_LOST_DISPUTE_COOLDOWN_SECS;
    t.chain
        .app
        .instantiate_contract(code, deployer, &msg, &[], "book", None)
        .unwrap();
}
