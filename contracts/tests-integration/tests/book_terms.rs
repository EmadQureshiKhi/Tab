//! tab-book's terms changed by curation through the registry's timelock
//! (`set_book_terms`), and the treasury a book migration may set, on the
//! contracts as deployed.

use cosmwasm_std::{to_json_vec, Addr, Uint128};
use tab_limit::CreditTerms;
use tab_testing::{MEC, UMEC};
use tab_tests_integration::*;
use tab_types::book::{self, ConfigResponse, DenomCredit, MAX_LOST_DISPUTE_COOLDOWN_SECS};
use tab_types::book_terms::{BookTerms, MAX_CLAIM_MAX_AGE_SECS, MAX_PROTOCOL_FEE_BPS};
use tab_types::events::{key, kind};
use tab_types::registry::{Change, ChangeTarget};

fn set_book_terms(book: &Addr, terms: BookTerms) -> Change {
    Change::SetBookTerms {
        book: book.to_string(),
        terms,
    }
}

fn book_config(world: &World) -> ConfigResponse {
    world.book_query(&book::QueryMsg::Config {})
}

fn registry_err(err: anyhow::Error) -> tab_registry::ContractError {
    err_as(err)
}

fn book_err(err: anyhow::Error) -> tab_book::ContractError {
    err_as(err)
}

fn credit(denom: &str, baseline: u128, ceiling: u128, min_bond: u128) -> DenomCredit {
    DenomCredit {
        denom: denom.into(),
        tier_two: CreditTerms {
            baseline: Uint128::new(baseline),
            ceiling: Uint128::new(ceiling),
        },
        min_counterparty_contribution: None,
        min_bond: Uint128::new(min_bond),
    }
}

/// Queues `terms` through curation, waits the timelock and applies them.
fn change_terms(world: &mut World, terms: BookTerms) -> cw_multi_test::AppResponse {
    let id = world.curate_queue(
        ChangeTarget::Config {},
        set_book_terms(&world.book.clone(), terms),
    );
    world.advance(TIMELOCK);
    world.apply(id).unwrap()
}

#[test]
fn curation_changes_the_book_terms_after_the_timelock() {
    let mut world = World::deploy();
    let book = world.book.clone();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("terms agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    let before = book_config(&world);
    let new_treasury = world.account("new treasury");
    let terms = BookTerms {
        treasury: Some(new_treasury.to_string()),
        protocol_fee_bps: Some(100),
        min_settlement_window_secs: Some(600),
        credit: Some(vec![credit("uusdt", 1_000, 10_000, 500)]),
        ramp_secs: Some(3_600),
        ..BookTerms::default()
    };
    let id = world.curate_queue(ChangeTarget::Config {}, set_book_terms(&book, terms));
    world.advance(TIMELOCK - 1);
    assert!(matches!(
        registry_err(world.apply(id).unwrap_err()),
        tab_registry::ContractError::TimelockPending { .. }
    ));
    world.advance(1);
    let res = world.apply(id).unwrap();
    assert_eq!(
        attr(one(&res, kind::CHANGE_APPLIED), key::KIND),
        "set_book_terms"
    );
    assert_eq!(
        attr(one(&res, kind::BOOK_TERMS_SET), key::TERMS),
        "treasury,protocol_fee_bps,min_settlement_window_secs,credit,ramp_secs"
    );
    let after = book_config(&world);
    assert_eq!(after.treasury, new_treasury);
    assert_eq!(after.protocol_fee_bps, 100);
    assert_eq!(after.min_settlement_window_secs, 600);
    assert_eq!(after.ramp_secs, 3_600);
    // umec keeps its terms; uusdt is added.
    assert_eq!(after.credit[0], before.credit[0]);
    assert_eq!(after.credit[1], credit("uusdt", 1_000, 10_000, 500));
    // Every other term, and what is not a term, is as before.
    assert_eq!(
        (
            after.registry,
            after.bond,
            after.curation,
            after.vault,
            after.claim_max_age_secs,
            after.response_window_secs,
            after.escalation_window_secs,
            after.ruling_window_secs,
            after.dispute_cap_bps,
            after.max_open_disputes,
            after.growth_factor_bps,
            after.min_dispute_window_secs,
        ),
        (
            before.registry,
            before.bond,
            before.curation,
            before.vault,
            before.claim_max_age_secs,
            before.response_window_secs,
            before.escalation_window_secs,
            before.ruling_window_secs,
            before.dispute_cap_bps,
            before.max_open_disputes,
            before.growth_factor_bps,
            before.min_dispute_window_secs,
        )
    );

    // The next payment pays the new fee to the new treasury, and a delivery
    // now gets the new shortest settlement window.
    let seq = world.deliver_ok(&a, SERVICE_A, 10);
    let delivery = &world.deliveries(DID_A, SERVICE_A)[0];
    assert_eq!(delivery.settle_by, delivery.at + 600);
    let due = world.due(DID_A, SERVICE_A, seq).due.u128();
    let (_, result) = world.settle(&owner, DID_A, SERVICE_A, seq, due);
    assert_eq!(result.settlements[0].fee.u128(), due / 100);
    // The cover pool keeps its share of the fee; the treasury gets the rest.
    let fee = due / 100;
    let to_pool = fee * u128::from(before.cover_share_bps) / 10_000;
    assert_eq!(world.balance(&new_treasury), fee - to_pool);
}

#[test]
fn a_terms_change_is_refused_when_queued_unless_each_term_holds() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let queue = |world: &mut World, change: Change| {
        let registry = world.registry.clone();
        world.curate(
            &registry,
            &tab_types::registry::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change,
            },
        )
    };
    // Only curation queues it.
    let stranger = world.account("stranger");
    let err = world
        .registry_exec(
            &stranger,
            &tab_types::registry::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: set_book_terms(
                    &book,
                    BookTerms {
                        protocol_fee_bps: Some(60),
                        ..BookTerms::default()
                    },
                ),
            },
        )
        .unwrap_err();
    assert_eq!(registry_err(err), tab_registry::ContractError::NotCuration);
    // A change that sets nothing.
    let err = queue(&mut world, set_book_terms(&book, BookTerms::default())).unwrap_err();
    assert_eq!(registry_err(err), tab_registry::ContractError::NoBookTerms);
    // Each term is held to its own rule.
    let fee_collector = tab_types::accounts::module_account_canonical("fee_collector");
    let blocked = cosmwasm_std::Api::addr_humanize(world.chain.app.api(), &fee_collector)
        .unwrap()
        .into_string();
    for terms in [
        BookTerms {
            protocol_fee_bps: Some(MAX_PROTOCOL_FEE_BPS + 1),
            ..BookTerms::default()
        },
        BookTerms {
            response_window_secs: Some(0),
            ..BookTerms::default()
        },
        BookTerms {
            treasury: Some(blocked),
            ..BookTerms::default()
        },
        BookTerms {
            credit: Some(vec![credit(UMEC, 0, 1, 0)]),
            ..BookTerms::default()
        },
        BookTerms {
            ramp_secs: Some(31),
            ..BookTerms::default()
        },
    ] {
        let err = queue(&mut world, set_book_terms(&book, terms.clone())).unwrap_err();
        assert!(
            matches!(
                registry_err(err),
                tab_registry::ContractError::InvalidBookTerms { .. }
            ),
            "{terms:?}"
        );
    }
    let fee = BookTerms {
        protocol_fee_bps: Some(60),
        ..BookTerms::default()
    };
    // Only a listed Tab contract, and only a tab-book.
    let curation = world.curation.to_string();
    for (target, want) in [
        (
            curation.clone(),
            tab_registry::ContractError::NotTabContract {
                address: curation.clone(),
            },
        ),
        (
            world.bond.to_string(),
            tab_registry::ContractError::NotTheBook {
                address: world.bond.to_string(),
            },
        ),
    ] {
        let err = queue(
            &mut world,
            Change::SetBookTerms {
                book: target,
                terms: fee.clone(),
            },
        )
        .unwrap_err();
        assert_eq!(registry_err(err), want);
    }
    // The book takes terms only from its registry.
    let whole = |config: ConfigResponse| book::InstantiateMsg {
        registry: config.registry.to_string(),
        bond: config.bond.to_string(),
        curation: config.curation.to_string(),
        treasury: config.treasury.to_string(),
        protocol_fee_bps: 60,
        cover_share_bps: config.cover_share_bps,
        claim_max_age_secs: config.claim_max_age_secs,
        response_window_secs: config.response_window_secs,
        escalation_window_secs: config.escalation_window_secs,
        ruling_window_secs: config.ruling_window_secs,
        dispute_cap_bps: config.dispute_cap_bps,
        max_open_disputes: config.max_open_disputes,
        lost_dispute_cooldown_secs: config.lost_dispute_cooldown_secs,
        credit: config.credit,
        growth_factor_bps: config.growth_factor_bps,
        ramp_secs: config.ramp_secs,
        min_settlement_window_secs: config.min_settlement_window_secs,
        min_dispute_window_secs: config.min_dispute_window_secs,
    };
    let msg = book::ExecuteMsg::SetTerms {
        terms: whole(book_config(&world)),
    };
    for sender in [stranger, world.curation.clone()] {
        assert!(matches!(
            book_err(world.book_exec(&sender, &msg, &[]).unwrap_err()),
            tab_book::ContractError::Unauthorized { .. }
        ));
    }
    let err = world.curate(&book, &msg).unwrap_err();
    assert!(matches!(
        book_err(err),
        tab_book::ContractError::Unauthorized { .. }
    ));
    assert_eq!(book_config(&world).protocol_fee_bps, FEE_BPS);
}

/// Terms that each hold but do not fit together are refused by the book when
/// the change applies; the change stays queued and nothing changes.
#[test]
fn the_book_refuses_terms_that_do_not_fit_together_and_the_change_stays_queued() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let before = book_config(&world);
    const _: () = assert!(RESPONSE_WINDOW + ESCALATION_WINDOW + RULING_WINDOW < MIGRATE_DELAY);
    let cases = [
        // The shortest dispute window above the shortest settlement window.
        BookTerms {
            min_dispute_window_secs: Some(SETTLEMENT_WINDOW + 1),
            ..BookTerms::default()
        },
        // The dispute windows together reach the migrate delay.
        BookTerms {
            ruling_window_secs: Some(MIGRATE_DELAY - RESPONSE_WINDOW - ESCALATION_WINDOW),
            ..BookTerms::default()
        },
        // The new windows alone fit (1,780 s), but a dispute that opened
        // under the old ones may run the old ruling window after the new
        // response window: 1,300 + 120 + 380 reaches the delay.
        BookTerms {
            response_window_secs: Some(1_300),
            escalation_window_secs: Some(100),
            ruling_window_secs: Some(380),
            ..BookTerms::default()
        },
        // The treasury is a Tab contract.
        BookTerms {
            treasury: Some(world.rounds.to_string()),
            ..BookTerms::default()
        },
    ];
    for terms in cases {
        let id = world.curate_queue(
            ChangeTarget::Config {},
            set_book_terms(&book, terms.clone()),
        );
        world.advance(TIMELOCK);
        let err = book_err(world.apply(id).unwrap_err());
        assert!(
            matches!(
                err,
                tab_book::ContractError::InvalidConfig { .. }
                    | tab_book::ContractError::TabContractDestination { .. }
            ),
            "{terms:?}: {err:?}"
        );
        // Atomic: the change is still queued, and the book is as it was.
        let pending: tab_types::registry::PendingChangeResponse = world.query(
            &world.registry,
            &tab_types::registry::QueryMsg::PendingChange { change_id: id },
        );
        assert_eq!(pending.change.id, id);
        assert_eq!(book_config(&world), before);
    }
}

#[test]
fn a_later_terms_change_drops_an_earlier_one_when_it_applies() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let first = world.curate_queue(
        ChangeTarget::Config {},
        set_book_terms(
            &book,
            BookTerms {
                protocol_fee_bps: Some(60),
                ..BookTerms::default()
            },
        ),
    );
    let second = world.curate_queue(
        ChangeTarget::Config {},
        set_book_terms(
            &book,
            BookTerms {
                protocol_fee_bps: Some(70),
                ..BookTerms::default()
            },
        ),
    );
    world.advance(TIMELOCK);
    let res = world.apply(second).unwrap();
    let dropped = one(&res, kind::CHANGE_DROPPED);
    assert_eq!(attr(dropped, key::CHANGE_ID), first.to_string());
    assert_eq!(attr(dropped, key::SUPERSEDED_BY), second.to_string());
    assert_eq!(book_config(&world).protocol_fee_bps, 70);
    assert!(
        world.apply(first).is_err(),
        "an older fee never lands after a newer one"
    );
}

/// A book migrated from before 0.5.0 stores a `min_bond` of zero (testnet's
/// umec entry): a change that leaves that entry alone keeps it, a change
/// that replaces it needs a minimum above zero.
#[test]
fn a_zero_min_bond_from_before_0_5_0_survives_a_terms_change_until_replaced() {
    let mut world = World::deploy();
    let book = world.book.clone();
    {
        let mut storage = world.chain.app.contract_storage_mut(&book);
        let config = tab_book::state::CONFIG.load(storage.as_ref()).unwrap();
        let json = String::from_utf8(to_json_vec(&config).unwrap()).unwrap();
        let old = json.replace(
            &format!("\"min_bond\":\"{MIN_BOND}\""),
            "\"min_bond\":\"0\"",
        );
        assert_ne!(old, json);
        storage
            .as_mut()
            .set(tab_book::state::CONFIG.as_slice(), old.as_bytes());
    }
    let treasury = world.account("treasury after");
    change_terms(
        &mut world,
        BookTerms {
            treasury: Some(treasury.to_string()),
            ..BookTerms::default()
        },
    );
    let config = book_config(&world);
    assert_eq!(config.treasury, treasury);
    assert!(config.credit[0].min_bond.is_zero());
    change_terms(
        &mut world,
        BookTerms {
            credit: Some(vec![credit(UMEC, BASELINE, CEILING, 1_000_000)]),
            ..BookTerms::default()
        },
    );
    assert_eq!(book_config(&world).credit[0].min_bond.u128(), 1_000_000);
}

/// A change of the credit terms reaches a limit already cached: the next
/// delivery recomputes it with the new baseline, with no refresh.
#[test]
fn new_credit_terms_reach_a_cached_limit_at_its_next_use() {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("cache agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    world.deliver_ok(&a, SERVICE_A, 1);
    assert_eq!(world.headroom(DID_A).limit.u128(), BASELINE);
    assert_eq!(
        world.credit_limit(DID_A).cached.unwrap().value.u128(),
        BASELINE
    );
    world.advance(1);
    change_terms(
        &mut world,
        BookTerms {
            credit: Some(vec![credit(UMEC, 2 * BASELINE, CEILING, MIN_BOND)]),
            ..BookTerms::default()
        },
    );
    assert_eq!(world.headroom(DID_A).limit.u128(), 2 * BASELINE);
    world.deliver_ok(&a, SERVICE_A, 1);
    assert_eq!(
        world.credit_limit(DID_A).cached.unwrap().value.u128(),
        2 * BASELINE
    );
}

/// Any book migration may set the treasury, checked as a terms change
/// checks it; the migration to 0.6.0 makes the curation multisig the
/// treasury, from a book that stores a zero `min_bond` too.
#[test]
fn a_book_migration_sets_the_treasury() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let code = world.contract_code(&book);
    let curation = world.curation.clone();
    let blocked = cosmwasm_std::Api::addr_humanize(
        world.chain.app.api(),
        &tab_types::accounts::module_account_canonical("fee_collector"),
    )
    .unwrap();
    let registry = world.registry.to_string();
    for refused in [blocked.as_str(), registry.as_str()] {
        let msg = format!(r#"{{"treasury":"{refused}"}}"#);
        let id = world.curate_queue(
            ChangeTarget::Config {},
            Change::Migrate {
                contract: book.to_string(),
                new_code_id: code,
                msg: cosmwasm_std::Binary::from(msg.as_bytes()),
            },
        );
        world.advance(MIGRATE_DELAY);
        assert!(world.apply(id).is_err(), "{refused}");
    }
    let msg = format!(r#"{{"treasury":"{curation}"}}"#);
    let res = world.migrate_through_registry_with(&book, code, msg.as_bytes());
    assert_eq!(
        attr(one(&res, kind::BOOK_TERMS_SET), key::TERMS),
        "treasury"
    );
    assert_eq!(book_config(&world).treasury, curation);
    // With nothing to set, a migration changes no term.
    let res = world.migrate_through_registry(&book, code);
    assert!(events_of(&res, kind::BOOK_TERMS_SET).is_empty());
    assert_eq!(book_config(&world).treasury, curation);
}

/// `msg` with every term `terms` sets in place of its own (credit replaced
/// whole).
fn with_terms(mut msg: book::InstantiateMsg, terms: &BookTerms) -> book::InstantiateMsg {
    let t = terms.clone();
    msg.treasury = t.treasury.unwrap_or(msg.treasury);
    msg.protocol_fee_bps = t.protocol_fee_bps.unwrap_or(msg.protocol_fee_bps);
    msg.cover_share_bps = t.cover_share_bps.unwrap_or(msg.cover_share_bps);
    msg.claim_max_age_secs = t.claim_max_age_secs.unwrap_or(msg.claim_max_age_secs);
    msg.response_window_secs = t.response_window_secs.unwrap_or(msg.response_window_secs);
    msg.escalation_window_secs = t
        .escalation_window_secs
        .unwrap_or(msg.escalation_window_secs);
    msg.ruling_window_secs = t.ruling_window_secs.unwrap_or(msg.ruling_window_secs);
    msg.min_settlement_window_secs = t
        .min_settlement_window_secs
        .unwrap_or(msg.min_settlement_window_secs);
    msg.min_dispute_window_secs = t
        .min_dispute_window_secs
        .unwrap_or(msg.min_dispute_window_secs);
    msg.dispute_cap_bps = t.dispute_cap_bps.unwrap_or(msg.dispute_cap_bps);
    msg.max_open_disputes = t.max_open_disputes.unwrap_or(msg.max_open_disputes);
    msg.lost_dispute_cooldown_secs = t
        .lost_dispute_cooldown_secs
        .unwrap_or(msg.lost_dispute_cooldown_secs);
    msg.credit = t.credit.unwrap_or(msg.credit);
    msg.growth_factor_bps = t.growth_factor_bps.unwrap_or(msg.growth_factor_bps);
    msg.ramp_secs = t.ramp_secs.unwrap_or(msg.ramp_secs);
    msg
}

/// The cover pool's share of the fee and the lost-dispute cooldown are terms
/// too: a change sets them, names them in `tab_book_terms_set`, and leaves
/// every other term as it was.
#[test]
fn curation_changes_the_cover_share_and_the_lost_dispute_cooldown() {
    let mut world = World::deploy();
    let before = book_config(&world);
    assert_ne!(before.cover_share_bps, 2_500);
    assert_ne!(before.lost_dispute_cooldown_secs, 7_200);
    let res = change_terms(
        &mut world,
        BookTerms {
            cover_share_bps: Some(2_500),
            lost_dispute_cooldown_secs: Some(7_200),
            ..BookTerms::default()
        },
    );
    assert_eq!(
        attr(one(&res, kind::BOOK_TERMS_SET), key::TERMS),
        "cover_share_bps,lost_dispute_cooldown_secs"
    );
    let after = book_config(&world);
    assert_eq!(after.cover_share_bps, 2_500);
    assert_eq!(after.lost_dispute_cooldown_secs, 7_200);
    assert_eq!(
        ConfigResponse {
            cover_share_bps: before.cover_share_bps,
            lost_dispute_cooldown_secs: before.lost_dispute_cooldown_secs,
            ..after
        },
        before
    );
}

/// The registry's rule for each term (`BookTerms::check`, run when a change
/// is queued and applied) is the rule the book applies at instantiation and
/// in `set_terms`: a term one refuses the other refuses, and the bounds
/// themselves pass both.
#[test]
fn the_registrys_rule_for_each_term_is_the_books() {
    use cw_multi_test::Executor;

    let mut world = World::deploy();
    let blocked = cosmwasm_std::Api::addr_humanize(
        world.chain.app.api(),
        &tab_types::accounts::module_account_canonical("fee_collector"),
    )
    .unwrap()
    .into_string();
    let t = BookTerms::default;
    let entries = |list: &[(&str, u128, u128, u128)]| {
        Some(
            list.iter()
                .map(|(d, b, c, m)| credit(d, *b, *c, *m))
                .collect::<Vec<_>>(),
        )
    };
    let many = Some(
        (0..=tab_types::book_terms::MAX_CREDIT_DENOMS)
            .map(|i| credit(&format!("ud{i}"), 0, 1, 1))
            .collect::<Vec<_>>(),
    );
    let cases: Vec<(bool, BookTerms)> = vec![
        (
            true,
            BookTerms {
                protocol_fee_bps: Some(MAX_PROTOCOL_FEE_BPS),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                protocol_fee_bps: Some(MAX_PROTOCOL_FEE_BPS + 1),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                cover_share_bps: Some(10_000),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                cover_share_bps: Some(10_001),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                lost_dispute_cooldown_secs: Some(1),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                lost_dispute_cooldown_secs: Some(MAX_LOST_DISPUTE_COOLDOWN_SECS),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                lost_dispute_cooldown_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                lost_dispute_cooldown_secs: Some(MAX_LOST_DISPUTE_COOLDOWN_SECS + 1),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                dispute_cap_bps: Some(10_000),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                dispute_cap_bps: Some(10_001),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                claim_max_age_secs: Some(1),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                claim_max_age_secs: Some(MAX_CLAIM_MAX_AGE_SECS),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                claim_max_age_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                claim_max_age_secs: Some(MAX_CLAIM_MAX_AGE_SECS + 1),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                response_window_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                escalation_window_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                ruling_window_secs: Some(0),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                min_settlement_window_secs: Some(1),
                min_dispute_window_secs: Some(1),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                min_dispute_window_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                min_settlement_window_secs: Some(0),
                min_dispute_window_secs: Some(0),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                max_open_disputes: Some(64),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                max_open_disputes: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                max_open_disputes: Some(65),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                growth_factor_bps: Some(10_000),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                growth_factor_bps: Some(10_001),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                ramp_secs: Some(30),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                ramp_secs: Some(0),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                ramp_secs: Some(31),
                ..t()
            },
        ),
        (
            true,
            BookTerms {
                credit: entries(&[(UMEC, 5, 5, 1), ("uusdt", 0, 0, 1)]),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                credit: entries(&[(UMEC, 6, 5, 1)]),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                credit: entries(&[(UMEC, 0, 5, 0)]),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                credit: entries(&[(UMEC, 0, 5, 1), (UMEC, 0, 6, 1)]),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                credit: entries(&[("u", 0, 5, 1)]),
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                credit: many,
                ..t()
            },
        ),
        (
            false,
            BookTerms {
                treasury: Some(blocked),
                ..t()
            },
        ),
    ];
    let base = book_instantiate(
        world.registry.as_str(),
        world.bond.as_str(),
        &world.curation,
        &world.treasury,
    );
    let (code, deployer) = (world.codes.book, world.deployer.clone());
    for (i, (good, terms)) in cases.into_iter().enumerate() {
        let registry_says = terms.check(world.chain.app.api()).is_ok();
        let book_says = world
            .chain
            .app
            .instantiate_contract(
                code,
                deployer.clone(),
                &with_terms(base.clone(), &terms),
                &[],
                "book",
                None,
            )
            .is_ok();
        assert_eq!(
            (registry_says, book_says),
            (good, good),
            "case {i}: {terms:?}"
        );
    }
}

/// A second change of the dispute windows waits until every dispute opened
/// before the first has run out, so no dispute runs windows of three configs:
/// here a dispute opened just before the first change could otherwise run
/// the old 1,000 s response, then 100 s, then the second change's 1,500 s
/// ruling, 2,600 s in all, past the 1,800 s migrate delay, although each
/// change alone fits.
#[test]
fn a_second_windows_change_waits_until_disputes_from_before_the_first_are_out() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let windows = |r: u64, e: u64, u: u64| BookTerms {
        response_window_secs: Some(r),
        escalation_window_secs: Some(e),
        ruling_window_secs: Some(u),
        ..BookTerms::default()
    };
    // From 120/120/300 to 1,000/100/100: one dispute may run 1,000 + 120 + 300.
    change_terms(&mut world, windows(1_000, 100, 100));
    world.advance(1_000 + 120 + 300);
    let first = world.curate_queue(
        ChangeTarget::Config {},
        set_book_terms(&book, windows(100, 100, 100)),
    );
    let second = world.curate_queue(
        ChangeTarget::Config {},
        set_book_terms(&book, windows(100, 100, 1_500)),
    );
    world.advance(TIMELOCK);
    let applied_at = world.now();
    world.apply(first).unwrap();
    // Against the first change alone the second fits (100 + 100 + 1,500).
    let err = book_err(world.apply(second).unwrap_err());
    assert!(
        matches!(&err, tab_book::ContractError::InvalidConfig { reason } if reason.contains("changed recently")),
        "{err:?}"
    );
    // Once every dispute from before the first change is out (1,000 + 100 +
    // 100 after it), the second applies.
    let until = applied_at + 1_000 + 100 + 100;
    world.advance(until - world.now() - 1);
    assert!(world.apply(second).is_err());
    world.advance(1);
    world.apply(second).unwrap();
    let config = book_config(&world);
    assert_eq!(
        (
            config.response_window_secs,
            config.escalation_window_secs,
            config.ruling_window_secs
        ),
        (100, 100, 1_500)
    );
    // Terms other than the windows change at once, lock or not.
    change_terms(
        &mut world,
        BookTerms {
            protocol_fee_bps: Some(60),
            ..BookTerms::default()
        },
    );
    assert_eq!(book_config(&world).protocol_fee_bps, 60);
}

/// `set_terms` keeps the book's registry, bond and curation: the registry's
/// own address cannot swap them.
#[test]
fn set_terms_never_moves_the_books_registry_bond_or_curation() {
    use cw_multi_test::Executor;

    let mut world = World::deploy();
    let config = book_config(&world);
    let other = world.account("someone else").to_string();
    let base = book_instantiate(
        config.registry.as_str(),
        config.bond.as_str(),
        &config.curation,
        &config.treasury,
    );
    let swapped = [
        book::InstantiateMsg {
            registry: other.clone(),
            ..base.clone()
        },
        book::InstantiateMsg {
            bond: other.clone(),
            ..base.clone()
        },
        book::InstantiateMsg {
            curation: other.clone(),
            ..base.clone()
        },
    ];
    let (registry, book) = (world.registry.clone(), world.book.clone());
    for terms in swapped {
        let err = world
            .chain
            .app
            .execute_contract(
                registry.clone(),
                book.clone(),
                &book::ExecuteMsg::SetTerms { terms },
                &[],
            )
            .unwrap_err();
        assert!(matches!(
            book_err(err),
            tab_book::ContractError::InvalidConfig { .. }
        ));
    }
    // The same terms with the book's own addresses are accepted.
    world
        .chain
        .app
        .execute_contract(
            registry,
            book,
            &book::ExecuteMsg::SetTerms { terms: base },
            &[],
        )
        .unwrap();
    assert_eq!(book_config(&world), config);
}

/// tab-book's `query`, with a field no registry knows added to its `config`
/// answer: a later book.
fn later_book_query(
    deps: cosmwasm_std::Deps,
    env: cosmwasm_std::Env,
    msg: book::QueryMsg,
) -> cosmwasm_std::StdResult<cosmwasm_std::Binary> {
    let config = matches!(msg, book::QueryMsg::Config {});
    let answer = tab_book::contract::query(deps, env, msg)?;
    if !config {
        return Ok(answer);
    }
    let text = String::from_utf8(answer.to_vec()).unwrap();
    let later = text.replacen('{', r#"{"a_later_term_secs":7,"#, 1);
    Ok(cosmwasm_std::Binary::from(later.into_bytes()))
}

/// The book's stored config.
fn stored_config(world: &World) -> tab_book::state::Config {
    let storage = world.chain.app.contract_storage(&world.book);
    cosmwasm_std::from_json(storage.get(tab_book::state::CONFIG.as_slice()).unwrap()).unwrap()
}

/// A later book that adds a field to its `config` answer still takes a terms
/// change: the registry reads the answer leniently and sends back every term
/// it knows, unchanged but for the change.
#[test]
fn a_later_book_with_a_new_config_field_still_takes_a_terms_change() {
    use cw_multi_test::ContractWrapper;

    #[derive(serde::Deserialize)]
    struct Later {
        a_later_term_secs: u64,
    }

    let mut world = World::deploy();
    let book = world.book.clone();
    let later = world.chain.app.store_code(Box::new(
        ContractWrapper::new(
            tab_book::contract::execute,
            tab_book::contract::instantiate,
            later_book_query,
        )
        .with_migrate(tab_book::contract::migrate)
        .with_reply(tab_book::contract::reply),
    ));
    world.migrate_through_registry(&book, later);
    let read: Later = world.book_query(&book::QueryMsg::Config {});
    assert_eq!(read.a_later_term_secs, 7);
    let before = stored_config(&world);
    assert_ne!(before.protocol_fee_bps, 70);

    let res = change_terms(
        &mut world,
        BookTerms {
            protocol_fee_bps: Some(70),
            ..BookTerms::default()
        },
    );
    assert_eq!(
        attr(one(&res, kind::BOOK_TERMS_SET), key::TERMS),
        "protocol_fee_bps"
    );
    assert_eq!(
        stored_config(&world),
        tab_book::state::Config {
            protocol_fee_bps: 70,
            ..before
        }
    );
}
