//! Rules at the book's edges: a dispute is always possible on a small tab,
//! no service shortens the book's minimum windows, an owner frees the
//! counterparty slots a stolen key filled, the vault hooks never reach past
//! the financed range, rejection events come only from a service's operator,
//! an agent is added only with its key's consent, a rejected item leaves the
//! limit cache alone, and a contract the registry lists is never paid as a
//! service.

mod common;

use common::doubles::RegistryControl;
use common::*;
use cosmwasm_std::{Binary, HexBinary, Uint128};
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::{ExecuteMsg, QueryMsg};
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};
use tab_types::registry::{CollectionInfo, ServiceInfo, ServiceTier};

fn open_msg(service_id: &str, seq: u64) -> ExecuteMsg {
    ExecuteMsg::OpenDispute {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: HexBinary::from(vec![7u8; 32]),
    }
}

fn remove_msg(service_id: &str) -> ExecuteMsg {
    ExecuteMsg::RemoveCounterparty {
        denom: UMEC.into(),
        service_id: service_id.into(),
    }
}

// ------------------------------------------------------------------ disputes on small tabs

#[test]
fn a_single_charge_can_be_disputed() {
    let (mut t, a) = Book::ready();
    // A compromised key signs one large claim.
    let seq = t.deliver_ok(&a, SERVICE, 100);
    let owner = t.owner_two();
    let res = t.ok_with(&owner, open_msg(SERVICE, seq), &umec(100 * PRICE));
    assert_eq!(attr(one(&res, kind::DISPUTE_OPENED), k::SEQ), "1");
    t.check_invariants();
}

#[test]
fn the_cap_counts_the_persons_charges_across_tabs() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, MEC);
    for _ in 0..9 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.deliver_ok(&a, SERVICE_B, 1);
    let owner = t.owner_two();
    // Two of the person's ten calls: 20%, although 2 of 9 on this tab is more.
    t.ok_with(&owner, open_msg(SERVICE, 1), &umec(PRICE));
    t.ok_with(&owner, open_msg(SERVICE, 2), &umec(PRICE));
    assert_eq!(
        t.err_with(&owner, open_msg(SERVICE, 3), &umec(PRICE)),
        ContractError::DisputeCapExceeded {
            disputed: Uint128::new(3 * PRICE),
            unsettled: Uint128::new(10 * PRICE),
            cap_bps: 2_000
        }
    );
    // A tab with no open dispute may always open one.
    t.ok_with(&owner, open_msg(SERVICE_B, 1), &umec(PRICE));
    t.check_invariants();
}

// ------------------------------------------------------------------ minimum windows

#[test]
fn a_service_cannot_shorten_the_books_windows() {
    let (mut t, a) = Book::ready();
    let operator_b = t.chain.account("operator b");
    let owner_b = t.chain.account("owner b");
    let collection_b = t.chain.account("collection b");
    let now = t.now();
    t.put_service_info(ServiceInfo {
        service_id: SERVICE_B.into(),
        owner: owner_b,
        owner_did: "2612129999998".into(),
        operator: operator_b.clone(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: collection_b,
        }],
        settlement_window_secs: 1,
        dispute_window_secs: 1,
        tier: ServiceTier::Permissionless,
        paused: false,
        registered_at: now,
    });
    t.operators.insert(SERVICE_B.into(), operator_b.clone());
    t.set_price(SERVICE_B, TOOL, UMEC, Some(PRICE));
    t.set_free(SERVICE_B, UMEC, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    assert_eq!(t.deliver(&a, SERVICE, 1), 0);
    let seq = t.deliver_ok(&a, SERVICE_B, 1);
    let d = &t.deliveries(DID_TWO, SERVICE_B)[0];
    assert_eq!(d.settle_by, d.at + SETTLEMENT_WINDOW);
    assert_eq!(d.dispute_by, d.at + DISPUTE_WINDOW);
    t.advance(5);
    // Five seconds on, nothing is overdue and the person still buys from A.
    assert!(matches!(
        t.err(
            &operator_b,
            ExecuteMsg::MarkDelinquent {
                did: DID_TWO.into(),
                service_id: SERVICE_B.into(),
                denom: UMEC.into(),
                seq,
            }
        ),
        ContractError::NotOverdue { .. }
    ));
    assert_eq!(t.deliver(&a, SERVICE, 1), 0);
    // And the owner can still dispute it.
    let owner = t.owner_two();
    t.ok_with(&owner, open_msg(SERVICE_B, seq), &umec(PRICE));
}

#[test]
fn the_minimum_dispute_window_may_not_exceed_the_settlement_one() {
    let mut t = Book::new();
    let code = t
        .chain
        .app
        .store_code(Box::new(cw_multi_test::ContractWrapper::new(
            tab_book::contract::execute,
            tab_book::contract::instantiate,
            tab_book::contract::query,
        )));
    let mut msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    msg.min_dispute_window_secs = msg.min_settlement_window_secs + 1;
    let deployer = t.chain.account("deployer");
    let err = cw_multi_test::Executor::instantiate_contract(
        &mut t.chain.app,
        code,
        deployer,
        &msg,
        &[],
        "book",
        None,
    )
    .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidConfig { .. }
    ));
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(
        (
            config.min_settlement_window_secs,
            config.min_dispute_window_secs
        ),
        (SETTLEMENT_WINDOW, DISPUTE_WINDOW)
    );
}

// ------------------------------------------------------------------ freeing counterparty slots

#[test]
fn an_owner_frees_slots_a_stolen_key_filled_with_junk() {
    let (mut t, a) = Book::ready();
    for i in 0..31 {
        let id = format!("junk.{i:02}");
        t.add_service(&id, ServiceTier::Permissionless, 0);
        t.authorise(&a, &id, 1);
    }
    let owner = t.owner_two();
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    let b = agent("second key");
    t.add_agent(&owner, &b, 100 * MEC);
    t.add_service("good.svc", ServiceTier::Curated, BOND);
    // The stolen key's last claims may land for the claim age after its
    // revocation, so its services stay that long.
    t.advance(CLAIM_MAX_AGE + 1);
    let expiry = t.now() + 1_000;
    let authorise = ExecuteMsg::Authorise {
        service_id: "good.svc".into(),
        denom: UMEC.into(),
        max: Uint128::new(MEC),
        expiry,
    };
    assert!(matches!(
        t.err(&b.addr, authorise.clone()),
        ContractError::TooManyCounterparties { .. }
    ));
    let res = t.ok(&owner, remove_msg("junk.00"));
    let e = one(&res, kind::COUNTERPARTY_REMOVED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::SERVICE_ID), "junk.00");
    assert_eq!(attr(e, k::DENOM), UMEC);
    t.ok(&b.addr, authorise);
}

#[test]
fn a_counterparty_in_use_cannot_be_removed() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(&stranger, remove_msg(SERVICE)),
        ContractError::NotOwner { .. }
    ));
    assert_eq!(
        t.err(&owner, remove_msg("tab.never")),
        ContractError::CounterpartyUnknown {
            service_id: "tab.never".into(),
            denom: UMEC.into()
        }
    );
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    let reason = |t: &mut Book| match t.err(&owner, remove_msg(SERVICE)) {
        ContractError::CounterpartyInUse { reason, .. } => reason,
        other => panic!("{other:?}"),
    };
    assert_eq!(reason(&mut t), "the tab has unsettled deliveries");
    t.ok_with(&owner, open_msg(SERVICE, 1), &umec(PRICE));
    t.advance(10);
    t.settle(&owner, DID_TWO, SERVICE, 5, 4 * PRICE);
    assert_eq!(reason(&mut t), "the tab has open disputes");
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::AcceptDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
        },
    );
    // A live agent still authorises it.
    assert_eq!(reason(&mut t), "an agent still authorises it");
    t.ok(
        &a.addr,
        ExecuteMsg::RevokeAuthorisation {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        },
    );
    // A curated, bonded, on-time settlement counts toward the limit: it stays.
    assert_eq!(
        reason(&mut t),
        "the history holds a settlement that counts toward the limit"
    );
}

#[test]
fn dust_settlements_with_junk_services_do_not_pin_their_slots() {
    let (mut t, a) = Book::ready();
    let attacker = t.chain.account("attacker");
    t.chain.fund(&attacker, 100, UMEC);
    for i in 0..31 {
        let id = format!("junk.{i:02}");
        t.add_service(&id, ServiceTier::Permissionless, 0);
        t.set_price(&id, TOOL, UMEC, Some(1));
        t.authorise(&a, &id, 1);
        let nonce = t.next_nonce(&a, &id);
        let item = t.item(&a, &id, 1, 1, nonce);
        let operator = t.operators[&id].clone();
        let (_, result) = t.record_as(&operator, vec![item]);
        assert!(result.rejected.is_empty(), "{:?}", result.rejected);
        t.advance(1);
        t.settle(&attacker, DID_TWO, &id, 1, 1);
    }
    let owner = t.owner_two();
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    // Uncurated, unbonded dust never counts toward the limit, so it goes.
    // Removal waits the claim age after the revocation.
    t.advance(CLAIM_MAX_AGE + 1);
    let res = t.ok(&owner, remove_msg("junk.00"));
    assert_eq!(
        attr(one(&res, kind::COUNTERPARTY_REMOVED), k::SERVICE_ID),
        "junk.00"
    );
    let b = agent("second key");
    t.add_agent(&owner, &b, 100 * MEC);
    t.add_service("good.svc", ServiceTier::Curated, BOND);
    t.authorise(&b, "good.svc", MEC);
    // The removed service's history no longer makes a counterparty either.
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::RefreshLimit {
            did: DID_TWO.into(),
            denom: UMEC.into(),
        },
    );
    t.check_invariants();
}

#[test]
fn a_live_authorisation_keeps_its_counterparty_and_a_listed_service_alone_bills() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let owner = t.owner_two();
    assert!(matches!(
        t.err(&owner, remove_msg(SERVICE_B)),
        ContractError::CounterpartyInUse { .. }
    ));
    // An expired authorisation no longer holds it.
    let expiry = t.now() + 10;
    t.ok(
        &a.addr,
        ExecuteMsg::Authorise {
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
            max: Uint128::new(MEC),
            expiry,
        },
    );
    t.advance(10);
    t.ok(&owner, remove_msg(SERVICE_B));
    // Defence in depth: a service missing from the list bills nothing, even
    // through an authorisation (here put back under the list's feet).
    {
        let book = t.book.clone();
        let mut storage = t.chain.app.contract_storage_mut(&book);
        tab_book::state::AUTHS
            .save(
                &mut *storage,
                (&a.addr, SERVICE_B, UMEC),
                &tab_book::state::AuthRecord {
                    max: Uint128::new(MEC),
                    spent: Uint128::zero(),
                    expiry: expiry + YEAR,
                },
            )
            .unwrap();
    }
    assert_eq!(
        t.deliver(&a, SERVICE_B, 1),
        RejectCode::AuthorisationMissing.as_u16()
    );
    // Authorising again lists it again, and it bills.
    t.authorise(&a, SERVICE_B, 10 * MEC);
    assert_eq!(t.deliver(&a, SERVICE_B, 1), 0);
    t.check_invariants();
}

/// A revoked agent's claims issued before its revocation are still recorded
/// for up to the claim age after it, so its services stay counterparties
/// that long: removing one waits until no such claim can arrive.
#[test]
fn a_counterparty_stays_for_the_claim_age_after_a_revocation() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let nonce = t.next_nonce(&a, SERVICE_B);
    let served = t.item(&a, SERVICE_B, 1, PRICE, nonce);
    t.advance(5);
    let owner = t.owner_two();
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!(t.owner_record(DID_TWO).last_revoked_at, Some(t.now()));
    t.advance(CLAIM_MAX_AGE - 5);
    assert!(matches!(
        t.err(&owner, remove_msg(SERVICE_B)),
        ContractError::CounterpartyInUse { .. }
    ));
    // The call served before the revocation lands, and is settled.
    let operator = t.operators[SERVICE_B].clone();
    let (_, result) = t.record_as(&operator, vec![served]);
    assert_eq!(result.recorded.len(), 1);
    let seq = result.recorded[0].seq;
    let due = t.due(DID_TWO, SERVICE_B, seq).due.u128();
    t.settle(&owner, DID_TWO, SERVICE_B, seq, due);
    // Once no claim from before the revocation can still be fresh, it can go.
    t.advance(6);
    t.ok(&owner, remove_msg(SERVICE_B));
    t.check_invariants();
}

#[test]
fn migrating_from_0_2_drops_a_pending_vault_stored_without_its_curation() {
    let mut t = Book::new();
    let curation = t.curation.clone();
    let vault = t.vault.to_string();
    t.ok(&curation, ExecuteMsg::SetVault { vault });
    // Rewrite the proposal the way 0.2.0 stored it, without `proposed_by`.
    {
        let book = t.book.clone();
        let mut storage = t.chain.app.contract_storage_mut(&book);
        let stored = String::from_utf8(storage.get(b"pvlt").unwrap()).unwrap();
        let cut = stored.find(",\"proposed_by\"").unwrap();
        storage.set(b"pvlt", format!("{}}}", &stored[..cut]).as_bytes());
        cw2::set_contract_version(&mut *storage, "tab-book", "0.2.0").unwrap();
    }
    assert!(t.query_err(&QueryMsg::Config {}).contains("proposed_by"));
    let deployer = t.chain.account("deployer");
    let book = t.book.clone();
    cw_multi_test::Executor::migrate_contract(
        &mut t.chain.app,
        deployer,
        book,
        &tab_types::common::MigrateMsg {},
        BOOK_CODE,
    )
    .unwrap();
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.pending_vault, None);
    // Curation proposes again and the vault is set as usual.
    t.set_vault();
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.vault, Some(t.vault.clone()));
}

#[test]
fn a_counterparty_holding_prepaid_credit_stays() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    let expiry = t.now() + 30;
    t.ok(
        &a.addr,
        ExecuteMsg::Authorise {
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
            max: Uint128::new(MEC),
            expiry,
        },
    );
    t.deliver_ok(&a, SERVICE_B, 1);
    let owner = t.owner_two();
    // Late, so the settlement never counts toward the limit; a surplus
    // before 0.4.0 left credit on the tab.
    t.advance(SETTLEMENT_WINDOW + 1);
    t.settle(&owner, DID_TWO, SERVICE_B, 1, PRICE);
    t.seed_credit(DID_TWO, SERVICE_B, 2 * PRICE);
    match t.err(&owner, remove_msg(SERVICE_B)) {
        ContractError::CounterpartyInUse { reason, .. } => {
            assert_eq!(reason, "the tab holds prepaid credit")
        }
        other => panic!("{other:?}"),
    }
    // Once the service pays the credit back, the slot frees.
    let operator = t.operators[SERVICE_B].clone();
    t.chain.fund(&operator, 2 * PRICE, UMEC);
    t.ok_with(
        &operator,
        ExecuteMsg::ReturnCredit {
            did: DID_TWO.into(),
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
        },
        &umec(2 * PRICE),
    );
    t.advance(30);
    t.ok(&owner, remove_msg(SERVICE_B));
}

#[test]
fn a_vault_already_listed_by_the_registry_can_be_proposed() {
    let mut t = Book::new();
    let vault = t.vault.clone();
    t.control_registry(RegistryControl::SetTabContracts {
        contracts: vec![vault.to_string()],
    });
    t.set_vault();
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.vault, Some(vault));
}

#[test]
fn another_tab_contract_is_never_the_vault() {
    let mut t = Book::new();
    let curation = t.curation.clone();
    // A contract that names itself tab-rounds, at an address the book does not know.
    let rounds = t.vault.clone();
    {
        let mut storage = t.chain.app.contract_storage_mut(&rounds);
        cw2::set_contract_version(&mut *storage, "tab-rounds", "0.1.0").unwrap();
    }
    assert_eq!(
        t.err(
            &curation,
            ExecuteMsg::SetVault {
                vault: rounds.to_string()
            }
        ),
        ContractError::TabContractDestination {
            address: rounds.to_string()
        }
    );
}

#[test]
fn a_proposal_lapses_when_curation_changes() {
    let mut t = Book::new();
    let curation = t.curation.clone();
    let vault = t.vault.to_string();
    t.ok(
        &curation,
        ExecuteMsg::SetVault {
            vault: vault.clone(),
        },
    );
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.pending_vault.unwrap().proposed_by, curation);
    let successor = t.chain.account("successor curation");
    t.control_registry(RegistryControl::SetCuration {
        curation: successor.to_string(),
    });
    t.advance(VAULT_DELAY);
    let anyone = t.chain.account("anyone");
    assert_eq!(
        t.err(&anyone, ExecuteMsg::AcceptVault {}),
        ContractError::CurationChanged {}
    );
    // The new curation proposes it again and it is accepted.
    t.ok(&successor, ExecuteMsg::SetVault { vault });
    t.advance(VAULT_DELAY);
    t.ok(&anyone, ExecuteMsg::AcceptVault {});
}

#[test]
fn the_minimum_dispute_window_must_be_positive() {
    let mut t = Book::new();
    let code = t
        .chain
        .app
        .store_code(Box::new(cw_multi_test::ContractWrapper::new(
            tab_book::contract::execute,
            tab_book::contract::instantiate,
            tab_book::contract::query,
        )));
    let mut msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    msg.min_dispute_window_secs = 0;
    let deployer = t.chain.account("deployer");
    let err = cw_multi_test::Executor::instantiate_contract(
        &mut t.chain.app,
        code,
        deployer,
        &msg,
        &[],
        "book",
        None,
    )
    .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::InvalidConfig { .. }
    ));
}

// ------------------------------------------------------------------ the vault hooks

#[test]
fn the_vault_hook_never_names_a_seq_past_the_financed_range() {
    let (mut t, a) = Book::ready();
    t.set_vault();
    for _ in 0..3 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.finance(DID_TWO, SERVICE, 1).unwrap();
    let owner = t.owner_two();
    t.settle(&owner, DID_TWO, SERVICE, 3, 3 * PRICE);
    let calls = t.vault_calls();
    assert_eq!(calls[0].hook, "on_settlement");
    assert_eq!(calls[0].through_seq, 1);
    assert_eq!(calls[0].amount.u128(), PRICE);
}

#[test]
fn a_financed_release_uses_its_own_hook() {
    let (mut t, a) = Book::ready();
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.set_vault();
    t.finance(DID_TWO, SERVICE, 5).unwrap();
    let owner = t.owner_two();
    t.ok_with(&owner, open_msg(SERVICE, 3), &umec(PRICE));
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::ContestDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 3,
            reason_hash: HexBinary::from(vec![8u8; 32]),
        },
    );
    t.advance(ESCALATION_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::ResolveExpired {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 3,
        },
    );
    let calls = t.vault_calls();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].hook, "on_dispute_release");
    assert_eq!((calls[0].through_seq, calls[0].amount.u128()), (3, PRICE));
    t.check_invariants();
}

// ------------------------------------------------------------------ rejection events

#[test]
fn nobody_emits_rejection_events_without_operating_a_named_service() {
    let (mut t, a) = Book::ready();
    let stranger = t.chain.account("stranger");
    let mut item = t.item(&a, SERVICE, 1, PRICE, 1);
    item.service_id = "TAB.DEMO.A".into();
    assert_eq!(
        t.err(
            &stranger,
            ExecuteMsg::RecordDeliveries {
                items: vec![item.clone()]
            }
        ),
        ContractError::NoServiceOperated {}
    );
    item.service_id = "tab.nobody".into();
    let operator = t.operator.clone();
    assert_eq!(
        t.err(
            &operator,
            ExecuteMsg::RecordDeliveries { items: vec![item] }
        ),
        ContractError::NoServiceOperated {}
    );
}

// ------------------------------------------------------------------ consent to be an agent

#[derive(serde::Deserialize)]
struct Golden {
    add_agent: Vec<GoldenConsent>,
}

#[derive(serde::Deserialize)]
struct GoldenConsent {
    book: String,
    chain_id: String,
    owner_did: String,
    signature_base64: String,
}

#[test]
fn an_agent_is_added_only_with_its_keys_consent() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    let expiry = t.now() + 3_600;
    let add = |signature: Binary| ExecuteMsg::AddAgent {
        agent: a.addr.to_string(),
        pubkey: a.pubkey.clone(),
        caps: vec![],
        expiry,
        label: String::new(),
        signature,
        services: None,
    };
    let other = agent("someone else");
    for wrong in [
        // Signed by another key.
        consent(&other.key, DID_TWO),
        // The key consented to another person: a squatter cannot reuse it.
        consent(&a.key, DID_TWO_B),
        // Not a signature at all.
        Binary::from(vec![1u8; 63]),
    ] {
        assert_eq!(
            t.err(&owner, add(wrong)),
            ContractError::InvalidAgentSignature {}
        );
    }
    // The published vector for this book, chain and person.
    let golden: Golden = cosmwasm_std::from_json(include_str!(
        "../../../packages/tab-types/golden/claims.json"
    ))
    .unwrap();
    let vector = golden
        .add_agent
        .iter()
        .find(|v| v.book == GOLDEN_BOOK && v.owner_did == DID_TWO)
        .unwrap();
    assert_eq!(vector.chain_id, t.chain.app.block_info().chain_id);
    t.ok(
        &owner,
        add(Binary::from_base64(&vector.signature_base64).unwrap()),
    );
    assert_eq!(t.agent_info(&a.addr).did, DID_TWO);
}

// ------------------------------------------------------------------ the limit cache

#[test]
fn a_rejected_item_leaves_the_limit_cache_alone() {
    let mut t = Book::new();
    let person = t.chain.people.level_one.clone();
    t.register(&person);
    let a = agent(AGENT_SEED);
    t.add_agent(&person, &a, 100 * MEC);
    t.authorise(&a, SERVICE, 100 * MEC);
    t.chain.dids.set_level(&person, 2);
    // Over the 200-call baseline: rejected, so no cache and no refresh event.
    let item = t.item(&a, SERVICE, 201, PRICE, 1);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.rejected[0].code, RejectCode::LimitExceeded.as_u16());
    assert!(events_of(&res, kind::LIMIT_REFRESHED).is_empty());
    assert!(t.credit_limit(DID_ONE).cached.is_none());
    // A recorded item stores it, once, before its delivery event.
    let items = vec![
        t.item(&a, SERVICE, 1, PRICE, 1),
        t.item(&a, SERVICE, 1, PRICE, 2),
    ];
    let (res, result) = t.record(items);
    assert_eq!(result.recorded.len(), 2);
    assert_eq!(events_of(&res, kind::LIMIT_REFRESHED).len(), 1);
    let kinds: Vec<&str> = res
        .events
        .iter()
        .filter(|e| e.ty.starts_with("wasm-tab_"))
        .map(|e| e.ty.as_str())
        .collect();
    assert_eq!(kinds[0], "wasm-tab_limit_refreshed");
    assert_eq!(
        t.credit_limit(DID_ONE).cached.unwrap().value.u128(),
        BASELINE
    );
}

// ------------------------------------------------------------------ listed Tab contracts

#[test]
fn a_contract_the_registry_lists_is_never_paid_as_a_service() {
    let (mut t, a) = Book::ready();
    let listed = t.chain.account("a future tab contract");
    t.control_registry(RegistryControl::SetTabContracts {
        contracts: vec![listed.to_string()],
    });
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![CollectionInfo {
            denom: UMEC.into(),
            address: listed.clone(),
        }],
    });
    let owner = t.owner_two();
    let seq = t.deliver_ok(&a, SERVICE, 2);
    let service_owner = t.service_owner.clone();
    let before = t.balance(&service_owner);
    t.settle(&owner, DID_TWO, SERVICE, seq, 2 * PRICE);
    assert_eq!(t.balance(&listed), 0);
    assert!(t.balance(&service_owner) > before);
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
            address: listed.to_string()
        }
    );
    t.check_invariants();
}
