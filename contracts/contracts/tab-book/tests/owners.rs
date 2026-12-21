//! Instantiation, owners, agents, authorisations and delegates.

mod common;

use common::*;
use cosmwasm_std::{Binary, Uint128};
use cw_multi_test::{ContractWrapper, Executor};
use cw_utils::PaymentError;
use me_id::MeIdError;
use tab_book::contract;
use tab_book::ContractError;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, UMEC};
use tab_types::book::{
    AgentCap, AuthorisationsResponse, DelegatesResponse, ExecuteMsg, InstantiateMsg, QueryMsg,
};
use tab_types::book_terms::MAX_CLAIM_MAX_AGE_SECS;
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};
use tab_types::registry::ServiceTier;

fn cap(denom: &str, max: u128) -> AgentCap {
    AgentCap {
        denom: denom.to_string(),
        max_spend: Uint128::new(max),
    }
}

#[derive(serde::Deserialize)]
struct Golden {
    addresses: Vec<GoldenAddress>,
}

#[derive(serde::Deserialize)]
struct GoldenAddress {
    address: String,
    public_key_hex: String,
}

fn add_msg(a: &Agent, did: &str, caps: Vec<AgentCap>, expiry: u64, label: &str) -> ExecuteMsg {
    ExecuteMsg::AddAgent {
        signature: consent(&a.key, did),
        agent: a.addr.to_string(),
        pubkey: a.pubkey.clone(),
        caps,
        expiry,
        label: label.to_string(),
        services: None,
    }
}

// ------------------------------------------------------------------ instantiate and migrate

type Adjust = Box<dyn FnOnce(&mut InstantiateMsg)>;

fn instantiate_err(t: &mut Book, adjust: impl FnOnce(&mut InstantiateMsg)) -> ContractError {
    let code = t.chain.app.store_code(Box::new(ContractWrapper::new(
        contract::execute,
        contract::instantiate,
        contract::query,
    )));
    let mut msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    adjust(&mut msg);
    let deployer = t.chain.account("deployer");
    contract_err(
        t.chain
            .app
            .instantiate_contract(code, deployer, &msg, &[], "book", None)
            .unwrap_err(),
    )
}

#[test]
fn instantiate_records_config_and_version() {
    let t = Book::new();
    let info = cw2::query_contract_info(&t.chain.app.wrap(), &t.book).unwrap();
    assert_eq!(info.contract, "tab-book");
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    let config: tab_types::book::ConfigResponse = t.query(&QueryMsg::Config {});
    assert_eq!(config.registry, t.registry);
    assert_eq!(config.bond, t.bond);
    assert_eq!(config.curation, t.curation);
    assert_eq!(config.treasury, t.treasury);
    assert_eq!(config.vault, None);
    assert_eq!(config.protocol_fee_bps, FEE_BPS);
    assert_eq!(config.max_open_disputes, 16);
    assert_eq!(config.credit[0].tier_two.baseline.u128(), BASELINE);
}

#[test]
fn instantiate_refuses_bad_configuration() {
    let mut t = Book::new();
    let cases: Vec<Adjust> = vec![
        Box::new(|m| m.protocol_fee_bps = 10_001),
        Box::new(|m| m.dispute_cap_bps = 10_001),
        Box::new(|m| m.claim_max_age_secs = 0),
        Box::new(|m| m.claim_max_age_secs = MAX_CLAIM_MAX_AGE_SECS + 1),
        Box::new(|m| m.response_window_secs = 0),
        Box::new(|m| m.escalation_window_secs = 0),
        Box::new(|m| m.ruling_window_secs = 0),
        Box::new(|m| m.max_open_disputes = 0),
        Box::new(|m| m.max_open_disputes = 65),
        Box::new(|m| m.growth_factor_bps = 10_001),
        Box::new(|m| m.ramp_secs = 31),
        Box::new(|m| m.ramp_secs = 0),
        Box::new(|m| {
            let again = m.credit[0].clone();
            m.credit.push(again);
        }),
        Box::new(|m| m.credit[0].tier_two.baseline = Uint128::new(CEILING + 1)),
    ];
    for adjust in cases {
        assert!(matches!(
            instantiate_err(&mut t, adjust),
            ContractError::InvalidConfig { .. }
        ));
    }
    assert!(matches!(
        instantiate_err(&mut t, |m| m.credit[0].denom = "u".into()),
        ContractError::InvalidDenom { .. }
    ));
    let fee_collector = tab_types::accounts::module_account_canonical("fee_collector");
    let blocked =
        cosmwasm_std::Api::addr_humanize(&tab_testing::MeApi::new(), &fee_collector).unwrap();
    assert!(matches!(
        instantiate_err(&mut t, |m| m.treasury = blocked.to_string()),
        ContractError::BlockedAddress { .. }
    ));
    assert!(matches!(
        instantiate_err(&mut t, |m| m.registry = "me1invalid".into()),
        ContractError::Std(_)
    ));
}

#[test]
fn instantiate_refuses_funds() {
    let mut t = Book::new();
    let code = t.chain.app.store_code(Box::new(ContractWrapper::new(
        contract::execute,
        contract::instantiate,
        contract::query,
    )));
    let msg = instantiate_msg(&t.registry, &t.bond, &t.curation, &t.treasury);
    let rich = t.owner_two();
    let err = t
        .chain
        .app
        .instantiate_contract(code, rich, &msg, &umec(1), "book", None)
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::Payment(PaymentError::NonPayable {})
    );
}

#[test]
fn migrate_keeps_the_version() {
    let mut t = Book::new();
    let deployer = t.chain.account("deployer");
    let book = t.book.clone();
    t.chain
        .app
        .migrate_contract(deployer, book, &tab_types::common::MigrateMsg {}, BOOK_CODE)
        .unwrap();
    let info = cw2::query_contract_info(&t.chain.app.wrap(), &t.book).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}

// ------------------------------------------------------------------ register_owner

#[test]
fn register_owner_at_level_two_and_level_one() {
    let mut t = Book::new();
    let owner = t.owner_two();
    let guardian = t.chain.account("guardian");
    let res = t.ok(
        &owner,
        ExecuteMsg::RegisterOwner {
            guardian: Some(guardian.to_string()),
        },
    );
    let e = one(&res, kind::OWNER_REGISTERED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::OWNER), owner.as_str());
    assert_eq!(attr(e, k::GUARDIAN), guardian.as_str());
    let o = t.owner(DID_TWO);
    assert_eq!(o.main, owner);
    assert_eq!(o.guardian, Some(guardian));
    assert!(!o.frozen);
    assert_eq!(o.registered_at, t.now());
    assert_eq!(o.delinquent_tabs, 0);

    // Level one (verified, no credit) may register too, with no guardian.
    let one_ = t.chain.people.level_one.clone();
    let res = t.register(&one_);
    assert_eq!(attr(one(&res, kind::OWNER_REGISTERED), k::GUARDIAN), "none");
    assert_eq!(t.owner(DID_ONE).main, one_);
}

#[test]
fn register_owner_ignores_the_region() {
    let mut t = Book::new();
    let person = t.chain.people.wrong_region.clone();
    t.register(&person);
    assert_eq!(t.owner("2612120000005").main, person);
}

#[test]
fn register_owner_refuses_people_without_an_eligible_me_id() {
    let mut t = Book::new();
    let people = t.chain.people.clone();
    for (who, expected) in [
        (&people.no_id, "no ME ID"),
        (&people.sub_account, "no ME ID"),
        (&people.inactive, "inactive"),
    ] {
        let err = t.err(who, ExecuteMsg::RegisterOwner { guardian: None });
        match expected {
            "no ME ID" => assert_eq!(
                err,
                ContractError::NoMeId {
                    address: who.to_string()
                }
            ),
            _ => assert_eq!(
                err,
                ContractError::MeIdNotEligible {
                    address: who.to_string()
                }
            ),
        }
    }
    // KYC level 0 reads as tier 0.
    let zero = t.chain.account("kyc-zero");
    t.chain
        .dids
        .found(&zero, DidRecord::active("2612120000077", 0, HOME_REGION));
    assert!(matches!(
        t.err(&zero, ExecuteMsg::RegisterOwner { guardian: None }),
        ContractError::MeIdNotEligible { .. }
    ));
}

#[test]
fn register_owner_aborts_on_a_failed_me_id_read() {
    let mut t = Book::new();
    let who = t.chain.people.query_error.clone();
    let err = t.err(&who, ExecuteMsg::RegisterOwner { guardian: None });
    assert_eq!(
        err,
        ContractError::MeId(MeIdError::MeIdQueryFailed {
            reason: INVALID_ADDRESS_ERROR.to_string()
        })
    );
}

#[test]
fn register_owner_once_per_did_and_per_address() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    assert_eq!(
        t.err(&owner, ExecuteMsg::RegisterOwner { guardian: None }),
        ContractError::OwnerExists {
            did: DID_TWO.to_string()
        }
    );
    // Another address answering with the same DID is the same person.
    let twin = t.chain.account("same-person-new-address");
    t.chain
        .dids
        .found(&twin, DidRecord::active(DID_TWO, 2, HOME_REGION));
    assert_eq!(
        t.err(&twin, ExecuteMsg::RegisterOwner { guardian: None }),
        ContractError::OwnerExists {
            did: DID_TWO.to_string()
        }
    );
}

#[test]
fn register_owner_refuses_an_agent_address_a_self_guardian_and_funds() {
    let (mut t, a) = Book::ready();
    t.chain
        .dids
        .found(&a.addr, DidRecord::active("2612120000088", 2, HOME_REGION));
    assert_eq!(
        t.err(&a.addr, ExecuteMsg::RegisterOwner { guardian: None }),
        ContractError::AddressInUse {
            address: a.addr.to_string()
        }
    );
    let b = t.chain.people.level_two_b.clone();
    assert_eq!(
        t.err(
            &b,
            ExecuteMsg::RegisterOwner {
                guardian: Some(b.to_string())
            }
        ),
        ContractError::GuardianIsOwner {}
    );
    assert!(matches!(
        t.err(
            &b,
            ExecuteMsg::RegisterOwner {
                guardian: Some("me1invalid".into())
            }
        ),
        ContractError::Std(_)
    ));
    assert_eq!(
        t.err_with(&b, ExecuteMsg::RegisterOwner { guardian: None }, &umec(5)),
        ContractError::Payment(PaymentError::NonPayable {})
    );
}

// ------------------------------------------------------------------ set_guardian

#[test]
fn set_guardian_sets_and_clears_without_reading_me_id() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let guardian = t.chain.account("guardian");
    t.chain.dids.reset_reads();
    let res = t.ok(
        &owner,
        ExecuteMsg::SetGuardian {
            guardian: Some(guardian.to_string()),
        },
    );
    assert_eq!(
        attr(one(&res, kind::GUARDIAN_SET), k::GUARDIAN),
        guardian.as_str()
    );
    assert_eq!(t.owner(DID_TWO).guardian, Some(guardian));
    let res = t.ok(&owner, ExecuteMsg::SetGuardian { guardian: None });
    assert_eq!(attr(one(&res, kind::GUARDIAN_SET), k::GUARDIAN), "none");
    assert_eq!(t.owner(DID_TWO).guardian, None);
    assert_eq!(t.chain.dids.reads(), 0);

    assert_eq!(
        t.err(
            &owner,
            ExecuteMsg::SetGuardian {
                guardian: Some(owner.to_string())
            }
        ),
        ContractError::GuardianIsOwner {}
    );
    let stranger = t.chain.account("stranger");
    assert_eq!(
        t.err(&stranger, ExecuteMsg::SetGuardian { guardian: None }),
        ContractError::NotOwner {
            address: stranger.to_string()
        }
    );
}

// ------------------------------------------------------------------ add_agent

#[test]
fn add_agent_derives_the_address_and_records_caps() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    let expiry = t.now() + 3_600;
    t.chain.dids.reset_reads();
    let res = t.ok(
        &owner,
        add_msg(
            &a,
            DID_TWO,
            vec![cap(UMEC, 5 * MEC), cap("uusdt", 7)],
            expiry,
            "research bot",
        ),
    );
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    let e = one(&res, kind::AGENT_ADDED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert_eq!(attr(e, k::LABEL), "research bot");
    assert_eq!(attr(e, k::EXPIRY), expiry.to_string());
    assert_eq!(attr(e, k::CAPS), "umec:500000000,uusdt:7");

    let info = t.agent_info(&a.addr);
    assert_eq!(info.did, DID_TWO);
    assert_eq!(info.pubkey, a.pubkey);
    assert_eq!(info.caps.len(), 2);
    assert_eq!(info.caps[0].spent, Uint128::zero());
    assert!(!info.revoked);
    assert_eq!(info.added_at, t.now());

    // An empty label and no caps are written `none`.
    let b = agent("second agent");
    let res = t.ok(&owner, add_msg(&b, DID_TWO, vec![], expiry, ""));
    let e = one(&res, kind::AGENT_ADDED);
    assert_eq!(attr(e, k::LABEL), "none");
    assert_eq!(attr(e, k::CAPS), "none");
}

#[test]
fn add_agent_matches_the_golden_key_to_address_vectors() {
    let golden: Golden = cosmwasm_std::from_json(include_str!(
        "../../../packages/tab-types/golden/claims.json"
    ))
    .unwrap();
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let expiry = t.now() + 3_600;
    // The vectors' keys: private key 1 (the curve generator) and the two seeds.
    let mut one = [0u8; 32];
    one[31] = 1;
    let keys = [
        k256::ecdsa::SigningKey::from_slice(&one).unwrap(),
        agent(AGENT_SEED).key,
        agent(DELEGATE_SEED).key,
    ];
    for case in golden.addresses {
        let pubkey = Binary::from(
            cosmwasm_std::HexBinary::from_hex(&case.public_key_hex)
                .unwrap()
                .to_vec(),
        );
        let key = keys
            .iter()
            .find(|k| k.verifying_key().to_sec1_bytes().as_ref() == pubkey.as_slice())
            .unwrap();
        t.ok(
            &owner,
            ExecuteMsg::AddAgent {
                agent: case.address,
                pubkey,
                caps: vec![],
                expiry,
                label: String::new(),
                signature: consent(key, DID_TWO),
                services: None,
            },
        );
    }
}

#[test]
fn add_agent_refuses_a_key_that_is_not_the_address() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    let b = agent(DELEGATE_SEED);
    let expiry = t.now() + 3_600;
    let err = t.err(
        &owner,
        ExecuteMsg::AddAgent {
            agent: a.addr.to_string(),
            pubkey: b.pubkey.clone(),
            caps: vec![],
            expiry,
            label: String::new(),
            signature: consent(&b.key, DID_TWO),
            services: None,
        },
    );
    assert_eq!(
        err,
        ContractError::PubkeyMismatch {
            agent: a.addr.to_string(),
            derived: b.addr.to_string()
        }
    );
    for bad in [vec![2u8; 32], vec![4u8; 33], vec![4u8; 65]] {
        assert!(matches!(
            t.err(
                &owner,
                ExecuteMsg::AddAgent {
                    agent: a.addr.to_string(),
                    pubkey: Binary::from(bad),
                    caps: vec![],
                    expiry,
                    label: String::new(),
                    signature: Binary::default(),
                    services: None,
                }
            ),
            ContractError::InvalidPubkey { .. }
        ));
    }
}

#[test]
fn add_agent_validates_its_fields() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    let now = t.now();
    let expiry = now + 3_600;
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], now, "")),
        ContractError::InvalidExpiry { expiry: now, now }
    );
    let nine: Vec<AgentCap> = (0..9).map(|i| cap(&format!("denom{i}"), 1)).collect();
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, nine, expiry, "")),
        ContractError::TooManyCaps { max: 8 }
    );
    assert_eq!(
        t.err(
            &owner,
            add_msg(&a, DID_TWO, vec![cap(UMEC, 1), cap(UMEC, 2)], expiry, "")
        ),
        ContractError::DuplicateCapDenom {
            denom: UMEC.to_string()
        }
    );
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![cap("x", 1)], expiry, "")),
        ContractError::InvalidDenom {
            denom: "x".to_string()
        }
    );
    for label in ["line\nbreak".to_string(), "x".repeat(65)] {
        assert_eq!(
            t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, &label)),
            ContractError::InvalidLabel { max: 64 }
        );
    }
    assert!(matches!(
        t.err(
            &owner,
            ExecuteMsg::AddAgent {
                agent: "me1invalid".into(),
                pubkey: a.pubkey.clone(),
                caps: vec![],
                expiry,
                label: String::new(),
                signature: Binary::default(),
                services: None,
            }
        ),
        ContractError::Std(_)
    ));
}

#[test]
fn add_agent_an_address_is_an_agent_of_one_did_ever() {
    let (mut t, a) = Book::ready();
    let expiry = t.now() + 3_600;
    let owner = t.owner_two();
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::AgentExists {
            agent: a.addr.to_string()
        }
    );
    // Another person cannot claim it, revoked or not.
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!(
        t.err(&other, add_msg(&a, DID_TWO_B, vec![], expiry, "")),
        ContractError::AgentExists {
            agent: a.addr.to_string()
        }
    );
    // An owner's main address cannot become an agent.
    let k = agent("a key that is also an owner");
    t.chain
        .dids
        .found(&k.addr, DidRecord::active("2612120000099", 2, HOME_REGION));
    t.register(&k.addr);
    assert_eq!(
        t.err(&owner, add_msg(&k, DID_TWO, vec![], expiry, "")),
        ContractError::AddressInUse {
            address: k.addr.to_string()
        }
    );
}

#[test]
fn add_agent_needs_a_registered_owner_with_an_eligible_me_id() {
    let mut t = Book::new();
    let owner = t.owner_two();
    let a = agent(AGENT_SEED);
    let expiry = t.now() + 3_600;
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::NotOwner {
            address: owner.to_string()
        }
    );
    t.register(&owner);

    t.chain.dids.deactivate(&owner);
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::MeIdNotEligible {
            address: owner.to_string()
        }
    );
    t.chain.dids.not_found(&owner);
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::NoMeId {
            address: owner.to_string()
        }
    );
    // The main address now holds another DID: not the same person.
    t.chain
        .dids
        .found(&owner, DidRecord::active("2612120000055", 2, HOME_REGION));
    assert_eq!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::NoMeId {
            address: owner.to_string()
        }
    );
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    assert!(matches!(
        t.err(&owner, add_msg(&a, DID_TWO, vec![], expiry, "")),
        ContractError::MeId(_)
    ));
    // Level one may add agents.
    let one_ = t.chain.people.level_one.clone();
    t.register(&one_);
    t.ok(&one_, add_msg(&a, DID_ONE, vec![], expiry, ""));
}

// ------------------------------------------------------------------ update_agent

#[test]
fn update_agent_changes_only_the_given_fields() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let before = t.agent_info(&a.addr);
    let expiry = t.now() + 7_200;
    t.chain.dids.reset_reads();
    let res = t.ok(
        &owner,
        ExecuteMsg::UpdateAgent {
            agent: a.addr.to_string(),
            caps: None,
            expiry: Some(expiry),
            label: None,
            services: None,
        },
    );
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    let e = one(&res, kind::AGENT_UPDATED);
    assert_eq!(attr(e, k::EXPIRY), expiry.to_string());
    assert_eq!(attr(e, k::LABEL), "research bot");
    assert_eq!(attr(e, k::CAPS), "umec:10000000000");
    let after = t.agent_info(&a.addr);
    assert_eq!(after.expiry, expiry);
    assert_eq!(after.caps, before.caps);

    let res = t.ok(
        &owner,
        ExecuteMsg::UpdateAgent {
            agent: a.addr.to_string(),
            caps: Some(vec![cap(UMEC, 3)]),
            expiry: None,
            label: Some(String::new()),
            services: None,
        },
    );
    let e = one(&res, kind::AGENT_UPDATED);
    assert_eq!(attr(e, k::LABEL), "none");
    assert_eq!(attr(e, k::CAPS), "umec:3");
    assert_eq!(t.agent_info(&a.addr).caps[0].max_spend, Uint128::new(3));
}

#[test]
fn update_agent_refusals() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let now = t.now();
    let upd = |expiry: Option<u64>, caps: Option<Vec<AgentCap>>, label: Option<String>| {
        ExecuteMsg::UpdateAgent {
            agent: a.addr.to_string(),
            caps,
            expiry,
            label,
            services: None,
        }
    };
    assert_eq!(
        t.err(&owner, upd(Some(now), None, None)),
        ContractError::InvalidExpiry { expiry: now, now }
    );
    assert_eq!(
        t.err(
            &owner,
            upd(None, Some(vec![cap(UMEC, 1), cap(UMEC, 1)]), None)
        ),
        ContractError::DuplicateCapDenom {
            denom: UMEC.to_string()
        }
    );
    assert_eq!(
        t.err(&owner, upd(None, None, Some("\u{7}".into()))),
        ContractError::InvalidLabel { max: 64 }
    );
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    assert_eq!(
        t.err(&other, upd(None, None, None)),
        ContractError::AgentNotYours {
            agent: a.addr.to_string()
        }
    );
    let stranger_key = agent("never added");
    assert_eq!(
        t.err(
            &owner,
            ExecuteMsg::UpdateAgent {
                agent: stranger_key.addr.to_string(),
                caps: None,
                expiry: None,
                label: None,
                services: None,
            }
        ),
        ContractError::AgentUnknown {
            address: stranger_key.addr.to_string()
        }
    );
    t.chain.dids.deactivate(&owner);
    assert!(matches!(
        t.err(&owner, upd(None, None, None)),
        ContractError::MeIdNotEligible { .. }
    ));
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!(
        t.err(&owner, upd(None, None, None)),
        ContractError::AgentRevoked {
            agent: a.addr.to_string()
        }
    );
}

// ------------------------------------------------------------------ revoke_agent

#[test]
fn revoke_agent_is_instant_final_and_never_reads_me_id() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    // Even with ME ID unreadable, revoking works.
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    t.chain.dids.reset_reads();
    let res = t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!(t.chain.dids.reads(), 0);
    let e = one(&res, kind::AGENT_REVOKED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert!(t.agent_info(&a.addr).revoked);
    assert_eq!(
        t.err(
            &owner,
            ExecuteMsg::RevokeAgent {
                agent: a.addr.to_string()
            }
        ),
        ContractError::AgentRevoked {
            agent: a.addr.to_string()
        }
    );
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    let b = agent("other's agent");
    t.add_agent(&other, &b, MEC);
    assert_eq!(
        t.err(
            &owner,
            ExecuteMsg::RevokeAgent {
                agent: b.addr.to_string()
            }
        ),
        ContractError::AgentNotYours {
            agent: b.addr.to_string()
        }
    );
}

// ------------------------------------------------------------------ freeze and unfreeze

#[test]
fn freeze_by_owner_or_guardian_without_reading_me_id() {
    let mut t = Book::new();
    let owner = t.owner_two();
    let guardian = t.chain.account("guardian");
    t.ok(
        &owner,
        ExecuteMsg::RegisterOwner {
            guardian: Some(guardian.to_string()),
        },
    );
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    t.chain.dids.reset_reads();
    let res = t.ok(
        &guardian,
        ExecuteMsg::Freeze {
            did: Some(DID_TWO.to_string()),
        },
    );
    assert_eq!(t.chain.dids.reads(), 0);
    let e = one(&res, kind::FROZEN);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::BY), guardian.as_str());
    assert!(t.owner(DID_TWO).frozen);
    assert_eq!(
        t.err(
            &guardian,
            ExecuteMsg::Freeze {
                did: Some(DID_TWO.to_string())
            }
        ),
        ContractError::AlreadyFrozen {}
    );

    // The owner freezes with `did: None`.
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    t.ok(&owner, ExecuteMsg::Unfreeze {});
    let res = t.ok(&owner, ExecuteMsg::Freeze { did: None });
    assert_eq!(attr(one(&res, kind::FROZEN), k::BY), owner.as_str());
}

#[test]
fn freeze_refusals() {
    let mut t = Book::new();
    let owner = t.owner_two();
    let guardian = t.chain.account("guardian");
    t.ok(
        &owner,
        ExecuteMsg::RegisterOwner {
            guardian: Some(guardian.to_string()),
        },
    );
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(
            &stranger,
            ExecuteMsg::Freeze {
                did: Some(DID_TWO.to_string())
            }
        ),
        ContractError::Unauthorized { .. }
    ));
    // The guardian is not an owner: `did: None` names nobody.
    assert_eq!(
        t.err(&guardian, ExecuteMsg::Freeze { did: None }),
        ContractError::NotOwner {
            address: guardian.to_string()
        }
    );
    assert_eq!(
        t.err(
            &guardian,
            ExecuteMsg::Freeze {
                did: Some("404".to_string())
            }
        ),
        ContractError::OwnerUnknown {
            did: "404".to_string()
        }
    );
}

#[test]
fn unfreeze_is_the_owners_alone_and_reads_me_id() {
    let mut t = Book::new();
    let owner = t.owner_two();
    let guardian = t.chain.account("guardian");
    t.ok(
        &owner,
        ExecuteMsg::RegisterOwner {
            guardian: Some(guardian.to_string()),
        },
    );
    assert_eq!(
        t.err(&owner, ExecuteMsg::Unfreeze {}),
        ContractError::NotFrozen {}
    );
    t.ok(
        &guardian,
        ExecuteMsg::Freeze {
            did: Some(DID_TWO.to_string()),
        },
    );
    assert_eq!(
        t.err(&guardian, ExecuteMsg::Unfreeze {}),
        ContractError::NotOwner {
            address: guardian.to_string()
        }
    );
    t.chain.dids.deactivate(&owner);
    assert!(matches!(
        t.err(&owner, ExecuteMsg::Unfreeze {}),
        ContractError::MeIdNotEligible { .. }
    ));
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    t.chain.dids.reset_reads();
    let res = t.ok(&owner, ExecuteMsg::Unfreeze {});
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    assert_eq!(attr(one(&res, kind::UNFROZEN), k::DID), DID_TWO);
    assert!(!t.owner(DID_TWO).frozen);
}

// ------------------------------------------------------------------ authorise

#[test]
fn authorise_records_the_authorisation_and_the_counterparty() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    t.add_agent(&owner, &a, MEC);
    let expiry = t.now() + 600;
    t.chain.dids.reset_reads();
    let res = t.ok(
        &a.addr,
        ExecuteMsg::Authorise {
            service_id: SERVICE.to_string(),
            denom: UMEC.to_string(),
            max: Uint128::new(5_000),
            expiry,
        },
    );
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    let e = one(&res, kind::AUTHORISED);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(e, k::DENOM), UMEC);
    assert_eq!(attr(e, k::MAX), "5000");
    assert_eq!(attr(e, k::EXPIRY), expiry.to_string());
    let auths: AuthorisationsResponse = t.query(&QueryMsg::Authorisations {
        agent: a.addr.to_string(),
        start_after: None,
        limit: None,
    });
    assert_eq!(auths.authorisations.len(), 1);
    assert_eq!(auths.authorisations[0].max, Uint128::new(5_000));
    // The service is now a counterparty: the bond cap counts its Bond.
    let limit = t.credit_limit(DID_TWO);
    assert_eq!(limit.computed.u128(), BASELINE);
}

#[test]
fn authorise_again_keeps_what_was_spent() {
    let (mut t, a) = Book::ready();
    let item = t.item(&a, SERVICE, 3, PRICE, 1);
    assert_eq!(t.record_code(item), 0);
    t.authorise(&a, SERVICE, 1_000);
    let auths: AuthorisationsResponse = t.query(&QueryMsg::Authorisations {
        agent: a.addr.to_string(),
        start_after: None,
        limit: None,
    });
    assert_eq!(auths.authorisations[0].spent.u128(), 3 * PRICE);
    assert_eq!(auths.authorisations[0].max.u128(), 1_000);
}

#[test]
fn authorise_refusals() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let now = t.now();
    let auth = |service: &str, denom: &str, expiry: u64| ExecuteMsg::Authorise {
        service_id: service.to_string(),
        denom: denom.to_string(),
        max: Uint128::new(1),
        expiry,
    };
    let later = now + 60;
    assert_eq!(
        t.err(&a.addr, auth("Bad Id", UMEC, later)),
        ContractError::InvalidServiceId {
            service_id: "Bad Id".into()
        }
    );
    assert_eq!(
        t.err(&a.addr, auth(SERVICE, "x", later)),
        ContractError::InvalidDenom { denom: "x".into() }
    );
    assert_eq!(
        t.err(&a.addr, auth("tab.unknown", UMEC, later)),
        ContractError::ServiceUnknown {
            service_id: "tab.unknown".into()
        }
    );
    assert_eq!(
        t.err(&a.addr, auth(SERVICE, "uusdt", later)),
        ContractError::DenomNotAccepted {
            service_id: SERVICE.into(),
            denom: "uusdt".into()
        }
    );
    assert_eq!(
        t.err(&a.addr, auth(SERVICE, UMEC, now)),
        ContractError::InvalidExpiry { expiry: now, now }
    );
    let stranger = t.chain.account("stranger");
    assert_eq!(
        t.err(&stranger, auth(SERVICE, UMEC, later)),
        ContractError::AgentUnknown {
            address: stranger.to_string()
        }
    );
    t.chain.dids.deactivate(&owner);
    assert!(matches!(
        t.err(&a.addr, auth(SERVICE, UMEC, later)),
        ContractError::MeIdNotEligible { .. }
    ));
    t.chain.dids.not_found(&owner);
    assert!(matches!(
        t.err(&a.addr, auth(SERVICE, UMEC, later)),
        ContractError::NoMeId { .. }
    ));
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    assert!(matches!(
        t.err(&a.addr, auth(SERVICE, UMEC, later)),
        ContractError::MeId(_)
    ));
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    t.ok(&owner, ExecuteMsg::Freeze { did: None });
    assert_eq!(
        t.err(&a.addr, auth(SERVICE, UMEC, later)),
        ContractError::OwnerFrozen {}
    );
    t.ok(&owner, ExecuteMsg::Unfreeze {});
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert_eq!(
        t.err(&a.addr, auth(SERVICE, UMEC, later)),
        ContractError::AgentRevoked {
            agent: a.addr.to_string()
        }
    );
    let b = agent("short-lived");
    let expiry = t.now() + 10;
    t.ok(&owner, add_msg(&b, DID_TWO, vec![], expiry, ""));
    t.advance(10);
    let later = t.now() + 60;
    assert_eq!(
        t.err(&b.addr, auth(SERVICE, UMEC, later)),
        ContractError::AgentExpired {
            agent: b.addr.to_string()
        }
    );
}

#[test]
fn authorise_refuses_a_33rd_counterparty() {
    let (mut t, a) = Book::ready();
    // `tab.demo.a` is the first; 31 more fit.
    for i in 0..31 {
        let id = format!("svc-{i:02}");
        t.add_service(&id, ServiceTier::Permissionless, 0);
        t.authorise(&a, &id, 1);
    }
    t.add_service("svc-last", ServiceTier::Permissionless, 0);
    let expiry = t.now() + 60;
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::Authorise {
                service_id: "svc-last".into(),
                denom: UMEC.into(),
                max: Uint128::new(1),
                expiry,
            }
        ),
        ContractError::TooManyCounterparties { max: 32 }
    );
    // Re-authorising an existing counterparty still works.
    t.authorise(&a, "svc-00", 2);
}

// ------------------------------------------------------------------ revoke_authorisation

#[test]
fn revoke_authorisation_ends_it_without_reading_me_id() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    t.chain.dids.reset_reads();
    let res = t.ok(
        &a.addr,
        ExecuteMsg::RevokeAuthorisation {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        },
    );
    assert_eq!(t.chain.dids.reads(), 0);
    let e = one(&res, kind::AUTHORISATION_REVOKED);
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(e, k::DENOM), UMEC);
    let auths: AuthorisationsResponse = t.query(&QueryMsg::Authorisations {
        agent: a.addr.to_string(),
        start_after: None,
        limit: None,
    });
    assert!(auths.authorisations.is_empty());
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::RevokeAuthorisation {
                service_id: SERVICE.into(),
                denom: UMEC.into()
            }
        ),
        ContractError::AuthorisationUnknown {
            service_id: SERVICE.into(),
            denom: UMEC.into()
        }
    );
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(
            &stranger,
            ExecuteMsg::RevokeAuthorisation {
                service_id: SERVICE.into(),
                denom: UMEC.into()
            }
        ),
        ContractError::AgentUnknown { .. }
    ));
}

// ------------------------------------------------------------------ delegates

#[test]
fn set_and_revoke_delegates() {
    let (mut t, a) = Book::ready();
    let d = agent(DELEGATE_SEED);
    let expiry = t.now() + 600;
    t.chain.dids.reset_reads();
    let res = t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: d.pubkey.clone(),
            expiry,
        },
    );
    assert_eq!(t.chain.dids.reads(), 0);
    let e = one(&res, kind::DELEGATE_SET);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert_eq!(
        attr(e, k::DELEGATE),
        cosmwasm_std::HexBinary::from(d.pubkey.as_slice()).to_hex()
    );
    assert_eq!(attr(e, k::EXPIRY), expiry.to_string());
    let list: DelegatesResponse = t.query(&QueryMsg::Delegates {
        agent: a.addr.to_string(),
    });
    assert_eq!(list.delegates.len(), 1);
    assert_eq!(list.delegates[0].pubkey, d.pubkey);
    assert_eq!(list.delegates[0].expiry, expiry);

    let res = t.ok(
        &a.addr,
        ExecuteMsg::RevokeDelegate {
            pubkey: d.pubkey.clone(),
        },
    );
    assert_eq!(
        attr(one(&res, kind::DELEGATE_REVOKED), k::DELEGATE),
        cosmwasm_std::HexBinary::from(d.pubkey.as_slice()).to_hex()
    );
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::RevokeDelegate {
                pubkey: d.pubkey.clone()
            }
        ),
        ContractError::DelegateUnknown {}
    );
}

#[test]
fn set_delegate_limits_and_refusals() {
    let (mut t, a) = Book::ready();
    let now = t.now();
    let keys: Vec<Agent> = (0..9).map(|i| agent(&format!("delegate {i}"))).collect();
    for key in &keys[..7] {
        t.ok(
            &a.addr,
            ExecuteMsg::SetDelegate {
                pubkey: key.pubkey.clone(),
                expiry: now + 600,
            },
        );
    }
    // The eighth expires soon; the ninth is refused while eight live.
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: keys[7].pubkey.clone(),
            expiry: now + 30,
        },
    );
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::SetDelegate {
                pubkey: keys[8].pubkey.clone(),
                expiry: now + 600
            }
        ),
        ContractError::TooManyDelegates { max: 8 }
    );
    // Replacing a live one is fine at eight.
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: keys[0].pubkey.clone(),
            expiry: now + 900,
        },
    );
    // Once the eighth expires, it is dropped and the ninth fits.
    t.advance(30);
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: keys[8].pubkey.clone(),
            expiry: now + 600,
        },
    );
    let list: DelegatesResponse = t.query(&QueryMsg::Delegates {
        agent: a.addr.to_string(),
    });
    assert_eq!(list.delegates.len(), 8);

    let now = t.now();
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::SetDelegate {
                pubkey: keys[1].pubkey.clone(),
                expiry: now
            }
        ),
        ContractError::InvalidExpiry { expiry: now, now }
    );
    assert!(matches!(
        t.err(
            &a.addr,
            ExecuteMsg::SetDelegate {
                pubkey: Binary::from(vec![9u8; 33]),
                expiry: now + 60
            }
        ),
        ContractError::InvalidPubkey { .. }
    ));
    let owner = t.owner_two();
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    assert!(matches!(
        t.err(
            &a.addr,
            ExecuteMsg::SetDelegate {
                pubkey: keys[1].pubkey.clone(),
                expiry: now + 60
            }
        ),
        ContractError::AgentRevoked { .. }
    ));
}

#[test]
fn every_owner_message_refuses_funds() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.chain.fund(&a.addr, MEC, UMEC);
    let msgs = vec![
        (owner.clone(), ExecuteMsg::SetGuardian { guardian: None }),
        (
            owner.clone(),
            ExecuteMsg::RevokeAgent {
                agent: a.addr.to_string(),
            },
        ),
        (owner.clone(), ExecuteMsg::Freeze { did: None }),
        (owner.clone(), ExecuteMsg::Unfreeze {}),
        (
            a.addr.clone(),
            ExecuteMsg::RevokeAuthorisation {
                service_id: SERVICE.into(),
                denom: UMEC.into(),
            },
        ),
        (
            a.addr.clone(),
            ExecuteMsg::RevokeDelegate {
                pubkey: a.pubkey.clone(),
            },
        ),
    ];
    for (sender, msg) in msgs {
        assert_eq!(
            t.err_with(&sender, msg, &umec(1)),
            ContractError::Payment(PaymentError::NonPayable {})
        );
    }
}

// ------------------------------------------------------------------ the services an agent may authorise

fn only(ids: &[&str]) -> Option<Vec<String>> {
    Some(ids.iter().map(|s| s.to_string()).collect())
}

fn update_services(a: &Agent, services: Option<Vec<String>>) -> ExecuteMsg {
    ExecuteMsg::UpdateAgent {
        agent: a.addr.to_string(),
        caps: None,
        expiry: None,
        label: None,
        services,
    }
}

fn agent_services(t: &Book, a: &Agent) -> Option<Vec<String>> {
    let info: tab_types::book::AgentResponse = t.query(&QueryMsg::Agent {
        agent: a.addr.to_string(),
    });
    info.agent.services
}

/// An agent added with a list may authorise only those services, so a
/// stolen key cannot open a tab anywhere else.
#[test]
fn an_agent_with_a_service_list_authorises_only_those() {
    let mut t = Book::new();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    let expiry = t.now() + YEAR;
    let ExecuteMsg::AddAgent {
        signature,
        agent: address,
        pubkey,
        caps,
        label,
        ..
    } = add_msg(&a, DID_TWO, vec![cap(UMEC, MEC)], expiry, "scoped")
    else {
        unreachable!()
    };
    let res = t.ok(
        &owner,
        ExecuteMsg::AddAgent {
            signature,
            agent: address,
            pubkey,
            caps,
            expiry,
            label,
            services: only(&[SERVICE]),
        },
    );
    let e = one(&res, kind::AGENT_SERVICES);
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert_eq!(attr(e, k::SERVICES), SERVICE);
    assert_eq!(agent_services(&t, &a), Some(vec![SERVICE.to_string()]));
    t.authorise(&a, SERVICE, MEC);
    let expiry = t.now() + YEAR;
    assert_eq!(
        t.err(
            &a.addr,
            ExecuteMsg::Authorise {
                service_id: SERVICE_B.into(),
                denom: UMEC.into(),
                max: Uint128::new(MEC),
                expiry,
            },
        ),
        ContractError::ServiceNotAllowed {
            service_id: SERVICE_B.into()
        }
    );
    // An agent added without a list may authorise any service, as before.
    let b = agent("unscoped key");
    let res = t.add_agent(&owner, &b, MEC);
    assert!(res
        .events
        .iter()
        .all(|e| e.ty != format!("wasm-{}", kind::AGENT_SERVICES)));
    assert_eq!(agent_services(&t, &b), None);
    t.authorise(&b, SERVICE_B, MEC);
}

/// `update_agent` keeps, sets or clears the list, and a narrower list stops
/// billing through an authorisation it leaves out at once.
#[test]
fn update_agent_sets_and_clears_the_list_and_a_narrower_list_applies_at_once() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let owner = t.owner_two();
    let res = t.ok(&owner, update_services(&a, only(&[SERVICE])));
    assert_eq!(attr(one(&res, kind::AGENT_SERVICES), k::SERVICES), SERVICE);
    assert_eq!(
        t.deliver(&a, SERVICE_B, 1),
        RejectCode::AuthorisationMissing.as_u16()
    );
    assert_eq!(t.deliver(&a, SERVICE, 1), 0);
    // Left out: the list stays, and no services event.
    let res = t.ok(
        &owner,
        ExecuteMsg::UpdateAgent {
            agent: a.addr.to_string(),
            caps: None,
            expiry: None,
            label: Some("renamed".into()),
            services: None,
        },
    );
    assert!(res
        .events
        .iter()
        .all(|e| e.ty != format!("wasm-{}", kind::AGENT_SERVICES)));
    assert_eq!(agent_services(&t, &a), Some(vec![SERVICE.to_string()]));
    // `["*"]` clears it, and the authorisation bills again.
    let res = t.ok(&owner, update_services(&a, only(&["*"])));
    assert_eq!(attr(one(&res, kind::AGENT_SERVICES), k::SERVICES), "*");
    assert_eq!(agent_services(&t, &a), None);
    assert_eq!(t.deliver(&a, SERVICE_B, 1), 0);
    let res = t.ok(&owner, update_services(&a, only(&[SERVICE, SERVICE_B])));
    assert_eq!(
        attr(one(&res, kind::AGENT_SERVICES), k::SERVICES),
        format!("{SERVICE},{SERVICE_B}")
    );
    t.check_invariants();
}

#[test]
fn a_service_list_names_one_to_32_distinct_valid_ids() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let invalid = ContractError::InvalidServices { max: 32 };
    // An empty list never means any.
    assert_eq!(t.err(&owner, update_services(&a, only(&[]))), invalid);
    assert_eq!(t.err(&owner, update_services(&a, only(&["*", SERVICE]))), {
        ContractError::InvalidServiceId {
            service_id: "*".into(),
        }
    });
    assert_eq!(
        t.err(&owner, update_services(&a, only(&[SERVICE, SERVICE]))),
        invalid
    );
    let many: Vec<String> = (0..33).map(|i| format!("svc.{i:02}")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    assert_eq!(t.err(&owner, update_services(&a, only(&many))), invalid);
    t.ok(&owner, update_services(&a, only(&many[..32])));
    assert_eq!(
        t.err(&owner, update_services(&a, only(&["Not A Service"]))),
        ContractError::InvalidServiceId {
            service_id: "Not A Service".into()
        }
    );
}
