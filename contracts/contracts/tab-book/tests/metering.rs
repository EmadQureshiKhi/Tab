//! `record_deliveries`: signed claims, every reject code in order, the limit
//! at delivery and the golden claim vectors.

mod common;

use common::*;
use cosmwasm_std::{Binary, HexBinary, Uint128};
use cw_utils::PaymentError;
use sha2::{Digest, Sha256};
use tab_book::state::{AGENTS, OWNERS};
use tab_book::ContractError;
use tab_testing::{DidRecord, HOME_REGION, MEC, UMEC};
use tab_types::book::{
    AgentCap, AgentResponse, DeliveryItem, DeliveryState, ExecuteMsg, NonceResponse, QueryMsg,
};
use tab_types::claim::{claim_bytes, Claim};
use tab_types::codes::RejectCode;
use tab_types::events::{key as k, kind};
use tab_types::registry::{CollectionInfo, ServiceTier};

use common::doubles::RegistryControl;

fn code(c: RejectCode) -> u16 {
    c.as_u16()
}

/// An item signed by `a` with every field given.
#[allow(clippy::too_many_arguments)]
fn signed(
    t: &Book,
    a: &Agent,
    service_id: &str,
    denom: &str,
    tool: &str,
    units: u64,
    price: u128,
    issued_at: u64,
    nonce: u64,
) -> DeliveryItem {
    let claim = Claim {
        chain_id: t.chain.app.block_info().chain_id,
        book: t.book.to_string(),
        service_id: service_id.to_string(),
        agent: a.addr.to_string(),
        denom: denom.to_string(),
        tool: tool.to_string(),
        units,
        unit_price: Uint128::new(price),
        issued_at,
        nonce,
        request_hash: None,
    };
    item_from(&claim, sign(&a.key, &claim), None)
}

// ------------------------------------------------------------------ the happy path

#[test]
fn records_a_signed_delivery() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let now = t.now();
    let claim = t.claim(&a, SERVICE, 3, PRICE, now, 7);
    let item = item_from(&claim, sign(&a.key, &claim), None);
    t.chain.dids.reset_reads();
    let (res, result) = t.record(vec![item]);
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    assert!(result.rejected.is_empty());
    assert_eq!(result.recorded.len(), 1);
    let r = &result.recorded[0];
    assert_eq!((r.index, r.did.as_str(), r.seq), (0, DID_TWO, 1));
    assert_eq!(r.amount.u128(), 3 * PRICE);
    assert_eq!(r.from_prepaid, Uint128::zero());

    let digest: [u8; 32] = Sha256::digest(claim_bytes(&claim)).into();
    let digest = HexBinary::from(digest);
    let e = one(&res, kind::DELIVERY_RECORDED);
    assert_eq!(attr(e, k::INDEX), "0");
    assert_eq!(attr(e, k::DID), DID_TWO);
    assert_eq!(attr(e, k::AGENT), a.addr.as_str());
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(e, k::DENOM), UMEC);
    assert_eq!(attr(e, k::SEQ), "1");
    assert_eq!(attr(e, k::TOOL), TOOL);
    assert_eq!(attr(e, k::UNITS), "3");
    assert_eq!(attr(e, k::UNIT_PRICE), PRICE.to_string());
    assert_eq!(attr(e, k::AMOUNT), (3 * PRICE).to_string());
    assert_eq!(attr(e, k::FROM_PREPAID), "0");
    assert_eq!(attr(e, k::NONCE), "7");
    assert_eq!(attr(e, k::CLAIM_HASH), digest.to_hex());
    // The first delivery computed the limit cache (tier differs from none).
    assert_eq!(attr(one(&res, kind::LIMIT_REFRESHED), k::TIER), "credit");

    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!((tab.last_seq, tab.settled_seq), (1, 0));
    assert_eq!(tab.open.u128(), 3 * PRICE);
    assert_eq!(tab.first_delivery_at, Some(now));
    let d = &t.deliveries(DID_TWO, SERVICE)[0];
    assert_eq!(d.agent, a.addr);
    assert_eq!(
        (d.at, d.settle_by, d.dispute_by),
        (now, now + SETTLEMENT_WINDOW, now + DISPUTE_WINDOW)
    );
    assert_eq!(d.claim_hash, digest);
    assert_eq!(d.cum_total.u128(), 3 * PRICE);
    assert_eq!(d.state, DeliveryState::Open);
    assert!(!d.settled);
    assert_eq!(t.agent_info(&a.addr).caps[0].spent.u128(), 3 * PRICE);
    let nonce: NonceResponse = t.query(&QueryMsg::Nonce {
        agent: a.addr.to_string(),
        service_id: SERVICE.to_string(),
    });
    assert_eq!(nonce.nonce, 7);
    assert_eq!(t.headroom(DID_TWO).open.u128(), 3 * PRICE);
    t.check_invariants();
}

#[derive(serde::Deserialize)]
struct Golden {
    claims: Vec<GoldenClaim>,
    request_claims: Vec<GoldenClaim>,
}

#[derive(serde::Deserialize)]
struct GoldenClaim {
    name: String,
    claim: GoldenFields,
    digest_hex: String,
    signature_base64: String,
}

#[derive(serde::Deserialize)]
struct GoldenFields {
    agent: String,
    book: String,
    chain_id: String,
    denom: String,
    issued_at: String,
    nonce: String,
    service_id: String,
    tool: String,
    unit_price: String,
    units: String,
    #[serde(default)]
    request_hash: Option<String>,
}

fn golden_file() -> Golden {
    cosmwasm_std::from_json(include_str!(
        "../../../packages/tab-types/golden/claims.json"
    ))
    .unwrap()
}

fn golden() -> Vec<GoldenClaim> {
    golden_file().claims
}

fn golden_item(g: &GoldenClaim, delegate: Option<Binary>) -> DeliveryItem {
    let c = &g.claim;
    DeliveryItem {
        agent: c.agent.clone(),
        service_id: c.service_id.clone(),
        denom: c.denom.clone(),
        tool: c.tool.clone(),
        units: c.units.parse().unwrap(),
        expected_unit_price: Uint128::new(c.unit_price.parse().unwrap()),
        issued_at: c.issued_at.parse().unwrap(),
        nonce: c.nonce.parse().unwrap(),
        delegate_pubkey: delegate,
        signature: Binary::from_base64(&g.signature_base64).unwrap(),
        request_hash: c
            .request_hash
            .as_ref()
            .map(|h| HexBinary::from_hex(h).unwrap()),
    }
}

/// A claim bound to its request verifies over the v2 digest; the book stores
/// the hash with the delivery and reports it in `tab_delivery_request`.
#[test]
fn golden_request_bound_claims_verify_on_chain_and_keep_their_hash() {
    let claims = golden_file().request_claims;
    let (mut t, a) = Book::ready();
    let first = &claims[0];
    assert_eq!(first.claim.agent, a.addr.as_str());
    let item = golden_item(first, None);
    let hash = item.request_hash.clone().unwrap();
    let (res, result) = t.record(vec![item.clone()]);
    assert_eq!(result.recorded.len(), 1, "{:?}", result.rejected);
    assert_eq!(
        attr(one(&res, kind::DELIVERY_RECORDED), k::CLAIM_HASH),
        first.digest_hex
    );
    let bound = one(&res, kind::DELIVERY_REQUEST);
    assert_eq!(attr(bound, k::DID), DID_TWO);
    assert_eq!(attr(bound, k::SERVICE_ID), SERVICE);
    assert_eq!(attr(bound, k::DENOM), UMEC);
    assert_eq!(attr(bound, k::SEQ), "1");
    assert_eq!(attr(bound, k::REQUEST_HASH), hash.to_hex());
    let d = &t.deliveries(DID_TWO, SERVICE)[0];
    assert_eq!(d.request_hash, Some(hash));
    assert_eq!(d.claim_hash.to_hex(), first.digest_hex);
    // The delegate vector, once the golden delegate key is registered.
    let d = agent(DELEGATE_SEED);
    let expiry = t.now() + 600;
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: d.pubkey.clone(),
            expiry,
        },
    );
    let by_delegate = golden_item(&claims[2], Some(d.pubkey.clone()));
    let (res, result) = t.record(vec![by_delegate]);
    assert_eq!(result.recorded.len(), 1, "{:?}", result.rejected);
    assert_eq!(
        attr(one(&res, kind::DELIVERY_REQUEST), k::REQUEST_HASH),
        claims[2].claim.request_hash.clone().unwrap()
    );
    // A claim without one records no request event and no hash.
    let plain = t.item(&a, SERVICE, 1, PRICE, 10);
    let (res, _) = t.record(vec![plain]);
    assert!(events_of(&res, kind::DELIVERY_REQUEST).is_empty());
    assert_eq!(t.deliveries(DID_TWO, SERVICE)[2].request_hash, None);
    t.check_invariants();
}

/// The signature covers the request hash: a v1 signature with a hash added,
/// a v2 signature with the hash dropped or swapped, and a hash that is not
/// 32 bytes are each refused, and the nonce stays unused.
#[test]
fn a_request_hash_the_agent_did_not_sign_is_refused() {
    let claims = golden_file().request_claims;
    let (mut t, a) = Book::ready();
    let bound = golden_item(&claims[0], None);
    let invalid = code(RejectCode::SignatureInvalid);
    let mut dropped = bound.clone();
    dropped.request_hash = None;
    assert_eq!(t.record_code(dropped), invalid);
    let mut swapped = bound.clone();
    swapped.request_hash = Some(HexBinary::from(vec![7u8; 32]));
    assert_eq!(t.record_code(swapped), invalid);
    let mut short = bound.clone();
    short.request_hash = Some(HexBinary::from(vec![7u8; 31]));
    assert_eq!(t.record_code(short), invalid);
    let mut added = t.item(&a, SERVICE, 1, PRICE, 3);
    added.request_hash = bound.request_hash.clone();
    assert_eq!(t.record_code(added), invalid);
    // A hash of the wrong length is refused even when the agent signed it.
    let mut claim = t.claim(&a, SERVICE, 1, PRICE, t.now(), 4);
    claim.request_hash = Some(HexBinary::from(vec![7u8; 31]));
    let mut odd = item_from(&claim, sign(&a.key, &claim), None);
    odd.request_hash = claim.request_hash.clone();
    assert_eq!(t.record_code(odd), invalid);
    assert_eq!(t.next_nonce(&a, SERVICE), 1);
    assert_eq!(t.record_code(bound), 0);
}

#[test]
fn golden_claims_verify_on_chain_with_their_published_signatures() {
    let claims = golden();
    let by_name = |name: &str| claims.iter().find(|c| c.name == name).unwrap();
    let (mut t, a) = Book::ready();
    let first = by_name("one call on testnet");
    assert_eq!(first.claim.book, t.book.as_str());
    assert_eq!(first.claim.chain_id, t.chain.app.block_info().chain_id);
    assert_eq!(first.claim.agent, a.addr.as_str());
    assert_eq!(first.claim.issued_at, t.now().to_string());

    let (res, result) = t.record(vec![golden_item(first, None)]);
    assert_eq!(result.recorded.len(), 1, "{:?}", result.rejected);
    assert_eq!(
        attr(one(&res, kind::DELIVERY_RECORDED), k::CLAIM_HASH),
        first.digest_hex
    );

    // The delegate vector, once the golden delegate key is registered.
    let d = agent(DELEGATE_SEED);
    let expiry = t.now() + 600;
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: d.pubkey.clone(),
            expiry,
        },
    );
    let by_delegate = by_name("signed by a delegate key");
    let (res, result) = t.record(vec![golden_item(by_delegate, Some(d.pubkey.clone()))]);
    assert_eq!(result.recorded.len(), 1, "{:?}", result.rejected);
    assert_eq!(
        attr(one(&res, kind::DELIVERY_RECORDED), k::CLAIM_HASH),
        by_delegate.digest_hex
    );
    // Claimed as the agent's own key, the delegate's signature is refused.
    let mut wrong = golden_item(by_delegate, None);
    wrong.nonce += 1;
    assert_eq!(t.record_code(wrong), code(RejectCode::SignatureInvalid));

    // At its large price the vector verifies and then meets the cap.
    let large = by_name("many units at a large price");
    t.set_price(SERVICE, TOOL, UMEC, Some(12_345_678_901_234_567_890));
    assert_eq!(
        t.record_code(golden_item(large, None)),
        code(RejectCode::CapExceeded)
    );
    // The largest numbers are a claim from the far future.
    let largest = by_name("largest numbers the types allow");
    t.set_price(SERVICE, TOOL, UMEC, Some(u128::MAX));
    assert_eq!(
        t.record_code(golden_item(largest, None)),
        code(RejectCode::ClaimFromFuture)
    );
}

#[test]
fn units_times_price_that_overflows_is_limit_exceeded() {
    let (mut t, a) = Book::ready();
    t.set_price(SERVICE, TOOL, UMEC, Some(u128::MAX));
    let item = t.item(&a, SERVICE, 2, u128::MAX, 1);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
}

// ------------------------------------------------------------------ who may record

#[test]
fn only_the_operator_records_and_any_other_sender_reverts_everything() {
    let (mut t, a) = Book::ready();
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    let stranger = t.chain.account("stranger");
    assert_eq!(
        t.err(
            &stranger,
            ExecuteMsg::RecordDeliveries {
                items: vec![item.clone()]
            }
        ),
        ContractError::NotOperator {
            service_id: SERVICE.to_string()
        }
    );
    // A batch naming a second service that the sender does not operate fails whole.
    let (op_b, _) = t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, MEC);
    let other = t.item(&a, SERVICE_B, 1, PRICE, 1);
    let operator = t.operator.clone();
    assert_eq!(
        t.err(
            &operator,
            ExecuteMsg::RecordDeliveries {
                items: vec![item.clone(), other.clone()]
            }
        ),
        ContractError::NotOperator {
            service_id: SERVICE_B.to_string()
        }
    );
    // An unknown service is a per-item rejection, not a revert.
    let mut unknown = item.clone();
    unknown.service_id = "tab.nobody".into();
    let mut invalid = item.clone();
    invalid.service_id = String::new();
    let (res, result) = t.record(vec![unknown, item, invalid]);
    assert_eq!(result.recorded.len(), 1);
    assert_eq!(result.recorded[0].index, 1);
    let rejected: Vec<(u32, u16)> = result.rejected.iter().map(|r| (r.index, r.code)).collect();
    assert_eq!(
        rejected,
        vec![
            (0, code(RejectCode::ServiceUnknown)),
            (2, code(RejectCode::ServiceUnknown))
        ]
    );
    let events = events_of(&res, kind::DELIVERY_REJECTED);
    assert_eq!(attr(events[0], k::SERVICE_ID), "tab.nobody");
    assert_eq!(attr(events[0], k::REASON), "service_unknown");
    assert_eq!(attr(events[1], k::SERVICE_ID), "none");
    assert_eq!(attr(events[1], k::INDEX), "2");
    // The other service's own operator records its item.
    let (_, result) = t.record_as(&op_b, vec![other]);
    assert_eq!(result.recorded.len(), 1);
}

#[test]
fn a_service_named_only_with_an_invalid_denom_still_needs_its_operator() {
    let (mut t, a) = Book::ready();
    let mut item = t.item(&a, SERVICE, 1, PRICE, 1);
    item.denom = "x".into();
    let stranger = t.chain.account("stranger");
    assert!(matches!(
        t.err(
            &stranger,
            ExecuteMsg::RecordDeliveries {
                items: vec![item.clone()]
            }
        ),
        ContractError::NotOperator { .. }
    ));
    assert_eq!(t.record_code(item), code(RejectCode::PriceUnknown));
}

#[test]
fn batch_size_and_funds() {
    let (mut t, a) = Book::ready();
    let operator = t.operator.clone();
    assert_eq!(
        t.err(&operator, ExecuteMsg::RecordDeliveries { items: vec![] }),
        ContractError::BatchSize { got: 0, max: 50 }
    );
    let items: Vec<DeliveryItem> = (1..=51).map(|n| t.item(&a, SERVICE, 1, PRICE, n)).collect();
    assert_eq!(
        t.err(
            &operator,
            ExecuteMsg::RecordDeliveries {
                items: items.clone()
            }
        ),
        ContractError::BatchSize { got: 51, max: 50 }
    );
    t.chain.fund(&operator, MEC, UMEC);
    assert_eq!(
        t.err_with(
            &operator,
            ExecuteMsg::RecordDeliveries {
                items: items[..1].to_vec()
            },
            &umec(1)
        ),
        ContractError::Payment(PaymentError::NonPayable {})
    );
    // Fifty fit, each with a strictly higher nonce.
    let (_, result) = t.record(items[..50].to_vec());
    assert_eq!(result.recorded.len(), 50);
    assert_eq!(t.tab(DID_TWO, SERVICE).last_seq, 50);
}

// ------------------------------------------------------------------ ME ID reads

#[test]
fn each_person_is_read_once_per_execute() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    let b = agent("second person's agent");
    t.add_agent(&other, &b, 100 * MEC);
    t.authorise(&b, SERVICE, 100 * MEC);
    let a2 = agent("first person's second agent");
    t.add_agent(&owner, &a2, 100 * MEC);
    t.authorise(&a2, SERVICE, 100 * MEC);
    let items = vec![
        t.item(&a, SERVICE, 1, PRICE, 1),
        t.item(&b, SERVICE, 1, PRICE, 1),
        t.item(&a2, SERVICE, 1, PRICE, 1),
        t.item(&a, SERVICE, 1, PRICE, 2),
        t.item(&b, SERVICE, 1, PRICE, 2),
    ];
    t.chain.dids.reset_reads();
    let (res, result) = t.record(items);
    assert_eq!(result.recorded.len(), 5);
    assert_eq!(t.chain.dids.reads_of(&owner), 1);
    assert_eq!(t.chain.dids.reads_of(&other), 1);
    assert_eq!(t.chain.dids.reads(), 2);
    // One limit computation per person and denom.
    assert_eq!(events_of(&res, kind::LIMIT_REFRESHED).len(), 2);
}

/// One person whose ME ID the chain answers for with an error no longer
/// stops a whole batch: that person's items are refused with code 24 (read
/// once), everyone else's are recorded, and the refused items are recorded
/// once the read works again, their nonces still unused.
#[test]
fn an_unreadable_me_id_refuses_only_that_persons_items() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let other = t.chain.people.level_two_b.clone();
    t.register(&other);
    let b = agent("second person's agent");
    t.add_agent(&other, &b, 100 * MEC);
    t.authorise(&b, SERVICE, 100 * MEC);
    let mine = [
        t.item(&a, SERVICE, 1, PRICE, 1),
        t.item(&a, SERVICE, 1, PRICE, 2),
    ];
    let theirs = t.item(&b, SERVICE, 1, PRICE, 1);
    t.chain.dids.fail(&owner, "codespace: did, code: 5");
    t.chain.dids.reset_reads();
    let (res, result) = t.record(vec![mine[0].clone(), theirs, mine[1].clone()]);
    assert_eq!(result.recorded.len(), 1);
    assert_eq!(result.recorded[0].did, DID_TWO_B);
    let unreadable = RejectCode::OwnerMeIdUnreadable.as_u16();
    assert_eq!(
        result
            .rejected
            .iter()
            .map(|r| (r.index, r.code))
            .collect::<Vec<_>>(),
        vec![(0, unreadable), (2, unreadable)]
    );
    let rejected = events_of(&res, kind::DELIVERY_REJECTED);
    assert_eq!(attr(rejected[0], k::REASON), "owner_me_id_unreadable");
    assert_eq!(t.chain.dids.reads_of(&owner), 1, "read once per execute");
    assert_eq!(t.next_nonce(&a, SERVICE), 1, "the nonces stay unused");
    // A record that cannot be read exactly is the same.
    t.chain.dids.found(
        &owner,
        DidRecord::active(DID_TWO, 2, HOME_REGION).with_kyc_name("KYC_LEVEL_SIX"),
    );
    assert_eq!(t.record_code(mine[0].clone()), unreadable);
    // Once the read works, the same items are recorded.
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    let (_, result) = t.record(mine.to_vec());
    assert_eq!(result.recorded.len(), 2);
    t.check_invariants();
}

// ------------------------------------------------------------------ reject codes 1 to 7

#[test]
fn rejects_unknown_revoked_and_expired_agents() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let stranger = agent("never registered");
    let item = t.item(&stranger, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::AgentUnknown));
    let mut garbage = t.item(&a, SERVICE, 1, PRICE, 1);
    garbage.agent = "not an address".into();
    let (res, result) = t.record(vec![garbage]);
    assert_eq!(result.rejected[0].code, code(RejectCode::AgentUnknown));
    assert_eq!(
        attr(one(&res, kind::DELIVERY_REJECTED), k::AGENT),
        "not an address"
    );

    let short = agent("short-lived agent");
    let expiry = t.now() + 20;
    t.ok(
        &owner,
        ExecuteMsg::AddAgent {
            signature: consent(&short.key, DID_TWO),
            agent: short.addr.to_string(),
            pubkey: short.pubkey.clone(),
            caps: vec![AgentCap {
                denom: UMEC.into(),
                max_spend: Uint128::new(MEC),
            }],
            expiry,
            label: String::new(),
            services: None,
        },
    );
    t.authorise(&short, SERVICE, MEC);
    t.advance(20);
    let item = t.item(&short, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::AgentExpired));

    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    // Revoked comes before stale, wrong price and bad nonce, for a claim
    // issued after the revocation (one issued before it is still recorded
    // while fresh: see `a_claim_issued_before_a_revocation_is_recorded_while_fresh`).
    let revoked_at = t.now();
    t.advance(CLAIM_MAX_AGE + 10);
    let mut item = t.item(&a, SERVICE, 1, PRICE + 1, 0);
    item.issued_at = revoked_at + 1;
    assert_eq!(t.record_code(item), code(RejectCode::AgentRevoked));
}

// ------------------------------------------------------------------ calls served before a stop

/// A call served before its agent was revoked is still recorded while its
/// claim is fresh; one signed at or after the revocation is refused.
#[test]
fn a_claim_issued_before_a_revocation_is_recorded_while_fresh() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let served = t.item(&a, SERVICE, 1, PRICE, 1);
    let late = t.item(&a, SERVICE, 1, PRICE, 2);
    t.advance(10);
    let res = t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    let revoked_at = t.now();
    one(&res, kind::AGENT_REVOKED);
    let info: AgentResponse = t.query(&QueryMsg::Agent {
        agent: a.addr.to_string(),
    });
    assert_eq!(info.agent.revoked_at, Some(revoked_at));
    let at_revocation = t.item(&a, SERVICE, 1, PRICE, 3);
    t.advance(20);
    assert_eq!(t.record_code(served), 0);
    assert_eq!(t.record_code(at_revocation), code(RejectCode::AgentRevoked));
    // Fresh means within the claim age of signing, whenever the revocation was.
    t.advance(CLAIM_MAX_AGE);
    assert_eq!(t.record_code(late), code(RejectCode::ClaimStale));
    t.check_invariants();
}

/// A call served before the owner froze is still recorded while fresh; one
/// signed at or after the freeze is refused, and unfreezing clears the moment.
#[test]
fn a_claim_issued_before_a_freeze_is_recorded_while_fresh() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let served = t.item(&a, SERVICE, 1, PRICE, 1);
    t.advance(10);
    t.ok(&owner, ExecuteMsg::Freeze { did: None });
    let frozen_at = t.now();
    let after = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.owner(DID_TWO).frozen_at, Some(frozen_at));
    t.advance(20);
    assert_eq!(t.record_code(after.clone()), code(RejectCode::OwnerFrozen));
    assert_eq!(t.record_code(served), 0);
    t.ok(&owner, ExecuteMsg::Unfreeze {});
    assert_eq!(t.owner(DID_TWO).frozen_at, None);
    // Frozen again later: the claim signed during the first freeze is now
    // before the second one, and still fresh.
    t.ok(&owner, ExecuteMsg::Freeze { did: None });
    assert_eq!(t.record_code(after), 0);
    t.check_invariants();
}

/// A revocation or freeze stored before 0.6.0 has no moment: every claim is
/// refused, as then.
#[test]
fn a_stop_from_before_0_6_0_refuses_every_claim() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let served = t.item(&a, SERVICE, 1, PRICE, 1);
    t.advance(10);
    t.ok(&owner, ExecuteMsg::Freeze { did: None });
    let book = t.book.clone();
    {
        let mut storage = t.chain.app.contract_storage_mut(&book);
        let mut record = OWNERS.load(&*storage, DID_TWO).unwrap();
        record.frozen_at = None;
        OWNERS.save(&mut *storage, DID_TWO, &record).unwrap();
    }
    assert_eq!(t.record_code(served.clone()), code(RejectCode::OwnerFrozen));
    t.ok(&owner, ExecuteMsg::Unfreeze {});
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    {
        let mut storage = t.chain.app.contract_storage_mut(&book);
        let mut record = AGENTS.load(&*storage, &a.addr).unwrap();
        record.revoked_at = None;
        AGENTS.save(&mut *storage, &a.addr, &record).unwrap();
    }
    assert_eq!(t.record_code(served), code(RejectCode::AgentRevoked));
}

#[test]
fn rejects_a_frozen_owner_and_a_missing_or_inactive_me_id() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.ok(&owner, ExecuteMsg::Freeze { did: None });
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item.clone()), code(RejectCode::OwnerFrozen));
    t.ok(&owner, ExecuteMsg::Unfreeze {});

    t.chain.dids.not_found(&owner);
    assert_eq!(t.record_code(item.clone()), code(RejectCode::OwnerNoMeId));
    t.chain
        .dids
        .found(&owner, DidRecord::active("2612120000066", 2, HOME_REGION));
    assert_eq!(t.record_code(item.clone()), code(RejectCode::OwnerNoMeId));
    t.chain.dids.found(
        &owner,
        DidRecord::active(DID_TWO, 2, HOME_REGION).inactive(),
    );
    assert_eq!(t.record_code(item.clone()), code(RejectCode::OwnerInactive));
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 0, HOME_REGION));
    assert_eq!(t.record_code(item.clone()), code(RejectCode::OwnerInactive));
    // The wrong region does not matter to the book.
    t.chain.dids.found(
        &owner,
        DidRecord::active(DID_TWO, 2, tab_testing::OTHER_REGION),
    );
    assert_eq!(t.record_code(item), 0);
}

// ------------------------------------------------------------------ reject codes 8 to 15

#[test]
fn rejects_unknown_prices_and_a_price_changed_mid_call() {
    let (mut t, a) = Book::ready();
    let now = t.now();
    let item = signed(&t, &a, SERVICE, UMEC, "summarise", 1, PRICE, now, 1);
    assert_eq!(t.record_code(item), code(RejectCode::PriceUnknown));
    let item = signed(&t, &a, SERVICE, UMEC, "Bad Tool", 1, PRICE, now, 1);
    assert_eq!(t.record_code(item), code(RejectCode::PriceUnknown));
    let item = signed(&t, &a, SERVICE, "uusdt", TOOL, 1, PRICE, now, 1);
    assert_eq!(t.record_code(item), code(RejectCode::PriceUnknown));
    let item = signed(&t, &a, SERVICE, UMEC, TOOL, 1, PRICE + 1, now, 1);
    assert_eq!(t.record_code(item), code(RejectCode::PriceChangedMidCall));
}

#[test]
fn price_change_mid_tab_keeps_recorded_deliveries_and_refuses_old_claims() {
    let (mut t, a) = Book::ready();
    let first = t.item(&a, SERVICE, 2, PRICE, 1);
    let signed_before = t.item(&a, SERVICE, 2, PRICE, 2);
    assert_eq!(t.record_code(first), 0);
    // The registry price changes (after its timelock) between serve and record.
    t.set_price(SERVICE, TOOL, UMEC, Some(3 * PRICE));
    assert_eq!(
        t.record_code(signed_before),
        code(RejectCode::PriceChangedMidCall)
    );
    let at_new_price = t.item(&a, SERVICE, 2, 3 * PRICE, 3);
    assert_eq!(t.record_code(at_new_price), 0);
    let deliveries = t.deliveries(DID_TWO, SERVICE);
    assert_eq!(deliveries[0].unit_price.u128(), PRICE);
    assert_eq!(deliveries[0].amount.u128(), 2 * PRICE);
    assert_eq!(deliveries[1].unit_price.u128(), 3 * PRICE);
    assert_eq!(deliveries[1].amount.u128(), 6 * PRICE);
    assert_eq!(t.tab(DID_TWO, SERVICE).open.u128(), 8 * PRICE);
    t.check_invariants();
}

#[test]
fn rejects_stale_and_future_claims_at_the_exact_bounds() {
    let (mut t, a) = Book::ready();
    t.advance(1_000);
    let now = t.now();
    let item = signed(
        &t,
        &a,
        SERVICE,
        UMEC,
        TOOL,
        1,
        PRICE,
        now - CLAIM_MAX_AGE - 1,
        1,
    );
    assert_eq!(t.record_code(item), code(RejectCode::ClaimStale));
    let item = signed(&t, &a, SERVICE, UMEC, TOOL, 1, PRICE, now + 61, 1);
    assert_eq!(t.record_code(item), code(RejectCode::ClaimFromFuture));
    let item = signed(
        &t,
        &a,
        SERVICE,
        UMEC,
        TOOL,
        1,
        PRICE,
        now - CLAIM_MAX_AGE,
        1,
    );
    assert_eq!(t.record_code(item), 0);
    let item = signed(&t, &a, SERVICE, UMEC, TOOL, 1, PRICE, now + 60, 2);
    assert_eq!(t.record_code(item), 0);
}

#[test]
fn a_replayed_claim_is_refused_by_its_nonce() {
    let (mut t, a) = Book::ready();
    let item = t.item(&a, SERVICE, 1, PRICE, 5);
    assert_eq!(t.record_code(item.clone()), 0);
    assert_eq!(t.record_code(item), code(RejectCode::NonceNotIncreasing));
    let lower = t.item(&a, SERVICE, 1, PRICE, 4);
    assert_eq!(t.record_code(lower), code(RejectCode::NonceNotIncreasing));
    // Within one batch too.
    let six = t.item(&a, SERVICE, 1, PRICE, 6);
    let (_, result) = t.record(vec![six.clone(), six]);
    assert_eq!(result.recorded.len(), 1);
    assert_eq!(
        result.rejected[0].code,
        code(RejectCode::NonceNotIncreasing)
    );
    // Nonce zero never passes, and nonces are per service.
    let zero = t.item(&a, SERVICE, 1, PRICE, 0);
    assert_eq!(t.record_code(zero), code(RejectCode::NonceNotIncreasing));
    let (op_b, _) = t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, MEC);
    let other = t.item(&a, SERVICE_B, 1, PRICE, 1);
    let (_, result) = t.record_as(&op_b, vec![other]);
    assert_eq!(result.recorded.len(), 1);
}

#[test]
fn delegates_sign_until_they_expire_or_are_revoked() {
    let (mut t, a) = Book::ready();
    let d = agent(DELEGATE_SEED);
    let expiry = t.now() + 100;
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: d.pubkey.clone(),
            expiry,
        },
    );
    let by_delegate = |t: &Book, nonce: u64| {
        let claim = t.claim(&a, SERVICE, 1, PRICE, t.now(), nonce);
        item_from(&claim, sign(&d.key, &claim), Some(d.pubkey.clone()))
    };
    assert_eq!(t.record_code(by_delegate(&t, 1)), 0);
    // An unknown delegate key.
    let stranger = agent("not a delegate");
    let claim = t.claim(&a, SERVICE, 1, PRICE, t.now(), 2);
    let item = item_from(
        &claim,
        sign(&stranger.key, &claim),
        Some(stranger.pubkey.clone()),
    );
    assert_eq!(
        t.record_code(item),
        code(RejectCode::DelegateUnknownOrExpired)
    );
    // The agent's signature with a delegate named is checked against the delegate.
    let claim = t.claim(&a, SERVICE, 1, PRICE, t.now(), 2);
    let item = item_from(&claim, sign(&a.key, &claim), Some(d.pubkey.clone()));
    assert_eq!(t.record_code(item), code(RejectCode::SignatureInvalid));
    t.advance(100);
    assert_eq!(
        t.record_code(by_delegate(&t, 3)),
        code(RejectCode::DelegateUnknownOrExpired)
    );
    let expiry = t.now() + 100;
    t.ok(
        &a.addr,
        ExecuteMsg::SetDelegate {
            pubkey: d.pubkey.clone(),
            expiry,
        },
    );
    assert_eq!(t.record_code(by_delegate(&t, 4)), 0);
    t.ok(
        &a.addr,
        ExecuteMsg::RevokeDelegate {
            pubkey: d.pubkey.clone(),
        },
    );
    assert_eq!(
        t.record_code(by_delegate(&t, 5)),
        code(RejectCode::DelegateUnknownOrExpired)
    );
}

#[test]
fn rejects_signatures_that_do_not_sign_this_claim() {
    let (mut t, a) = Book::ready();
    let other = agent("someone else");
    let claim = t.claim(&a, SERVICE, 1, PRICE, t.now(), 1);
    let item = item_from(&claim, sign(&other.key, &claim), None);
    assert_eq!(t.record_code(item), code(RejectCode::SignatureInvalid));
    // Tampered units.
    let mut tampered = item_from(&claim, sign(&a.key, &claim), None);
    tampered.units = 2;
    assert_eq!(t.record_code(tampered), code(RejectCode::SignatureInvalid));
    // A malformed signature is a rejection, not an abort.
    let mut short = item_from(&claim, sign(&a.key, &claim), None);
    short.signature = Binary::from(vec![1u8; 63]);
    assert_eq!(t.record_code(short), code(RejectCode::SignatureInvalid));
    // Signed for another book: the binding to this deployment holds.
    let mut elsewhere = claim.clone();
    elsewhere.book = t.registry.to_string();
    let item = item_from(&claim, sign(&a.key, &elsewhere), None);
    assert_eq!(t.record_code(item), code(RejectCode::SignatureInvalid));
    // Signed for another chain.
    let mut chain = claim.clone();
    chain.chain_id = "me-chain".into();
    let item = item_from(&claim, sign(&a.key, &chain), None);
    assert_eq!(t.record_code(item), code(RejectCode::SignatureInvalid));
    // The genuine one still records.
    let item = item_from(&claim, sign(&a.key, &claim), None);
    assert_eq!(t.record_code(item), 0);
}

// ------------------------------------------------------------------ reject codes 16 to 22

#[test]
fn rejects_past_the_cap_and_the_authorisation() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    t.add_agent(&owner, &a, 5 * PRICE);
    t.authorise(&a, SERVICE, 3 * PRICE);
    // Authorisation room comes after the cap in the order.
    let item = t.item(&a, SERVICE, 6, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::CapExceeded));
    let item = t.item(&a, SERVICE, 4, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::AuthorisationExceeded));
    let item = t.item(&a, SERVICE, 3, PRICE, 1);
    assert_eq!(t.record_code(item), 0);
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.record_code(item), code(RejectCode::AuthorisationExceeded));
    t.authorise(&a, SERVICE, 10 * PRICE);
    let item = t.item(&a, SERVICE, 3, PRICE, 3);
    assert_eq!(t.record_code(item), code(RejectCode::CapExceeded));
    let item = t.item(&a, SERVICE, 2, PRICE, 3);
    assert_eq!(t.record_code(item), 0);

    // An agent with no cap in the denom may not spend in it.
    let b = agent("no caps");
    let expiry = t.now() + YEAR;
    t.ok(
        &owner,
        ExecuteMsg::AddAgent {
            signature: consent(&b.key, DID_TWO),
            agent: b.addr.to_string(),
            pubkey: b.pubkey.clone(),
            caps: vec![],
            expiry,
            label: String::new(),
            services: None,
        },
    );
    t.authorise(&b, SERVICE, MEC);
    let item = t.item(&b, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::CapExceeded));
    t.check_invariants();
}

#[test]
fn rejects_a_missing_or_expired_authorisation() {
    let mut t = Book::new();
    let owner = t.owner_two();
    t.register(&owner);
    let a = agent(AGENT_SEED);
    t.add_agent(&owner, &a, MEC);
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::AuthorisationMissing));
    let expiry = t.now() + 30;
    t.ok(
        &a.addr,
        ExecuteMsg::Authorise {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            max: Uint128::new(MEC),
            expiry,
        },
    );
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), 0);
    t.advance(30);
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.record_code(item), code(RejectCode::AuthorisationExpired));
    t.ok(
        &a.addr,
        ExecuteMsg::RevokeAuthorisation {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        },
    );
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.record_code(item), code(RejectCode::AuthorisationMissing));
}

#[test]
fn zero_units_comes_before_an_unaccepted_denom() {
    let (mut t, a) = Book::ready();
    let item = t.item(&a, SERVICE, 0, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::ZeroUnits));
    // A price without a collection address (the real registry refuses this).
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![CollectionInfo {
            denom: "uusdt".into(),
            address: t.collection.clone(),
        }],
    });
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.record_code(item), code(RejectCode::DenomNotAccepted));
    // Zero units still comes first.
    let item = t.item(&a, SERVICE, 0, PRICE, 3);
    assert_eq!(t.record_code(item), code(RejectCode::ZeroUnits));
}

#[test]
fn every_reject_code_carries_its_name() {
    let (mut t, _) = Book::ready();
    let ghost = agent("ghost");
    let item = t.item(&ghost, SERVICE, 1, PRICE, 1);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.rejected[0].index, 0);
    let e = one(&res, kind::DELIVERY_REJECTED);
    assert_eq!(attr(e, k::CODE), "1");
    assert_eq!(attr(e, k::REASON), "agent_unknown");
    assert_eq!(attr(e, k::AGENT), ghost.addr.as_str());
    assert_eq!(attr(e, k::SERVICE_ID), SERVICE);
    for c in RejectCode::ALL {
        assert!(!c.name().is_empty());
    }
}

// ------------------------------------------------------------------ the limit

#[test]
fn the_limit_is_the_baseline_capped_by_bonds_and_open_across_services() {
    let (mut t, a) = Book::ready();
    // Tier-2 baseline 0.2 MEC = 200 calls at 0.001 MEC.
    let item = t.item(&a, SERVICE, 200, PRICE, 1);
    assert_eq!(t.record_code(item), 0);
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    let h = t.headroom(DID_TWO);
    assert_eq!(
        (h.limit.u128(), h.open.u128(), h.headroom.u128()),
        (BASELINE, BASELINE, 0)
    );

    // A second service in the same denom shares the person's limit.
    let (op_b, _) = t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, MEC);
    let item = t.item(&a, SERVICE_B, 1, PRICE, 1);
    let (_, result) = t.record_as(&op_b, vec![item]);
    assert_eq!(result.rejected[0].code, code(RejectCode::LimitExceeded));
}

#[test]
fn the_bond_cap_bounds_credit_at_delivery() {
    let (mut t, a) = Book::ready();
    // 95% of a 0.1 MEC Bond is 95 calls.
    t.set_free(SERVICE, UMEC, 10_000_000);
    let item = t.item(&a, SERVICE, 96, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    let item = t.item(&a, SERVICE, 95, PRICE, 2);
    assert_eq!(t.record_code(item), 0);
    // An unbonded counterparty gives no credit at all.
    t.set_free(SERVICE, UMEC, 0);
    let item = t.item(&a, SERVICE, 1, PRICE, 3);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
}

#[test]
fn tier_one_gets_no_credit_and_an_upgrade_recomputes_the_cache_at_delivery() {
    let mut t = Book::new();
    let person = t.chain.people.level_one.clone();
    t.register(&person);
    let a = agent(AGENT_SEED);
    t.add_agent(&person, &a, MEC);
    t.authorise(&a, SERVICE, MEC);
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    assert!(t.credit_limit(DID_ONE).cached.is_none());

    // The same DID reaches KYC level 2: the next delivery recomputes the cache.
    t.chain.dids.set_level(&person, 2);
    let item = t.item(&a, SERVICE, 1, PRICE, 2);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.recorded.len(), 1);
    let e = one(&res, kind::LIMIT_REFRESHED);
    assert_eq!(attr(e, k::TIER), "credit");
    assert_eq!(attr(e, k::LIMIT), BASELINE.to_string());
    let cached = t.credit_limit(DID_ONE).cached.unwrap();
    assert_eq!(cached.tier, me_id::Tier::Credit);

    // Back to level 1: the live ceiling is zero, whatever the cache says.
    t.chain.dids.set_level(&person, 1);
    let item = t.item(&a, SERVICE, 1, PRICE, 3);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    // An unchanged tier uses the cache without reading history.
    t.chain.dids.set_level(&person, 2);
    let item = t.item(&a, SERVICE, 1, PRICE, 4);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.recorded.len(), 1);
    assert!(events_of(&res, kind::LIMIT_REFRESHED).is_empty());
}

// ------------------------------------------------------------------ revocation and batches

#[test]
fn revoke_between_serve_and_record_rejects_only_that_agents_items() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let b = agent("second agent");
    t.add_agent(&owner, &b, 100 * MEC);
    t.authorise(&b, SERVICE, 100 * MEC);
    let queued = vec![
        t.item(&a, SERVICE, 1, PRICE, 1),
        t.item(&b, SERVICE, 1, PRICE, 1),
        t.item(&a, SERVICE, 1, PRICE, 2),
        t.item(&b, SERVICE, 1, PRICE, 2),
    ];
    t.ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: a.addr.to_string(),
        },
    );
    let (_, result) = t.record(queued);
    let recorded: Vec<u32> = result.recorded.iter().map(|r| r.index).collect();
    assert_eq!(recorded, vec![1, 3]);
    assert!(result
        .rejected
        .iter()
        .all(|r| r.code == code(RejectCode::AgentRevoked)));
    assert_eq!(t.tab(DID_TWO, SERVICE).last_seq, 2);
    t.check_invariants();
}

#[test]
fn a_batch_sees_its_own_earlier_items() {
    let (mut t, a) = Book::ready();
    // 150 + 60 calls pass the 200-call baseline only together.
    let items = vec![
        t.item(&a, SERVICE, 150, PRICE, 1),
        t.item(&a, SERVICE, 60, PRICE, 2),
        t.item(&a, SERVICE, 50, PRICE, 3),
    ];
    let (_, result) = t.record(items);
    assert_eq!(result.recorded.len(), 2);
    assert_eq!(result.recorded[1].seq, 2);
    assert_eq!(result.rejected[0].index, 1);
    assert_eq!(result.rejected[0].code, code(RejectCode::LimitExceeded));
    t.check_invariants();
}

#[test]
fn a_cache_from_another_tier_is_recomputed_at_delivery() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    // A refresh while the person is at level 1 caches the verified tier at zero.
    t.chain.dids.set_level(&owner, 1);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::RefreshLimit {
            did: DID_TWO.into(),
            denom: UMEC.into(),
        },
    );
    let cached = t.credit_limit(DID_TWO).cached.unwrap();
    assert_eq!(
        (cached.tier, cached.value.u128()),
        (me_id::Tier::Verified, 0)
    );
    // Back at level 2, the next delivery recomputes rather than trusting the zero.
    t.chain.dids.set_level(&owner, 2);
    let item = t.item(&a, SERVICE, 1, PRICE, 1);
    let (res, result) = t.record(vec![item]);
    assert_eq!(result.recorded.len(), 1, "{:?}", result.rejected);
    let e = one(&res, kind::LIMIT_REFRESHED);
    assert_eq!(attr(e, k::TIER), "credit");
    assert_eq!(attr(e, k::LIMIT), BASELINE.to_string());
}

#[test]
fn a_batch_with_more_tools_than_one_registry_page() {
    let (mut t, a) = Book::ready();
    let now = t.now();
    let tools: Vec<String> = (0..25).map(|i| format!("tool-{i:02}")).collect();
    for tool in &tools {
        t.set_price(SERVICE, tool, UMEC, Some(PRICE));
    }
    let items: Vec<DeliveryItem> = tools
        .iter()
        .enumerate()
        .map(|(i, tool)| signed(&t, &a, SERVICE, UMEC, tool, 1, PRICE, now, i as u64 + 1))
        .collect();
    let (_, result) = t.record(items);
    assert_eq!(result.recorded.len(), 25, "{:?}", result.rejected);
    let deliveries = t.deliveries(DID_TWO, SERVICE);
    assert_eq!(deliveries[24].tool, "tool-24");
}
