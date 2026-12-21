//! The migration from 0.5.0, from each network's stored config as it is on
//! chain: with nothing to set (the new settings take their defaults), setting
//! the treasury to the curation multisig, and with each network's whole
//! migrate message, as the migration to 0.6.0 sends it.

use cosmwasm_std::testing::{mock_env, MockApi, MockQuerier, MockStorage};
use cosmwasm_std::{
    from_json, Addr, Binary, ContractResult, Empty, OwnedDeps, Storage, SystemResult, WasmQuery,
};
use std::marker::PhantomData;
use tab_types::book::{
    InstantiateMsg, MigrateMsg, PendingVault, DEFAULT_COVER_SHARE_BPS,
    DEFAULT_LOST_DISPUTE_COOLDOWN_SECS,
};
use tab_types::book_terms::MAX_CLAIM_MAX_AGE_SECS;
use tab_types::events::{key, kind};

use crate::contract::{migrate, validate_config, CONTRACT_NAME, CONTRACT_VERSION};
use crate::state::{Config, CONFIG, PENDING_VAULT};

struct Network {
    /// The book's stored config at 0.5.0: its `config` answer without the
    /// live `curation` and `pending_vault`.
    stored: &'static str,
    registry: &'static str,
    /// The registry's `config` answer.
    registry_config: &'static str,
    curation: &'static str,
    /// The lost-dispute cooldown the network's migrate message sets.
    cooldown: u64,
}

/// What a migration from 0.5.0 that sets nothing stores: the 0.5.0 config
/// with the new settings at their defaults.
fn upgraded(before: Config) -> Config {
    Config {
        cover_share_bps: DEFAULT_COVER_SHARE_BPS,
        lost_dispute_cooldown_secs: DEFAULT_LOST_DISPUTE_COOLDOWN_SECS,
        ..before
    }
}

const TESTNET: Network = Network {
    stored: r#"{"registry":"me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0","bond":"me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j","treasury":"me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m","vault":"me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd","protocol_fee_bps":50,"claim_max_age_secs":300,"response_window_secs":120,"escalation_window_secs":120,"ruling_window_secs":300,"dispute_cap_bps":2000,"max_open_disputes":16,"credit":[{"denom":"umec","tier_two":{"baseline":"20000000","ceiling":"200000000"},"min_counterparty_contribution":null,"min_bond":"0"}],"growth_factor_bps":5000,"ramp_secs":1800,"min_settlement_window_secs":300,"min_dispute_window_secs":240}"#,
    registry: "me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0",
    registry_config: r#"{"curation":"me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6","timelock_secs":120,"max_settlement_window_secs":300,"tab_contracts":["me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw","me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j","me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq","me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd"],"migrate_delay_secs":1800,"upgrades_renounced":false}"#,
    curation: "me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6",
    cooldown: 600,
};

const MAINNET: Network = Network {
    stored: r#"{"registry":"me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4","bond":"me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap","treasury":"me1gvtxss79kgcu0spdq3elhlpsvjxy39l98szmsa","vault":null,"protocol_fee_bps":50,"claim_max_age_secs":300,"response_window_secs":129600,"escalation_window_secs":259200,"ruling_window_secs":345600,"dispute_cap_bps":3000,"max_open_disputes":16,"credit":[{"denom":"umec","tier_two":{"baseline":"5000000","ceiling":"100000000"},"min_counterparty_contribution":null,"min_bond":"25000000"},{"denom":"uusdt","tier_two":{"baseline":"500000","ceiling":"10000000"},"min_counterparty_contribution":null,"min_bond":"2500000"}],"growth_factor_bps":5000,"ramp_secs":2592000,"min_settlement_window_secs":21600,"min_dispute_window_secs":21600}"#,
    registry: "me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4",
    registry_config: r#"{"curation":"me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x","timelock_secs":172800,"max_settlement_window_secs":259200,"tab_contracts":["me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72","me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap","me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h"],"migrate_delay_secs":3024000,"upgrades_renounced":false}"#,
    curation: "me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x",
    cooldown: 2_592_000,
};

/// A book stored by 0.5.0 as on `net`, whose querier answers the registry's
/// `config` as `net`'s registry does.
fn stored(net: &Network) -> OwnedDeps<MockStorage, MockApi, MockQuerier, Empty> {
    let mut deps = OwnedDeps {
        storage: MockStorage::default(),
        api: MockApi::default().with_prefix("me"),
        querier: MockQuerier::default(),
        custom_query_type: PhantomData,
    };
    cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.5.0").unwrap();
    deps.storage.set(CONFIG.as_slice(), net.stored.as_bytes());
    let (registry, answer) = (net.registry, net.registry_config);
    deps.querier.update_wasm(move |query| match query {
        WasmQuery::Smart { contract_addr, .. } if contract_addr == registry => {
            SystemResult::Ok(ContractResult::Ok(Binary::from(answer.as_bytes())))
        }
        other => panic!("unexpected query {other:?}"),
    });
    deps
}

#[test]
fn each_networks_book_migrates_from_0_5_0_with_nothing_to_set() {
    for net in [TESTNET, MAINNET] {
        let mut deps = stored(&net);
        let before: Config = from_json(net.stored).unwrap();
        let res = migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        assert!(res.events.is_empty());
        assert_eq!(CONFIG.load(&deps.storage).unwrap(), upgraded(before));
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }
}

/// The migration to 0.6.0 makes curation the treasury; nothing else
/// changes, testnet's zero `min_bond` and vault included.
#[test]
fn each_networks_book_migrates_from_0_5_0_making_curation_the_treasury() {
    for net in [TESTNET, MAINNET] {
        let mut deps = stored(&net);
        let before: Config = from_json(net.stored).unwrap();
        let res = migrate(
            deps.as_mut(),
            mock_env(),
            MigrateMsg {
                treasury: Some(net.curation.into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(res.events.len(), 1);
        assert_eq!(res.events[0].ty, kind::BOOK_TERMS_SET);
        assert_eq!(res.events[0].attributes[0].key, key::TERMS);
        assert_eq!(res.events[0].attributes[0].value, "treasury");
        let after = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(after.treasury.as_str(), net.curation);
        assert_eq!(
            Config {
                treasury: before.treasury.clone(),
                ..after
            },
            upgraded(before)
        );
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }
    // The registry, a listed Tab contract, is refused as the treasury.
    let mut deps = stored(&TESTNET);
    assert!(migrate(
        deps.as_mut(),
        mock_env(),
        MigrateMsg {
            treasury: Some(TESTNET.registry.into()),
            ..Default::default()
        },
    )
    .is_err());
}

/// Each network's whole migrate message to 0.6.0 (deploy/lib/params.mjs,
/// `V2_MIGRATE`): curation as the treasury, the cover share and the
/// network's lost-dispute cooldown; nothing else changes.
#[test]
fn each_networks_book_migrates_from_0_5_0_with_its_whole_message() {
    for net in [TESTNET, MAINNET] {
        let mut deps = stored(&net);
        let before: Config = from_json(net.stored).unwrap();
        let msg: MigrateMsg = from_json(format!(
            r#"{{"treasury":"{}","cover_share_bps":5000,"lost_dispute_cooldown_secs":{}}}"#,
            net.curation, net.cooldown
        ))
        .unwrap();
        let res = migrate(deps.as_mut(), mock_env(), msg).unwrap();
        assert_eq!(res.events.len(), 1);
        assert_eq!(res.events[0].ty, kind::BOOK_TERMS_SET);
        let after = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(after.treasury.as_str(), net.curation);
        assert_eq!(after.cover_share_bps, 5_000);
        assert_eq!(after.lost_dispute_cooldown_secs, net.cooldown);
        assert_eq!(
            Config {
                treasury: before.treasury.clone(),
                cover_share_bps: before.cover_share_bps,
                lost_dispute_cooldown_secs: before.lost_dispute_cooldown_secs,
                ..after
            },
            before
        );
    }
}

/// A vault proposal waiting from 0.5.0, whose wait was shorter than the
/// registry's migrate delay, is dropped by the migration to 0.6.0, as
/// tab-bond 0.4.0 drops its own; nothing else changes, and the vault in force
/// stays. A migration at the same version keeps a waiting proposal, which
/// 0.6.0 made under the longer wait.
#[test]
fn each_networks_book_drops_a_vault_proposal_waiting_from_0_5_0() {
    let waiting = |net: &Network| PendingVault {
        vault: Addr::unchecked("me1newvault"),
        eta: 1,
        proposed_by: Addr::unchecked(net.curation),
    };
    for net in [TESTNET, MAINNET] {
        let mut deps = stored(&net);
        PENDING_VAULT
            .save(&mut deps.storage, &waiting(&net))
            .unwrap();
        let before: Config = from_json(net.stored).unwrap();
        let res = migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        assert!(res.events.is_empty());
        assert_eq!(res.attributes.len(), 1);
        assert_eq!(res.attributes[0].key, "dropped_vault_proposal");
        assert_eq!(res.attributes[0].value, "me1newvault");
        assert_eq!(PENDING_VAULT.may_load(&deps.storage).unwrap(), None);
        let after = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(after.vault, before.vault.clone());
        assert_eq!(after, upgraded(before));

        // Nothing waiting: nothing dropped, no attribute.
        let mut deps = stored(&net);
        let res = migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        assert!(res.attributes.is_empty());

        // At 0.6.0 a waiting proposal stays.
        PENDING_VAULT
            .save(&mut deps.storage, &waiting(&net))
            .unwrap();
        let res = migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        assert!(res.attributes.is_empty());
        assert_eq!(
            PENDING_VAULT.may_load(&deps.storage).unwrap(),
            Some(waiting(&net))
        );
    }
}

/// Each network's terms, as its book stores them after the migration, pass
/// the rules a later terms change is held to (`validate_config`, which
/// `set_terms` applies), the claim age cap included: no change that keeps
/// today's terms is refused.
#[test]
fn each_networks_terms_after_the_migration_pass_a_terms_change() {
    for net in [TESTNET, MAINNET] {
        let mut deps = stored(&net);
        migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        let c = CONFIG.load(&deps.storage).unwrap();
        assert!(c.claim_max_age_secs <= MAX_CLAIM_MAX_AGE_SECS);
        let whole = InstantiateMsg {
            registry: c.registry.to_string(),
            bond: c.bond.to_string(),
            curation: net.curation.to_string(),
            treasury: c.treasury.to_string(),
            protocol_fee_bps: c.protocol_fee_bps,
            cover_share_bps: c.cover_share_bps,
            claim_max_age_secs: c.claim_max_age_secs,
            response_window_secs: c.response_window_secs,
            escalation_window_secs: c.escalation_window_secs,
            ruling_window_secs: c.ruling_window_secs,
            dispute_cap_bps: c.dispute_cap_bps,
            max_open_disputes: c.max_open_disputes,
            lost_dispute_cooldown_secs: c.lost_dispute_cooldown_secs,
            credit: c.credit.clone(),
            growth_factor_bps: c.growth_factor_bps,
            ramp_secs: c.ramp_secs,
            min_settlement_window_secs: c.min_settlement_window_secs,
            min_dispute_window_secs: c.min_dispute_window_secs,
        };
        let checked = validate_config(&deps.api, whole, &c.credit).unwrap();
        assert_eq!(checked, Config { vault: None, ..c });
    }
}
