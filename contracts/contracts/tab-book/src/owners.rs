//! Owners, agents, authorisations and delegates.
//!
//! ME ID is read live for `register_owner`, `add_agent`, `update_agent`,
//! `unfreeze` and `authorise`. Revoking, freezing, setting a guardian and
//! managing delegates never read it, so stopping an agent always works.

use cosmwasm_std::{
    Addr, Binary, DepsMut, Empty, Env, MessageInfo, Order, Response, StdResult, Storage, Uint128,
};
use me_id::{Lookup, MeIdCache, Tier};
use tab_types::book::{
    AgentCap, ANY_SERVICE, MAX_AGENT_CAPS, MAX_COUNTERPARTIES, MAX_DELEGATES_PER_AGENT,
    MAX_LIVE_AGENTS,
};
use tab_types::claim::{add_agent_digest, secp256k1_canonical_address};
use tab_types::common::{is_valid_denom, is_valid_service_id, is_valid_text, LABEL_MAX_LEN};
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::credit::{add_counterparty, contributes, counterparties};
use crate::emit::{hex, Ev};
use crate::error::ContractError;
use crate::external;
use crate::identity::require_eligible_owner;
use crate::state::{
    AgentRecord, AuthRecord, OwnerRecord, AGENTS, AGENTS_BY_DID, AUTHS, CONFIG, COUNTERPARTIES,
    DELEGATES, HISTORY, LIVE_AGENTS, OWNERS, OWNER_BY_ADDR, TABS,
};

type Res = Result<Response<MeMsg>, ContractError>;

/// The DID and record of the owner whose main address is `sender`.
pub(crate) fn owner_of(
    storage: &dyn Storage,
    sender: &Addr,
) -> Result<(String, OwnerRecord), ContractError> {
    let did = OWNER_BY_ADDR
        .may_load(storage, sender)?
        .ok_or_else(|| ContractError::NotOwner {
            address: sender.to_string(),
        })?;
    let owner = OWNERS.load(storage, &did)?;
    Ok((did, owner))
}

/// The record of agent `sender`, which must be neither revoked nor expired.
fn live_agent(
    storage: &dyn Storage,
    env: &Env,
    sender: &Addr,
) -> Result<AgentRecord, ContractError> {
    let agent = AGENTS
        .may_load(storage, sender)?
        .ok_or_else(|| ContractError::AgentUnknown {
            address: sender.to_string(),
        })?;
    if agent.revoked {
        return Err(ContractError::AgentRevoked {
            agent: sender.to_string(),
        });
    }
    if env.block.time.seconds() >= agent.expiry {
        return Err(ContractError::AgentExpired {
            agent: sender.to_string(),
        });
    }
    Ok(agent)
}

/// The record of an agent owned by `did`.
fn agent_of(storage: &dyn Storage, did: &str, agent: &Addr) -> Result<AgentRecord, ContractError> {
    let record = AGENTS
        .may_load(storage, agent)?
        .ok_or_else(|| ContractError::AgentUnknown {
            address: agent.to_string(),
        })?;
    if record.did != did {
        return Err(ContractError::AgentNotYours {
            agent: agent.to_string(),
        });
    }
    Ok(record)
}

fn future(env: &Env, expiry: u64) -> Result<(), ContractError> {
    let now = env.block.time.seconds();
    if expiry <= now {
        return Err(ContractError::InvalidExpiry { expiry, now });
    }
    Ok(())
}

fn validate_caps(caps: &[AgentCap]) -> Result<(), ContractError> {
    if caps.len() > MAX_AGENT_CAPS {
        return Err(ContractError::TooManyCaps {
            max: MAX_AGENT_CAPS,
        });
    }
    for (i, cap) in caps.iter().enumerate() {
        if !is_valid_denom(&cap.denom) {
            return Err(ContractError::InvalidDenom {
                denom: cap.denom.clone(),
            });
        }
        if caps[..i].iter().any(|c| c.denom == cap.denom) {
            return Err(ContractError::DuplicateCapDenom {
                denom: cap.denom.clone(),
            });
        }
    }
    Ok(())
}

fn validate_label(label: &str) -> Result<(), ContractError> {
    if !is_valid_text(label, LABEL_MAX_LEN) {
        return Err(ContractError::InvalidLabel { max: LABEL_MAX_LEN });
    }
    Ok(())
}

/// Caps as the events write them: `denom:max_spend`, comma-separated.
fn caps_text(caps: &[AgentCap]) -> String {
    caps.iter()
        .map(|c| format!("{}:{}", c.denom, c.max_spend))
        .collect::<Vec<_>>()
        .join(",")
}

/// The stored list for `services`: `None` for `["*"]` (any), or 1 to 32
/// distinct valid ids.
fn service_list(services: Vec<String>) -> Result<Option<Vec<String>>, ContractError> {
    if services == [ANY_SERVICE] {
        return Ok(None);
    }
    if services.is_empty() || services.len() > MAX_COUNTERPARTIES {
        return Err(ContractError::InvalidServices {
            max: MAX_COUNTERPARTIES,
        });
    }
    for (i, id) in services.iter().enumerate() {
        if !is_valid_service_id(id) {
            return Err(ContractError::InvalidServiceId {
                service_id: id.clone(),
            });
        }
        if services[..i].contains(id) {
            return Err(ContractError::InvalidServices {
                max: MAX_COUNTERPARTIES,
            });
        }
    }
    Ok(Some(services))
}

/// Whether `agent` may authorise, and bill through, `service_id`.
pub(crate) fn allowed(agent: &AgentRecord, service_id: &str) -> bool {
    agent
        .services
        .as_ref()
        .map_or(true, |list| list.iter().any(|s| s == service_id))
}

/// The `tab_agent_services` event for an agent's list.
fn services_event(did: &str, agent: &Addr, services: &Option<Vec<String>>) -> cosmwasm_std::Event {
    Ev::new(kind::AGENT_SERVICES)
        .a(k::DID, did)
        .a(k::AGENT, agent)
        .a(
            k::SERVICES,
            services
                .as_ref()
                .map_or(ANY_SERVICE.to_string(), |l| l.join(",")),
        )
        .done()
}

fn validate_pubkey(pubkey: &[u8]) -> Result<cosmwasm_std::CanonicalAddr, ContractError> {
    secp256k1_canonical_address(pubkey).map_err(|e| ContractError::InvalidPubkey {
        reason: e.to_string(),
    })
}

// ------------------------------------------------------------------ owners

pub fn register_owner(deps: DepsMut, env: Env, info: MessageInfo, guardian: Option<String>) -> Res {
    cw_utils::nonpayable(&info)?;
    let sender = info.sender;
    let id = match me_id::lookup(&deps.querier, sender.as_str())? {
        Lookup::Found(id) => id,
        Lookup::NotFound => {
            return Err(ContractError::NoMeId {
                address: sender.to_string(),
            })
        }
    };
    if id.tier() == Tier::Refused {
        return Err(ContractError::MeIdNotEligible {
            address: sender.to_string(),
        });
    }
    if OWNERS.has(deps.storage, &id.did) {
        return Err(ContractError::OwnerExists { did: id.did });
    }
    if OWNER_BY_ADDR.has(deps.storage, &sender) || AGENTS.has(deps.storage, &sender) {
        return Err(ContractError::AddressInUse {
            address: sender.to_string(),
        });
    }
    let guardian = guardian.map(|g| deps.api.addr_validate(&g)).transpose()?;
    if guardian.as_ref() == Some(&sender) {
        return Err(ContractError::GuardianIsOwner {});
    }
    let owner = OwnerRecord {
        main: sender.clone(),
        guardian: guardian.clone(),
        frozen: false,
        registered_at: env.block.time.seconds(),
        delinquent_tabs: 0,
        frozen_at: None,
        last_revoked_at: None,
    };
    OWNERS.save(deps.storage, &id.did, &owner)?;
    OWNER_BY_ADDR.save(deps.storage, &sender, &id.did)?;
    Ok(Response::new().add_event(
        Ev::new(kind::OWNER_REGISTERED)
            .a(k::DID, &id.did)
            .a(k::OWNER, &sender)
            .a(k::GUARDIAN, guardian.map(String::from).unwrap_or_default())
            .done(),
    ))
}

pub fn set_guardian(deps: DepsMut, info: MessageInfo, guardian: Option<String>) -> Res {
    cw_utils::nonpayable(&info)?;
    let (did, mut owner) = owner_of(deps.storage, &info.sender)?;
    let guardian = guardian.map(|g| deps.api.addr_validate(&g)).transpose()?;
    if guardian.as_ref() == Some(&owner.main) {
        return Err(ContractError::GuardianIsOwner {});
    }
    owner.guardian = guardian.clone();
    OWNERS.save(deps.storage, &did, &owner)?;
    Ok(Response::new().add_event(
        Ev::new(kind::GUARDIAN_SET)
            .a(k::DID, &did)
            .a(k::GUARDIAN, guardian.map(String::from).unwrap_or_default())
            .done(),
    ))
}

/// The fields of `add_agent`.
pub struct NewAgent {
    pub agent: String,
    pub pubkey: Binary,
    pub caps: Vec<AgentCap>,
    pub expiry: u64,
    pub label: String,
    pub signature: Binary,
    pub services: Option<Vec<String>>,
}

/// The changes `update_agent` makes; `None` keeps a field.
pub struct AgentChange {
    pub caps: Option<Vec<AgentCap>>,
    pub expiry: Option<u64>,
    pub label: Option<String>,
    pub services: Option<Vec<String>>,
}

pub fn add_agent(deps: DepsMut, env: Env, info: MessageInfo, new: NewAgent) -> Res {
    cw_utils::nonpayable(&info)?;
    let NewAgent {
        agent,
        pubkey,
        caps,
        expiry,
        label,
        signature,
        services,
    } = new;
    let (did, owner) = owner_of(deps.storage, &info.sender)?;
    let mut cache = MeIdCache::new();
    require_eligible_owner(&mut cache, &deps.querier, &did, &owner.main)?;

    let agent = deps.api.addr_validate(&agent)?;
    let derived = deps.api.addr_humanize(&validate_pubkey(&pubkey)?)?;
    if derived != agent {
        return Err(ContractError::PubkeyMismatch {
            agent: agent.to_string(),
            derived: derived.to_string(),
        });
    }
    // The key's holder consents to being this person's agent on this book.
    let digest = add_agent_digest(&env.block.chain_id, env.contract.address.as_str(), &did);
    if !matches!(
        deps.api.secp256k1_verify(&digest, &signature, &pubkey),
        Ok(true)
    ) {
        return Err(ContractError::InvalidAgentSignature {});
    }
    if AGENTS.has(deps.storage, &agent) {
        return Err(ContractError::AgentExists {
            agent: agent.to_string(),
        });
    }
    if OWNER_BY_ADDR.has(deps.storage, &agent) {
        return Err(ContractError::AddressInUse {
            address: agent.to_string(),
        });
    }
    future(&env, expiry)?;
    validate_caps(&caps)?;
    validate_label(&label)?;
    let named = services.is_some();
    let services = services.map(service_list).transpose()?.flatten();
    let live = LIVE_AGENTS
        .prefix(&did)
        .keys(deps.storage, None, None, Order::Ascending)
        .take(MAX_LIVE_AGENTS)
        .count();
    if live >= MAX_LIVE_AGENTS {
        return Err(ContractError::TooManyAgents {
            max: MAX_LIVE_AGENTS,
        });
    }

    let event = Ev::new(kind::AGENT_ADDED)
        .a(k::DID, &did)
        .a(k::AGENT, &agent)
        .a(k::LABEL, &label)
        .a(k::EXPIRY, expiry.to_string())
        .a(k::CAPS, caps_text(&caps))
        .done();
    let record = AgentRecord {
        did: did.clone(),
        pubkey,
        label,
        caps,
        expiry,
        revoked: false,
        added_at: env.block.time.seconds(),
        revoked_at: None,
        services,
    };
    AGENTS.save(deps.storage, &agent, &record)?;
    AGENTS_BY_DID.save(deps.storage, (&did, &agent), &Empty {})?;
    LIVE_AGENTS.save(deps.storage, (&did, &agent), &Empty {})?;
    let mut res = Response::new().add_event(event);
    if named {
        res = res.add_event(services_event(&did, &agent, &record.services));
    }
    Ok(res)
}

pub fn update_agent(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    agent: String,
    change: AgentChange,
) -> Res {
    let AgentChange {
        caps,
        expiry,
        label,
        services,
    } = change;
    cw_utils::nonpayable(&info)?;
    let (did, owner) = owner_of(deps.storage, &info.sender)?;
    let mut cache = MeIdCache::new();
    require_eligible_owner(&mut cache, &deps.querier, &did, &owner.main)?;
    let agent = deps.api.addr_validate(&agent)?;
    let mut record = agent_of(deps.storage, &did, &agent)?;
    if record.revoked {
        return Err(ContractError::AgentRevoked {
            agent: agent.to_string(),
        });
    }
    if let Some(caps) = caps {
        validate_caps(&caps)?;
        record.caps = caps;
    }
    if let Some(expiry) = expiry {
        future(&env, expiry)?;
        record.expiry = expiry;
    }
    if let Some(label) = label {
        validate_label(&label)?;
        record.label = label;
    }
    let named = services.is_some();
    if let Some(services) = services {
        record.services = service_list(services)?;
    }
    AGENTS.save(deps.storage, &agent, &record)?;
    let mut res = Response::new().add_event(
        Ev::new(kind::AGENT_UPDATED)
            .a(k::DID, &did)
            .a(k::AGENT, &agent)
            .a(k::LABEL, &record.label)
            .a(k::EXPIRY, record.expiry.to_string())
            .a(k::CAPS, caps_text(&record.caps))
            .done(),
    );
    if named {
        res = res.add_event(services_event(&did, &agent, &record.services));
    }
    Ok(res)
}

pub fn revoke_agent(deps: DepsMut, env: Env, info: MessageInfo, agent: String) -> Res {
    cw_utils::nonpayable(&info)?;
    let (did, mut owner) = owner_of(deps.storage, &info.sender)?;
    let agent = deps.api.addr_validate(&agent)?;
    let mut record = agent_of(deps.storage, &did, &agent)?;
    if record.revoked {
        return Err(ContractError::AgentRevoked {
            agent: agent.to_string(),
        });
    }
    let now = env.block.time.seconds();
    record.revoked = true;
    record.revoked_at = Some(now);
    owner.last_revoked_at = Some(now);
    AGENTS.save(deps.storage, &agent, &record)?;
    OWNERS.save(deps.storage, &did, &owner)?;
    LIVE_AGENTS.remove(deps.storage, (&did, &agent));
    Ok(Response::new().add_event(
        Ev::new(kind::AGENT_REVOKED)
            .a(k::DID, &did)
            .a(k::AGENT, &agent)
            .done(),
    ))
}

pub fn freeze(deps: DepsMut, env: Env, info: MessageInfo, did: Option<String>) -> Res {
    cw_utils::nonpayable(&info)?;
    let (did, mut owner) = match did {
        None => owner_of(deps.storage, &info.sender)?,
        Some(did) => {
            let owner = OWNERS
                .may_load(deps.storage, &did)?
                .ok_or_else(|| ContractError::OwnerUnknown { did: did.clone() })?;
            let allowed =
                owner.main == info.sender || owner.guardian.as_ref() == Some(&info.sender);
            if !allowed {
                return Err(ContractError::unauthorized(
                    "only the owner or their guardian may freeze",
                ));
            }
            (did, owner)
        }
    };
    if owner.frozen {
        return Err(ContractError::AlreadyFrozen {});
    }
    owner.frozen = true;
    owner.frozen_at = Some(env.block.time.seconds());
    OWNERS.save(deps.storage, &did, &owner)?;
    Ok(Response::new().add_event(
        Ev::new(kind::FROZEN)
            .a(k::DID, &did)
            .a(k::BY, &info.sender)
            .done(),
    ))
}

pub fn unfreeze(deps: DepsMut, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    let (did, mut owner) = owner_of(deps.storage, &info.sender)?;
    if !owner.frozen {
        return Err(ContractError::NotFrozen {});
    }
    let mut cache = MeIdCache::new();
    require_eligible_owner(&mut cache, &deps.querier, &did, &owner.main)?;
    owner.frozen = false;
    owner.frozen_at = None;
    OWNERS.save(deps.storage, &did, &owner)?;
    Ok(Response::new().add_event(Ev::new(kind::UNFROZEN).a(k::DID, &did).done()))
}

/// Frees a counterparty slot. Only a service with nothing between it and the
/// person in this denom can go: no unsettled delivery, no open dispute, and
/// no settlement record in the history ring (which the limit still counts).
pub fn remove_counterparty(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    denom: String,
    service_id: String,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let (did, owner) = owner_of(deps.storage, &info.sender)?;
    let mut list = counterparties(deps.storage, &did, &denom)?;
    let Some(position) = list.iter().position(|s| *s == service_id) else {
        return Err(ContractError::CounterpartyUnknown { service_id, denom });
    };
    let in_use = |reason: &str| ContractError::CounterpartyInUse {
        service_id: service_id.clone(),
        reason: reason.to_string(),
    };
    if let Some(tab) = TABS.may_load(deps.storage, (&did, &service_id, &denom))? {
        if tab.settled_seq < tab.last_seq {
            return Err(in_use("the tab has unsettled deliveries"));
        }
        if !tab.open_disputes.is_empty() {
            return Err(in_use("the tab has open disputes"));
        }
        if !tab.prepaid.is_zero() {
            return Err(in_use("the tab holds prepaid credit"));
        }
    }
    // No live agent of the person may still be able to bill it (an expired
    // agent never bills again, whatever it authorised). A revoked agent's
    // claims issued before its revocation are still recorded for up to the
    // claim age after it, so removal waits that long after any revocation.
    // Only unrevoked agents are read, at most `MAX_LIVE_AGENTS`.
    let now = env.block.time.seconds();
    let max_age = CONFIG.load(deps.storage)?.claim_max_age_secs;
    if owner
        .last_revoked_at
        .is_some_and(|at| now <= at.saturating_add(max_age))
    {
        return Err(in_use("an agent was revoked within the claim age"));
    }
    let agents: Vec<Addr> = LIVE_AGENTS
        .prefix(&did)
        .keys(deps.storage, None, None, Order::Ascending)
        .collect::<StdResult<_>>()?;
    for agent in agents {
        let record = AGENTS.load(deps.storage, &agent)?;
        if record.revoked || now >= record.expiry {
            continue;
        }
        if let Some(auth) = AUTHS.may_load(deps.storage, (&agent, &service_id, &denom))? {
            if now < auth.expiry {
                return Err(in_use("an agent still authorises it"));
            }
        }
    }
    // Only history that can count toward the limit keeps a service: a record
    // that fails the limit's filter (uncurated, unbonded, late, dust) never
    // contributes, so it cannot make a 33rd counterparty either.
    for record in HISTORY
        .prefix((&did, &denom))
        .range(deps.storage, None, None, Order::Ascending)
    {
        let record = record?.1;
        if record.service_id == service_id && contributes(&record) {
            return Err(in_use(
                "the history holds a settlement that counts toward the limit",
            ));
        }
    }
    list.remove(position);
    COUNTERPARTIES.save(deps.storage, (&did, &denom), &list)?;
    Ok(Response::new().add_event(
        Ev::new(kind::COUNTERPARTY_REMOVED)
            .a(k::DID, &did)
            .a(k::SERVICE_ID, &service_id)
            .a(k::DENOM, &denom)
            .done(),
    ))
}

// ------------------------------------------------------------------ agents

pub fn authorise(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    denom: String,
    max: Uint128,
    expiry: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let agent = info.sender;
    let record = live_agent(deps.storage, &env, &agent)?;
    let owner = OWNERS.load(deps.storage, &record.did)?;
    if owner.frozen {
        return Err(ContractError::OwnerFrozen {});
    }
    let mut cache = MeIdCache::new();
    require_eligible_owner(&mut cache, &deps.querier, &record.did, &owner.main)?;
    if !is_valid_service_id(&service_id) {
        return Err(ContractError::InvalidServiceId { service_id });
    }
    if !allowed(&record, &service_id) {
        return Err(ContractError::ServiceNotAllowed { service_id });
    }
    if !is_valid_denom(&denom) {
        return Err(ContractError::InvalidDenom { denom });
    }
    future(&env, expiry)?;
    let config = CONFIG.load(deps.storage)?;
    let billing = external::billing(&deps.querier, &config.registry, &service_id, &denom, &[])?;
    if billing.service.is_none() {
        return Err(ContractError::ServiceUnknown { service_id });
    }
    if billing.collection.is_none() {
        return Err(ContractError::DenomNotAccepted { service_id, denom });
    }
    if billing.paused {
        return Err(ContractError::ServicePaused { service_id });
    }
    if !add_counterparty(deps.storage, &record.did, &denom, &service_id)? {
        return Err(ContractError::TooManyCounterparties {
            max: MAX_COUNTERPARTIES,
        });
    }
    let key = (&agent, service_id.as_str(), denom.as_str());
    let spent = AUTHS
        .may_load(deps.storage, key)?
        .map(|a| a.spent)
        .unwrap_or_default();
    AUTHS.save(deps.storage, key, &AuthRecord { max, spent, expiry })?;
    Ok(Response::new().add_event(
        Ev::new(kind::AUTHORISED)
            .a(k::DID, &record.did)
            .a(k::AGENT, &agent)
            .a(k::SERVICE_ID, &service_id)
            .a(k::DENOM, &denom)
            .a(k::MAX, max.to_string())
            .a(k::EXPIRY, expiry.to_string())
            .done(),
    ))
}

pub fn revoke_authorisation(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    denom: String,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let agent = info.sender;
    let record =
        AGENTS
            .may_load(deps.storage, &agent)?
            .ok_or_else(|| ContractError::AgentUnknown {
                address: agent.to_string(),
            })?;
    let key = (&agent, service_id.as_str(), denom.as_str());
    if !AUTHS.has(deps.storage, key) {
        return Err(ContractError::AuthorisationUnknown { service_id, denom });
    }
    AUTHS.remove(deps.storage, key);
    Ok(Response::new().add_event(
        Ev::new(kind::AUTHORISATION_REVOKED)
            .a(k::DID, &record.did)
            .a(k::AGENT, &agent)
            .a(k::SERVICE_ID, &service_id)
            .a(k::DENOM, &denom)
            .done(),
    ))
}

/// The live (unexpired) delegates of an agent; expired ones are dropped from storage.
fn prune_delegates(storage: &mut dyn Storage, agent: &Addr, now: u64) -> StdResult<Vec<Vec<u8>>> {
    let all: Vec<(Vec<u8>, u64)> = DELEGATES
        .prefix(agent)
        .range(storage, None, None, Order::Ascending)
        .collect::<StdResult<_>>()?;
    let mut live = vec![];
    for (pubkey, expiry) in all {
        if expiry <= now {
            DELEGATES.remove(storage, (agent, pubkey.as_slice()));
        } else {
            live.push(pubkey);
        }
    }
    Ok(live)
}

pub fn set_delegate(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    pubkey: Binary,
    expiry: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let agent = info.sender;
    let record = live_agent(deps.storage, &env, &agent)?;
    validate_pubkey(&pubkey)?;
    future(&env, expiry)?;
    let live = prune_delegates(deps.storage, &agent, env.block.time.seconds())?;
    let replacing = live.iter().any(|p| p.as_slice() == pubkey.as_slice());
    if !replacing && live.len() >= MAX_DELEGATES_PER_AGENT {
        return Err(ContractError::TooManyDelegates {
            max: MAX_DELEGATES_PER_AGENT,
        });
    }
    DELEGATES.save(deps.storage, (&agent, pubkey.as_slice()), &expiry)?;
    Ok(Response::new().add_event(
        Ev::new(kind::DELEGATE_SET)
            .a(k::DID, &record.did)
            .a(k::AGENT, &agent)
            .a(k::DELEGATE, hex(&pubkey))
            .a(k::EXPIRY, expiry.to_string())
            .done(),
    ))
}

pub fn revoke_delegate(deps: DepsMut, info: MessageInfo, pubkey: Binary) -> Res {
    cw_utils::nonpayable(&info)?;
    let agent = info.sender;
    let record =
        AGENTS
            .may_load(deps.storage, &agent)?
            .ok_or_else(|| ContractError::AgentUnknown {
                address: agent.to_string(),
            })?;
    let key = (&agent, pubkey.as_slice());
    if !DELEGATES.has(deps.storage, key) {
        return Err(ContractError::DelegateUnknown {});
    }
    DELEGATES.remove(deps.storage, key);
    Ok(Response::new().add_event(
        Ev::new(kind::DELEGATE_REVOKED)
            .a(k::DID, &record.did)
            .a(k::AGENT, &agent)
            .a(k::DELEGATE, hex(&pubkey))
            .done(),
    ))
}
