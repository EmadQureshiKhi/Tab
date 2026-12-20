//! `record_deliveries`: the service's operator records what it delivered,
//! each item carrying the agent's signed claim.
//!
//! Each item is checked in `RejectCode` order and the first failure skips it
//! with a `tab_delivery_rejected` event; the rest of the batch still applies.
//! Only three things fail the whole message: a sender that is not the
//! operator of an item's existing service, a malformed batch, and an ME ID
//! read that cannot run at all (see [`read_cannot_run`]). An owner's ME ID
//! that the chain answers for with an error or a record that cannot be read
//! skips that person's items with `owner_me_id_unreadable` (24): nothing is
//! charged, and the service may send them again while their claims are fresh.
//!
//! Per execute, each person's ME ID is read once, the registry is asked once
//! per service and denom, and the limit is worked out once per person and
//! denom. The limit is `min(cached limit, tier ceiling from the live read,
//! 95% of the counterparties' free Bond now)`; the cache (a read of up to 512
//! history records) is recomputed here only when the live tier differs from
//! the cached tier, or a counterparty's free Bond has fallen below what the
//! cached growth relied on.

use std::collections::{BTreeMap, BTreeSet};

use cosmwasm_std::{
    to_json_binary, Binary, DepsMut, Env, Event, HexBinary, MessageInfo, Response, Uint128,
};
use me_id::{MeIdCache, MeIdError, Tier};
use tab_types::book::{
    DeliveryItem, DeliveryState, LimitCache, RecordDeliveriesResult, RecordedDelivery,
    RejectedDelivery, MAX_DELIVERIES_PER_BATCH,
};
use tab_types::claim::{claim_digest, Claim, CLAIM_MAX_FUTURE_SECS, REQUEST_HASH_LEN};
use tab_types::codes::RejectCode;
use tab_types::common::{is_valid_denom, is_valid_service_id, is_valid_tool};
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::credit;
use crate::emit::{hex, Ev};
use crate::error::ContractError;
use crate::external::{self, Billing, Service};
use crate::identity::owner_tier;
use crate::owners::allowed;
use crate::state::{
    Config, DeliveryRecord, TabRecord, AGENTS, AGENT_SPENT, AUTHS, CONFIG, DELEGATES, DELIVERIES,
    LIMIT_CACHE, NEXT_TAB_ID, NONCES, OWNERS, PERSON_DISPUTES, PERSON_OPEN, TABS,
};

/// A denom the registry accepts in a query, used only to learn whether a
/// service exists when every item naming it carries an invalid denom.
const EXISTENCE_PROBE_DENOM: &str = "umec";

/// What one execute has learned so far.
struct Meter {
    config: Config,
    now: u64,
    chain_id: String,
    book: String,
    ids: MeIdCache,
    /// DIDs whose owner's ME ID could not be read in this execute.
    unreadable: BTreeSet<String>,
    services: BTreeMap<String, Option<Service>>,
    billing: BTreeMap<(String, String), Billing>,
    /// The limit per person and denom, and a recomputed cache to store once
    /// an item for that person and denom is recorded (never for a rejection).
    limits: BTreeMap<(String, String), (Uint128, Option<LimitCache>)>,
    events: Vec<Event>,
}

pub fn record_deliveries(
    mut deps: DepsMut,
    env: Env,
    info: MessageInfo,
    items: Vec<DeliveryItem>,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    if items.is_empty() || items.len() > MAX_DELIVERIES_PER_BATCH {
        return Err(ContractError::BatchSize {
            got: items.len(),
            max: MAX_DELIVERIES_PER_BATCH,
        });
    }
    let config = CONFIG.load(deps.storage)?;

    // The registry's answers, once per service and denom, with every tool asked for.
    let mut groups: BTreeMap<(String, String), BTreeSet<String>> = BTreeMap::new();
    let mut named: BTreeSet<String> = BTreeSet::new();
    for item in &items {
        if !is_valid_service_id(&item.service_id) {
            continue;
        }
        named.insert(item.service_id.clone());
        if is_valid_denom(&item.denom) {
            let tools = groups
                .entry((item.service_id.clone(), item.denom.clone()))
                .or_default();
            if is_valid_tool(&item.tool) {
                tools.insert(item.tool.clone());
            }
        }
    }
    let mut billing = BTreeMap::new();
    for ((service_id, denom), tools) in &groups {
        let tools: Vec<String> = tools.iter().cloned().collect();
        let answer = external::billing(&deps.querier, &config.registry, service_id, denom, &tools)?;
        billing.insert((service_id.clone(), denom.clone()), answer);
    }

    // The sender must operate every named service that exists.
    let mut services = BTreeMap::new();
    for service_id in named {
        let known = billing
            .iter()
            .find(|((s, _), _)| *s == service_id)
            .map(|(_, b)| b.service.clone());
        let service = match known {
            Some(service) => service,
            None => {
                external::billing(
                    &deps.querier,
                    &config.registry,
                    &service_id,
                    EXISTENCE_PROBE_DENOM,
                    &[],
                )?
                .service
            }
        };
        if let Some(service) = &service {
            if service.operator != info.sender {
                return Err(ContractError::NotOperator { service_id });
            }
        }
        services.insert(service_id, service);
    }
    // At least one item must name a service the sender operates: anyone else
    // could otherwise emit rejection events about any agent.
    if !services.values().any(Option::is_some) {
        return Err(ContractError::NoServiceOperated {});
    }

    let mut meter = Meter {
        config,
        now: env.block.time.seconds(),
        chain_id: env.block.chain_id.clone(),
        book: env.contract.address.to_string(),
        ids: MeIdCache::new(),
        unreadable: BTreeSet::new(),
        services,
        billing,
        limits: BTreeMap::new(),
        events: vec![],
    };
    let mut result = RecordDeliveriesResult {
        recorded: vec![],
        rejected: vec![],
    };
    for (index, item) in items.iter().enumerate() {
        let index = index as u32;
        match meter_one(&mut deps, &mut meter, index, item)? {
            Ok(recorded) => result.recorded.push(recorded),
            Err(code) => {
                meter.events.push(
                    Ev::new(kind::DELIVERY_REJECTED)
                        .a(k::INDEX, index.to_string())
                        .a(k::CODE, code.as_u16().to_string())
                        .a(k::REASON, code.name())
                        .a(k::AGENT, &item.agent)
                        .a(k::SERVICE_ID, &item.service_id)
                        .done(),
                );
                result.rejected.push(RejectedDelivery {
                    index,
                    code: code.as_u16(),
                });
            }
        }
    }
    Ok(Response::new()
        .add_events(meter.events)
        .set_data(to_json_binary(&result)?))
}

/// Whether a failed ME ID read must fail the whole message rather than one
/// person's items: the query could not run at all (a system error, such as
/// the identity path refused after a chain upgrade), so every item of every
/// batch would fail the same way, and failing the message keeps the batch
/// whole for a retry with no item marked as a person's problem. An error the
/// chain answers for one address, or a record that cannot be read exactly,
/// belongs to that person: refusing their items is already closed (nothing
/// recorded or charged, the nonce unused).
fn read_cannot_run(e: &MeIdError) -> bool {
    matches!(e, MeIdError::MeIdQueryFailed { reason } if reason.starts_with("system error"))
}

/// Whether a claim issued at `issued_at` came strictly before a stop at
/// `stopped_at`; a stop with no recorded moment (before 0.6.0) is before every claim.
fn before(issued_at: u64, stopped_at: Option<u64>) -> bool {
    stopped_at.is_some_and(|at| issued_at < at)
}

/// Checks one item in reject-code order and records it if every check passes.
/// The outer error aborts the whole message; the inner one skips this item.
fn meter_one(
    deps: &mut DepsMut,
    m: &mut Meter,
    index: u32,
    item: &DeliveryItem,
) -> Result<Result<RecordedDelivery, RejectCode>, ContractError> {
    use RejectCode::*;
    let now = m.now;

    // 1 to 3: the agent.
    let Ok(agent) = deps.api.addr_validate(&item.agent) else {
        return Ok(Err(AgentUnknown));
    };
    let Some(record) = AGENTS.may_load(deps.storage, &agent)? else {
        return Ok(Err(AgentUnknown));
    };
    // A claim issued before the agent was revoked, or before its owner froze,
    // is still recorded while it is fresh (11): the service served it in good
    // faith. So a revoked key can only add claims dated before its revocation,
    // and only for up to the claim age after it.
    if record.revoked && !before(item.issued_at, record.revoked_at) {
        return Ok(Err(AgentRevoked));
    }
    if now >= record.expiry {
        return Ok(Err(AgentExpired));
    }
    let did = record.did.as_str();

    // 4 to 7: the owner and the person, with one live ME ID read per execute.
    let owner = OWNERS.load(deps.storage, did)?;
    if owner.frozen && !before(item.issued_at, owner.frozen_at) {
        return Ok(Err(OwnerFrozen));
    }
    if m.unreadable.contains(did) {
        return Ok(Err(OwnerMeIdUnreadable));
    }
    let tier = match owner_tier(&mut m.ids, &deps.querier, did, &owner.main) {
        Ok(None) => return Ok(Err(OwnerNoMeId)),
        Ok(Some(Tier::Refused)) => return Ok(Err(OwnerInactive)),
        Ok(Some(tier)) => tier,
        Err(e) if read_cannot_run(&e) => return Err(e.into()),
        Err(_) => {
            m.unreadable.insert(did.to_string());
            return Ok(Err(OwnerMeIdUnreadable));
        }
    };
    if owner.delinquent_tabs > 0 {
        return Ok(Err(PersonDelinquent));
    }

    // 8 to 10: the service and its price now.
    let Some(Some(service)) = m.services.get(&item.service_id).cloned() else {
        return Ok(Err(ServiceUnknown));
    };
    let bill = m
        .billing
        .get(&(item.service_id.clone(), item.denom.clone()))
        .cloned();
    let price = bill
        .as_ref()
        .and_then(|b| b.prices.get(&item.tool).copied().flatten());
    let Some(price) = price else {
        return Ok(Err(PriceUnknown));
    };
    if price != item.expected_unit_price {
        return Ok(Err(PriceChangedMidCall));
    }

    // 11 to 13: the claim is fresh and its nonce is new.
    if now.saturating_sub(item.issued_at) > m.config.claim_max_age_secs {
        return Ok(Err(ClaimStale));
    }
    if item.issued_at.saturating_sub(now) > CLAIM_MAX_FUTURE_SECS {
        return Ok(Err(ClaimFromFuture));
    }
    let nonce_key = (&agent, item.service_id.as_str());
    let last_nonce = NONCES.may_load(deps.storage, nonce_key)?.unwrap_or(0);
    if item.nonce <= last_nonce {
        return Ok(Err(NonceNotIncreasing));
    }

    // 14 and 15: the agent's key, or a live delegate's, signed exactly this claim.
    let signer: Binary = match &item.delegate_pubkey {
        None => record.pubkey.clone(),
        Some(delegate) => match DELEGATES.may_load(deps.storage, (&agent, delegate.as_slice()))? {
            Some(expiry) if now < expiry => delegate.clone(),
            _ => return Ok(Err(DelegateUnknownOrExpired)),
        },
    };
    // A request hash, when the claim carries one, is a 32-byte SHA-256.
    if item
        .request_hash
        .as_ref()
        .is_some_and(|h| h.len() != REQUEST_HASH_LEN)
    {
        return Ok(Err(SignatureInvalid));
    }
    let claim = Claim {
        chain_id: m.chain_id.clone(),
        book: m.book.clone(),
        service_id: item.service_id.clone(),
        agent: agent.to_string(),
        denom: item.denom.clone(),
        tool: item.tool.clone(),
        units: item.units,
        unit_price: price,
        issued_at: item.issued_at,
        nonce: item.nonce,
        request_hash: item.request_hash.clone(),
    };
    let digest = claim_digest(&claim);
    if !matches!(
        deps.api.secp256k1_verify(&digest, &item.signature, &signer),
        Ok(true)
    ) {
        return Ok(Err(SignatureInvalid));
    }

    // An amount that does not fit in 128 bits fits no limit (see `RejectCode::LimitExceeded`).
    let Ok(amount) = Uint128::from(item.units).checked_mul(price) else {
        return Ok(Err(LimitExceeded));
    };

    // 16: the owner's cap for this agent; no cap for the denom means no spending in it.
    let cap = record
        .caps
        .iter()
        .find(|c| c.denom == item.denom)
        .map(|c| c.max_spend)
        .unwrap_or_default();
    let spent_key = (&agent, item.denom.as_str());
    let spent = AGENT_SPENT
        .may_load(deps.storage, spent_key)?
        .unwrap_or_default();
    let spent_after = match spent.checked_add(amount) {
        Ok(after) if after <= cap => after,
        _ => return Ok(Err(CapExceeded)),
    };

    // 17 to 19: the agent's authorisation of this service.
    let auth_key = (&agent, item.service_id.as_str(), item.denom.as_str());
    let Some(mut auth) = AUTHS.may_load(deps.storage, auth_key)? else {
        return Ok(Err(AuthorisationMissing));
    };
    // Defence in depth: a service the person no longer counts as a
    // counterparty bills nothing, so every service with history or an open
    // tab stays in the list (reported as a missing authorisation).
    // An owner who lists an agent's services narrows it at once.
    let listed = credit::counterparties(deps.storage, did, &item.denom)?;
    if !listed.iter().any(|s| *s == item.service_id) || !allowed(&record, &item.service_id) {
        return Ok(Err(AuthorisationMissing));
    }
    if now >= auth.expiry {
        return Ok(Err(AuthorisationExpired));
    }
    auth.spent = match auth.spent.checked_add(amount) {
        Ok(after) if after <= auth.max => after,
        _ => return Ok(Err(AuthorisationExceeded)),
    };

    // 20: prepaid credit first, then the shortfall must fit the limit.
    let tab_key = (did, item.service_id.as_str(), item.denom.as_str());
    let existing = TABS.may_load(deps.storage, tab_key)?;
    let mut tab = existing.clone().unwrap_or_else(|| TabRecord::new(0));
    let from_prepaid = tab.prepaid.min(amount);
    let shortfall = amount - from_prepaid;
    let Ok(cum_total) = tab.cum_total.checked_add(amount) else {
        return Ok(Err(LimitExceeded));
    };
    let cum_prepaid = tab.cum_prepaid.checked_add(from_prepaid)?;
    let person_key = (did, item.denom.as_str());
    let person_open = PERSON_OPEN
        .may_load(deps.storage, person_key)?
        .unwrap_or_default();
    let Ok(person_open_after) = person_open.checked_add(shortfall) else {
        return Ok(Err(LimitExceeded));
    };
    if !shortfall.is_zero() {
        let limit = delivery_limit(deps, m, did, &item.denom, tier)?;
        if person_open_after > limit {
            return Ok(Err(LimitExceeded));
        }
    }

    // 21 and 22: input checks the earlier steps normally catch first.
    if item.units == 0 {
        return Ok(Err(ZeroUnits));
    }
    let Some(bill) = bill else {
        return Ok(Err(DenomNotAccepted));
    };
    if bill.collection.is_none() {
        return Ok(Err(DenomNotAccepted));
    }
    // 23: curation paused the service.
    if bill.paused {
        return Ok(Err(ServicePaused));
    }

    // Every check passed: write the delivery.
    if existing.is_none() {
        let id = NEXT_TAB_ID.load(deps.storage)?;
        NEXT_TAB_ID.save(deps.storage, &(id + 1))?;
        tab.id = id;
    }
    let seq = tab.last_seq + 1;
    let delivery = DeliveryRecord {
        agent: agent.clone(),
        tool: item.tool.clone(),
        units: item.units,
        unit_price: price,
        amount,
        at: now,
        // The book's minimum windows protect people from a service's tiny ones.
        settle_by: now.saturating_add(
            service
                .settlement_window_secs
                .max(m.config.min_settlement_window_secs),
        ),
        dispute_by: now.saturating_add(
            service
                .dispute_window_secs
                .max(m.config.min_dispute_window_secs),
        ),
        claim_hash: HexBinary::from(digest.as_slice()),
        from_prepaid,
        cum_total,
        cum_prepaid,
        state: DeliveryState::Open,
        request_hash: item.request_hash.clone(),
    };
    DELIVERIES.save(deps.storage, (tab.id, seq), &delivery)?;
    tab.last_seq = seq;
    tab.cum_total = cum_total;
    tab.cum_prepaid = cum_prepaid;
    tab.prepaid -= from_prepaid;
    tab.open = tab.open.checked_add(shortfall)?;
    tab.first_delivery_at.get_or_insert(now);
    TABS.save(deps.storage, tab_key, &tab)?;
    PERSON_OPEN.save(deps.storage, person_key, &person_open_after)?;
    AGENT_SPENT.save(deps.storage, spent_key, &spent_after)?;
    AUTHS.save(deps.storage, auth_key, &auth)?;
    NONCES.save(deps.storage, nonce_key, &item.nonce)?;
    let pending = m
        .limits
        .get_mut(&(did.to_string(), item.denom.clone()))
        .and_then(|(_, pending)| pending.take());
    if let Some(cache) = pending {
        LIMIT_CACHE.save(deps.storage, (did, item.denom.as_str()), &cache)?;
        m.events.push(
            Ev::new(kind::LIMIT_REFRESHED)
                .a(k::DID, did)
                .a(k::DENOM, &item.denom)
                .a(k::TIER, credit::tier_name(cache.tier))
                .a(k::LIMIT, cache.value.to_string())
                .done(),
        );
    }
    let mut disputes = PERSON_DISPUTES
        .may_load(deps.storage, person_key)?
        .unwrap_or_default();
    disputes.unsettled = disputes.unsettled.checked_add(amount)?;
    PERSON_DISPUTES.save(deps.storage, person_key, &disputes)?;

    m.events.push(
        Ev::new(kind::DELIVERY_RECORDED)
            .a(k::INDEX, index.to_string())
            .a(k::DID, did)
            .a(k::AGENT, &agent)
            .a(k::SERVICE_ID, &item.service_id)
            .a(k::DENOM, &item.denom)
            .a(k::SEQ, seq.to_string())
            .a(k::TOOL, &item.tool)
            .a(k::UNITS, item.units.to_string())
            .a(k::UNIT_PRICE, price.to_string())
            .a(k::AMOUNT, amount.to_string())
            .a(k::FROM_PREPAID, from_prepaid.to_string())
            .a(k::NONCE, item.nonce.to_string())
            .a(k::CLAIM_HASH, hex(&digest))
            .done(),
    );
    if let Some(hash) = &item.request_hash {
        m.events.push(
            Ev::new(kind::DELIVERY_REQUEST)
                .a(k::DID, did)
                .a(k::SERVICE_ID, &item.service_id)
                .a(k::DENOM, &item.denom)
                .a(k::SEQ, seq.to_string())
                .a(k::REQUEST_HASH, hash.to_hex())
                .done(),
        );
    }
    Ok(Ok(RecordedDelivery {
        index,
        did: did.to_string(),
        service_id: item.service_id.clone(),
        denom: item.denom.clone(),
        seq,
        amount,
        from_prepaid,
    }))
}

/// The credit limit at delivery for a person in a denom, once per execute:
/// `min(cached limit, tier ceiling, 95% of the counterparties' free Bond now)`.
/// The cache is recomputed only when it no longer holds (another tier, or a
/// Bond it relied on has fallen), and stored only once an item for this
/// person and denom is recorded.
fn delivery_limit(
    deps: &mut DepsMut,
    m: &mut Meter,
    did: &str,
    denom: &str,
    tier: Tier,
) -> Result<Uint128, ContractError> {
    let memo_key = (did.to_string(), denom.to_string());
    if let Some((limit, _)) = m.limits.get(&memo_key) {
        return Ok(*limit);
    }
    let ceiling = credit::terms(&m.config, denom, tier).ceiling;
    let mut pending = None;
    let limit = if ceiling.is_zero() {
        Uint128::zero()
    } else {
        let counterparties = credit::counterparties(deps.storage, did, denom)?;
        let free = if counterparties.is_empty() {
            BTreeMap::new()
        } else {
            external::free_bonds(&deps.querier, &m.config.bond, &counterparties, denom)?
        };
        let cached = LIMIT_CACHE.may_load(deps.storage, (did, denom))?;
        let value = match cached {
            Some(cache) if credit::cache_holds(&cache, tier, &free) => cache.value,
            _ => {
                let cache = credit::cache_of(
                    tier,
                    credit::compute(
                        deps.storage,
                        &deps.querier,
                        &m.config,
                        did,
                        denom,
                        tier,
                        &free,
                        m.now,
                    )?,
                    m.now,
                );
                let value = cache.value;
                pending = Some(cache);
                value
            }
        };
        value.min(ceiling).min(credit::bond_cap(&free))
    };
    m.limits.insert(memo_key, (limit, pending));
    Ok(limit)
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::{Binary, ContractResult, SystemError, SystemResult};

    use super::read_cannot_run;

    /// The errors `me_id` gives for each kind of failed read, and which of
    /// them fail the whole message.
    #[test]
    fn only_a_read_that_cannot_run_fails_the_message() {
        let system = me_id::classify(
            "me1main",
            SystemResult::Err(SystemError::UnsupportedRequest {
                kind: "path is not allowed".into(),
            }),
        )
        .unwrap_err();
        assert!(read_cannot_run(&system), "{system}");
        let answered = me_id::classify(
            "me1main",
            SystemResult::Ok(ContractResult::Err("codespace: did, code: 5".into())),
        )
        .unwrap_err();
        assert!(!read_cannot_run(&answered), "{answered}");
        let unreadable = me_id::classify(
            "me1main",
            SystemResult::Ok(ContractResult::Ok(Binary::from(b"{\"info\":{}}"))),
        )
        .unwrap_err();
        assert!(!read_cannot_run(&unreadable), "{unreadable}");
    }
}
