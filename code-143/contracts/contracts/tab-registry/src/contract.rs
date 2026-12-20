#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    Addr, Binary, Deps, DepsMut, Empty, Env, Event, MessageInfo, Order, OverflowError,
    OverflowOperation, Response, StdResult, Storage, Uint128, WasmMsg,
};
use cw_storage_plus::Bound;
use me_id::{Lookup, MeId, Tier};
use tab_types::common::{is_valid_service_id, MigrateMsg};
use tab_types::events::{self, key, kind, or_none, NONE};
use tab_types::registry::{
    Change, ChangeTarget, Collection, CollectionInfo, ExecuteMsg, InstantiateMsg, PendingChange,
    Price, PriceUpdate, QueryMsg, ServiceTier, APPLY_GRACE_SECS, MAX_MIGRATE_MSG_BYTES,
    MAX_QUEUED_PER_KIND, MAX_TAB_CONTRACTS,
};

use crate::error::ContractError;
use crate::state::{
    price_key, target_key, Config, Service, CONFIG, LAST_CHANGE_ID, PENDING, PENDING_BY_KIND,
    PENDING_BY_SERVICE, PRICES, PRICE_COUNTS, SERVICES,
};
use crate::validate;

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The `target` attribute of a config change.
pub const CONFIG_TARGET: &str = "config";

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let curation = validate::contract(deps.as_ref(), "curation", &msg.curation)?;
    validate::timelock(msg.timelock_secs)?;
    validate::max_settlement_window(msg.max_settlement_window_secs)?;
    // At genesis a Tab contract may not exist yet: bond and book read this
    // registry's config when they are instantiated, so the deploy predicts their
    // instantiate2 addresses and lists them here.
    let tab_contracts = tab_contracts(
        deps.as_ref(),
        &env,
        &msg.tab_contracts,
        Existence::MayBeFuture,
    )?;
    CONFIG.save(
        deps.storage,
        &Config {
            curation,
            timelock_secs: msg.timelock_secs,
            max_settlement_window_secs: msg.max_settlement_window_secs,
            tab_contracts,
        },
    )?;
    LAST_CHANGE_ID.save(deps.storage, &0)?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("version", CONTRACT_VERSION))
}

/// Accepts only state written by this contract, at the same or an older version.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, _msg: MigrateMsg) -> Result<Response, ContractError> {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::WrongContract {
            expected: CONTRACT_NAME.to_string(),
            found: stored.contract,
        });
    }
    cw2::ensure_from_older_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "migrate")
        .add_attribute("version", CONTRACT_VERSION))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    match msg {
        ExecuteMsg::RegisterService {
            service_id,
            operator,
            collections,
            prices,
            settlement_window_secs,
            dispute_window_secs,
        } => register_service(
            deps,
            env,
            info,
            Registration {
                service_id,
                operator,
                collections,
                prices,
                settlement_window_secs,
                dispute_window_secs,
            },
        ),
        ExecuteMsg::QueueChange { target, change } => queue_change(deps, env, info, target, change),
        ExecuteMsg::ApplyChange { change_id } => apply_change(deps, env, change_id),
        ExecuteMsg::CancelChange { change_id } => cancel_change(deps, info, change_id),
        ExecuteMsg::PruneChange { change_id } => prune_change(deps, env, change_id),
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    crate::query::query(deps, msg)
}

/// Addresses no collection may use: the registry and every listed Tab contract.
fn forbidden_collections(env: &Env, config: &Config) -> Vec<Addr> {
    let mut out = config.tab_contracts.clone();
    out.push(env.contract.address.clone());
    out
}

// ------------------------------------------------------------------ register

struct Registration {
    service_id: String,
    operator: String,
    collections: Vec<Collection>,
    prices: Vec<Price>,
    settlement_window_secs: u64,
    dispute_window_secs: u64,
}

fn register_service(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    reg: Registration,
) -> Result<Response, ContractError> {
    if !is_valid_service_id(&reg.service_id) {
        return Err(ContractError::InvalidServiceId {
            service_id: reg.service_id,
        });
    }
    if SERVICES.has(deps.storage, &reg.service_id) {
        return Err(ContractError::ServiceExists {
            service_id: reg.service_id,
        });
    }
    let config = CONFIG.load(deps.storage)?;
    let operator = validate::addr(deps.api, "operator", &reg.operator)?;
    let collections = validate::collections(
        deps.api,
        &reg.collections,
        &forbidden_collections(&env, &config),
    )?;
    validate::windows(
        reg.settlement_window_secs,
        reg.dispute_window_secs,
        config.max_settlement_window_secs,
    )?;
    validate::prices(&reg.prices, &collections)?;
    // The identity read comes last, so malformed input costs no chain query.
    let id = require_me_id(deps.as_ref(), &info.sender)?;

    let service = Service {
        owner: info.sender,
        owner_did: id.did,
        operator,
        collections,
        settlement_window_secs: reg.settlement_window_secs,
        dispute_window_secs: reg.dispute_window_secs,
        tier: ServiceTier::Permissionless,
        paused: false,
        registered_at: env.block.time.seconds(),
    };
    SERVICES.save(deps.storage, &reg.service_id, &service)?;
    for price in &reg.prices {
        set_price(
            deps.storage,
            &reg.service_id,
            &price.tool,
            &price.denom,
            Some(price.unit_price),
        )?;
    }

    let event = events::event(kind::SERVICE_REGISTERED)
        .add_attribute(key::SERVICE_ID, &reg.service_id)
        .add_attribute(key::OWNER, service.owner.as_str())
        .add_attribute(key::OWNER_DID, or_none(&service.owner_did))
        .add_attribute(key::OPERATOR, service.operator.as_str())
        .add_attribute(key::DENOMS, denoms(&service.collections))
        .add_attribute(key::PRICES, reg.prices.len().to_string())
        .add_attribute(
            key::SETTLEMENT_WINDOW_SECS,
            service.settlement_window_secs.to_string(),
        )
        .add_attribute(
            key::DISPUTE_WINDOW_SECS,
            service.dispute_window_secs.to_string(),
        );
    Ok(Response::new()
        .add_attribute("action", "register_service")
        .add_event(event))
}

/// The address's live ME ID: found as a main address, active, KYC level 1 or
/// higher. A read that fails other than "not found" aborts the call.
fn require_me_id(deps: Deps, address: &Addr) -> Result<MeId, ContractError> {
    let lookup = me_id::lookup(&deps.querier, address.as_str())?;
    let text = address.to_string();
    match lookup {
        Lookup::NotFound => Err(ContractError::NoMeId { address: text }),
        Lookup::Found(id) => match id.tier() {
            Tier::Verified | Tier::Credit => Ok(id),
            Tier::Refused if !id.active => Err(ContractError::MeIdInactive { address: text }),
            Tier::Refused => Err(ContractError::KycTooLow {
                address: text,
                level: id.kyc_level,
            }),
        },
    }
}

/// The owner may still act only with the same usable ME ID that registered.
fn require_owner_me_id(deps: Deps, service: &Service) -> Result<(), ContractError> {
    let id = require_me_id(deps, &service.owner)?;
    if id.did != service.owner_did {
        return Err(ContractError::OwnerDidChanged {
            address: service.owner.to_string(),
        });
    }
    Ok(())
}

fn denoms(collections: &[CollectionInfo]) -> String {
    let list: Vec<&str> = collections.iter().map(|c| c.denom.as_str()).collect();
    or_none(&list.join(",")).to_string()
}

// ------------------------------------------------------------------ change queue

/// What a validated service change will write.
enum ServicePlan {
    Prices(Vec<PriceUpdate>),
    Collections(Vec<CollectionInfo>),
    Windows { settlement: u64, dispute: u64 },
    Operator(Addr),
    Tier(ServiceTier),
    Paused(bool),
}

/// What a validated config change will write or send.
enum ConfigPlan {
    Timelock(u64),
    MaxSettlementWindow(u64),
    Curation(Addr),
    TabContracts(Vec<Addr>),
    Migrate(WasmMsg),
}

fn wrong_target(change: &Change) -> ContractError {
    ContractError::WrongTarget {
        kind: change.kind().to_string(),
    }
}

/// Validates a service change against the current state; the same function
/// runs when the change is queued and again when it is applied.
fn plan_service_change(
    deps: Deps,
    env: &Env,
    service_id: &str,
    service: &Service,
    config: &Config,
    change: &Change,
) -> Result<ServicePlan, ContractError> {
    match change {
        Change::SetPrices { prices } => {
            validate::price_updates(prices, &service.collections)?;
            Ok(ServicePlan::Prices(prices.clone()))
        }
        Change::SetCollections { collections } => {
            let next =
                validate::collections(deps.api, collections, &forbidden_collections(env, config))?;
            for old in &service.collections {
                let kept = next.iter().any(|c| c.denom == old.denom);
                if !kept && price_count(deps.storage, service_id, &old.denom)? > 0 {
                    return Err(ContractError::DenomHasPrices {
                        denom: old.denom.clone(),
                    });
                }
            }
            Ok(ServicePlan::Collections(next))
        }
        Change::SetWindows {
            settlement_window_secs,
            dispute_window_secs,
        } => {
            validate::windows(
                *settlement_window_secs,
                *dispute_window_secs,
                config.max_settlement_window_secs,
            )?;
            Ok(ServicePlan::Windows {
                settlement: *settlement_window_secs,
                dispute: *dispute_window_secs,
            })
        }
        Change::SetOperator { operator } => Ok(ServicePlan::Operator(validate::addr(
            deps.api, "operator", operator,
        )?)),
        Change::SetTier { tier, owner_did } => {
            if *owner_did != service.owner_did {
                return Err(ContractError::OwnerDidMismatch {
                    expected: owner_did.clone(),
                    found: service.owner_did.clone(),
                });
            }
            Ok(ServicePlan::Tier(tier.clone()))
        }
        Change::SetPaused { paused } => Ok(ServicePlan::Paused(*paused)),
        Change::SetTimelock { .. }
        | Change::SetMaxSettlementWindow { .. }
        | Change::SetCuration { .. }
        | Change::SetTabContracts { .. }
        | Change::Migrate { .. } => Err(wrong_target(change)),
    }
}

/// Validates a config change; runs at queue time and again at apply time.
fn plan_config_change(
    deps: Deps,
    env: &Env,
    config: &Config,
    change: &Change,
) -> Result<ConfigPlan, ContractError> {
    match change {
        Change::SetTimelock { timelock_secs } => {
            validate::timelock(*timelock_secs)?;
            Ok(ConfigPlan::Timelock(*timelock_secs))
        }
        Change::SetMaxSettlementWindow {
            max_settlement_window_secs,
        } => {
            validate::max_settlement_window(*max_settlement_window_secs)?;
            Ok(ConfigPlan::MaxSettlementWindow(*max_settlement_window_secs))
        }
        Change::SetCuration { curation } => Ok(ConfigPlan::Curation(validate::contract(
            deps, "curation", curation,
        )?)),
        Change::SetTabContracts { contracts } => Ok(ConfigPlan::TabContracts(tab_contracts(
            deps,
            env,
            contracts,
            Existence::Contract,
        )?)),
        Change::Migrate {
            contract,
            new_code_id,
            msg,
        } => {
            if msg.len() > MAX_MIGRATE_MSG_BYTES {
                return Err(ContractError::MigrateMsgTooLarge {
                    got: msg.len(),
                    max: MAX_MIGRATE_MSG_BYTES,
                });
            }
            if *new_code_id == 0 {
                return Err(ContractError::InvalidCodeId);
            }
            if deps.querier.query_wasm_code_info(*new_code_id).is_err() {
                return Err(ContractError::CodeUnknown {
                    code_id: *new_code_id,
                });
            }
            let address = validate::addr(deps.api, "contract", contract)?;
            if address != env.contract.address && !config.tab_contracts.contains(&address) {
                return Err(ContractError::NotTabContract {
                    address: address.into_string(),
                });
            }
            Ok(ConfigPlan::Migrate(WasmMsg::Migrate {
                contract_addr: address.into_string(),
                new_code_id: *new_code_id,
                msg: msg.clone(),
            }))
        }
        Change::SetPrices { .. }
        | Change::SetCollections { .. }
        | Change::SetWindows { .. }
        | Change::SetOperator { .. }
        | Change::SetTier { .. }
        | Change::SetPaused { .. } => Err(wrong_target(change)),
    }
}

/// Whether a listed Tab contract must already hold a contract.
#[derive(Clone, Copy, PartialEq)]
enum Existence {
    /// `set_tab_contracts`: every entry is a contract now.
    Contract,
    /// Instantiation: an entry may be a valid address with no contract yet (a
    /// predicted instantiate2 address); the collection guard treats it the same.
    MayBeFuture,
}

/// Up to `MAX_TAB_CONTRACTS` distinct addresses, never the registry itself;
/// the same rules at instantiation and in `set_tab_contracts`, except that
/// only `set_tab_contracts` requires each to hold a contract already.
fn tab_contracts(
    deps: Deps,
    env: &Env,
    contracts: &[String],
    existence: Existence,
) -> Result<Vec<Addr>, ContractError> {
    if contracts.len() > MAX_TAB_CONTRACTS {
        return Err(ContractError::TooManyTabContracts {
            got: contracts.len(),
            max: MAX_TAB_CONTRACTS,
        });
    }
    let mut out: Vec<Addr> = Vec::with_capacity(contracts.len());
    for contract in contracts {
        let address = match existence {
            Existence::Contract => validate::contract(deps, "tab contract", contract)?,
            Existence::MayBeFuture => validate::addr(deps.api, "tab contract", contract)?,
        };
        if address == env.contract.address {
            return Err(ContractError::RegistryInTabContracts);
        }
        if out.contains(&address) {
            return Err(ContractError::DuplicateTabContract {
                address: address.into_string(),
            });
        }
        out.push(address);
    }
    Ok(out)
}

fn load_service(storage: &dyn Storage, service_id: &str) -> Result<Service, ContractError> {
    SERVICES
        .may_load(storage, service_id)?
        .ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.to_string(),
        })
}

pub(crate) fn load_change(
    storage: &dyn Storage,
    change_id: u64,
) -> Result<PendingChange, ContractError> {
    PENDING
        .may_load(storage, change_id)?
        .ok_or(ContractError::ChangeUnknown { change_id })
}

fn target_label(target: &ChangeTarget) -> &str {
    match target {
        ChangeTarget::Service { service_id } => service_id,
        ChangeTarget::Config {} => CONFIG_TARGET,
    }
}

fn overflow(a: u64, b: u64) -> OverflowError {
    OverflowError::new(OverflowOperation::Add, a, b)
}

/// Removes a change and every index entry pointing at it.
fn remove_change(storage: &mut dyn Storage, pending: &PendingChange) {
    PENDING.remove(storage, pending.id);
    if let ChangeTarget::Service { service_id } = &pending.target {
        PENDING_BY_SERVICE.remove(storage, (service_id, pending.id));
    }
    let supersede = pending.change.supersede_key();
    PENDING_BY_KIND.remove(
        storage,
        (target_key(&pending.target), &supersede, pending.id),
    );
}

fn dropped_event(pending: &PendingChange, reason: &str, superseded_by: Option<u64>) -> Event {
    events::event(kind::CHANGE_DROPPED)
        .add_attribute(key::CHANGE_ID, pending.id.to_string())
        .add_attribute(key::TARGET, target_label(&pending.target))
        .add_attribute(key::KIND, pending.change.kind())
        .add_attribute(key::REASON, reason)
        .add_attribute(
            key::SUPERSEDED_BY,
            superseded_by.map_or_else(|| NONE.to_string(), |id| id.to_string()),
        )
}

/// Price changes never supersede one another, so two queued changes to the
/// same (tool, denom) could land in either order, an older price after a newer
/// one. A new `set_prices` is therefore refused while a queued, unexpired one
/// for the service touches any of its (tool, denom) pairs; the owner cancels
/// the old one first.
fn refuse_overlapping_price_change(
    storage: &dyn Storage,
    now: u64,
    service_id: &str,
    prices: &[PriceUpdate],
) -> Result<(), ContractError> {
    let queued: Vec<u64> = PENDING_BY_KIND
        .prefix((service_id, "set_prices"))
        .keys(storage, None, None, Order::Ascending)
        .collect::<StdResult<_>>()?;
    for id in queued {
        let pending = load_change(storage, id)?;
        if now > pending.expires_at {
            continue;
        }
        let Change::SetPrices { prices: queued } = &pending.change else {
            continue;
        };
        if let Some(clash) = prices.iter().find(|p| {
            queued
                .iter()
                .any(|q| q.tool == p.tool && q.denom == p.denom)
        }) {
            return Err(ContractError::PriceChangeQueued {
                tool: clash.tool.clone(),
                denom: clash.denom.clone(),
                change_id: id,
            });
        }
    }
    Ok(())
}

fn queue_change(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    target: ChangeTarget,
    change: Change,
) -> Result<Response, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let service_id = match (&target, change.targets_config()) {
        (ChangeTarget::Config {}, true) => {
            if info.sender != config.curation {
                return Err(ContractError::NotCuration);
            }
            plan_config_change(deps.as_ref(), &env, &config, &change)?;
            None
        }
        (ChangeTarget::Service { service_id }, false) => {
            let service = load_service(deps.storage, service_id)?;
            if change.curation_only() {
                if info.sender != config.curation {
                    return Err(ContractError::NotCuration);
                }
            } else if info.sender != service.owner {
                return Err(ContractError::NotServiceOwner {
                    service_id: service_id.clone(),
                });
            }
            plan_service_change(deps.as_ref(), &env, service_id, &service, &config, &change)?;
            if let Change::SetPrices { prices } = &change {
                refuse_overlapping_price_change(
                    deps.storage,
                    env.block.time.seconds(),
                    service_id,
                    prices,
                )?;
            }
            if !change.curation_only() {
                // Last, so malformed input costs no chain query.
                require_owner_me_id(deps.as_ref(), &service)?;
            }
            Some(service_id.clone())
        }
        _ => return Err(wrong_target(&change)),
    };

    let supersede = change.supersede_key();
    let waiting = PENDING_BY_KIND
        .prefix((target_key(&target), &supersede))
        .keys(deps.storage, None, None, Order::Ascending)
        .take(MAX_QUEUED_PER_KIND)
        .count();
    if waiting >= MAX_QUEUED_PER_KIND {
        return Err(ContractError::TooManyQueued {
            max: MAX_QUEUED_PER_KIND,
        });
    }

    let now = env.block.time.seconds();
    let eta = now
        .checked_add(config.timelock_secs)
        .ok_or_else(|| overflow(now, config.timelock_secs))?;
    let expires_at = eta
        .checked_add(APPLY_GRACE_SECS)
        .ok_or_else(|| overflow(eta, APPLY_GRACE_SECS))?;
    let id = LAST_CHANGE_ID.load(deps.storage)?;
    let id = id.checked_add(1).ok_or_else(|| overflow(id, 1))?;
    LAST_CHANGE_ID.save(deps.storage, &id)?;
    let pending = PendingChange {
        id,
        target,
        change,
        proposer: info.sender,
        queued_at: now,
        eta,
        expires_at,
    };
    PENDING.save(deps.storage, id, &pending)?;
    if let Some(service_id) = &service_id {
        PENDING_BY_SERVICE.save(deps.storage, (service_id, id), &Empty {})?;
    }
    PENDING_BY_KIND.save(
        deps.storage,
        (target_key(&pending.target), &supersede, id),
        &Empty {},
    )?;

    let event = events::event(kind::CHANGE_QUEUED)
        .add_attribute(key::CHANGE_ID, id.to_string())
        .add_attribute(key::TARGET, target_label(&pending.target))
        .add_attribute(key::KIND, pending.change.kind())
        .add_attribute(key::PROPOSER, pending.proposer.as_str())
        .add_attribute(key::ETA, eta.to_string());
    Ok(Response::new()
        .add_attribute("action", "queue_change")
        .add_attribute("change_id", id.to_string())
        .add_event(event))
}

fn apply_change(deps: DepsMut, env: Env, change_id: u64) -> Result<Response, ContractError> {
    let pending = load_change(deps.storage, change_id)?;
    let now = env.block.time.seconds();
    if now < pending.eta {
        return Err(ContractError::TimelockPending {
            change_id,
            eta: pending.eta,
            now,
        });
    }
    if now > pending.expires_at {
        return Err(ContractError::ChangeExpired {
            change_id,
            expires_at: pending.expires_at,
            now,
        });
    }
    let mut config = CONFIG.load(deps.storage)?;
    if pending.change.curation_only() && pending.proposer != config.curation {
        return Err(ContractError::ProposerNotCuration { change_id });
    }

    let mut events = vec![events::event(kind::CHANGE_APPLIED)
        .add_attribute(key::CHANGE_ID, change_id.to_string())
        .add_attribute(key::TARGET, target_label(&pending.target))
        .add_attribute(key::KIND, pending.change.kind())];
    let mut response = Response::new()
        .add_attribute("action", "apply_change")
        .add_attribute("change_id", change_id.to_string());
    match &pending.target {
        ChangeTarget::Config {} => {
            match plan_config_change(deps.as_ref(), &env, &config, &pending.change)? {
                ConfigPlan::Timelock(secs) => config.timelock_secs = secs,
                ConfigPlan::MaxSettlementWindow(secs) => config.max_settlement_window_secs = secs,
                ConfigPlan::Curation(curation) => config.curation = curation,
                ConfigPlan::TabContracts(contracts) => config.tab_contracts = contracts,
                ConfigPlan::Migrate(msg) => response = response.add_message(msg),
            }
            CONFIG.save(deps.storage, &config)?;
        }
        ChangeTarget::Service { service_id } => {
            let mut service = load_service(deps.storage, service_id)?;
            let plan = plan_service_change(
                deps.as_ref(),
                &env,
                service_id,
                &service,
                &config,
                &pending.change,
            )?;
            match plan {
                ServicePlan::Prices(updates) => {
                    for update in &updates {
                        set_price(
                            deps.storage,
                            service_id,
                            &update.tool,
                            &update.denom,
                            update.unit_price,
                        )?;
                    }
                }
                ServicePlan::Collections(collections) => service.collections = collections,
                ServicePlan::Windows {
                    settlement,
                    dispute,
                } => {
                    service.settlement_window_secs = settlement;
                    service.dispute_window_secs = dispute;
                }
                ServicePlan::Operator(operator) => service.operator = operator,
                ServicePlan::Tier(tier) => {
                    events.push(
                        events::event(kind::SERVICE_TIER)
                            .add_attribute(key::SERVICE_ID, service_id)
                            .add_attribute(key::TIER, tier_name(&tier)),
                    );
                    service.tier = tier;
                }
                ServicePlan::Paused(paused) => {
                    events.push(
                        events::event(kind::SERVICE_PAUSED)
                            .add_attribute(key::SERVICE_ID, service_id)
                            .add_attribute(key::PAUSED, paused.to_string()),
                    );
                    service.paused = paused;
                }
            }
            SERVICES.save(deps.storage, service_id, &service)?;
        }
    }
    remove_change(deps.storage, &pending);

    // Every earlier change of the same kind on the same target is now stale,
    // except price changes, which touch different tools independently.
    if !pending.change.supersedes() {
        return Ok(response.add_events(events));
    }
    let supersede = pending.change.supersede_key();
    let earlier: Vec<u64> = PENDING_BY_KIND
        .prefix((target_key(&pending.target), &supersede))
        .keys(
            deps.storage,
            None,
            Some(Bound::exclusive(change_id)),
            Order::Ascending,
        )
        .collect::<StdResult<_>>()?;
    for id in earlier {
        let stale = load_change(deps.storage, id)?;
        remove_change(deps.storage, &stale);
        events.push(dropped_event(&stale, "superseded", Some(change_id)));
    }
    Ok(response.add_events(events))
}

fn cancel_change(
    deps: DepsMut,
    info: MessageInfo,
    change_id: u64,
) -> Result<Response, ContractError> {
    let pending = load_change(deps.storage, change_id)?;
    let config = CONFIG.load(deps.storage)?;
    if pending.change.curation_only() {
        // Curation's changes belong to whoever is curation now, not to the
        // multisig that queued them.
        if info.sender != config.curation {
            return Err(ContractError::NotCuration);
        }
    } else if info.sender != pending.proposer && info.sender != config.curation {
        return Err(ContractError::NotProposerOrCuration { change_id });
    }
    remove_change(deps.storage, &pending);
    let event = events::event(kind::CHANGE_CANCELLED)
        .add_attribute(key::CHANGE_ID, change_id.to_string())
        .add_attribute(key::TARGET, target_label(&pending.target))
        .add_attribute(key::KIND, pending.change.kind())
        .add_attribute(key::BY, info.sender.as_str());
    Ok(Response::new()
        .add_attribute("action", "cancel_change")
        .add_attribute("change_id", change_id.to_string())
        .add_event(event))
}

fn prune_change(deps: DepsMut, env: Env, change_id: u64) -> Result<Response, ContractError> {
    let pending = load_change(deps.storage, change_id)?;
    let now = env.block.time.seconds();
    if now <= pending.expires_at {
        return Err(ContractError::NotExpired {
            change_id,
            expires_at: pending.expires_at,
            now,
        });
    }
    remove_change(deps.storage, &pending);
    Ok(Response::new()
        .add_attribute("action", "prune_change")
        .add_attribute("change_id", change_id.to_string())
        .add_event(dropped_event(&pending, "expired", None)))
}

/// `permissionless` or `curated`, as in the JSON.
pub fn tier_name(tier: &ServiceTier) -> &'static str {
    match tier {
        ServiceTier::Permissionless => "permissionless",
        ServiceTier::Curated => "curated",
    }
}

// ------------------------------------------------------------------ prices

fn price_count(storage: &dyn Storage, service_id: &str, denom: &str) -> Result<u32, ContractError> {
    Ok(PRICE_COUNTS
        .may_load(storage, (service_id, denom))?
        .unwrap_or(0))
}

/// Sets (`Some`) or removes (`None`) one price, keeping the per-denom count in step.
fn set_price(
    storage: &mut dyn Storage,
    service_id: &str,
    tool: &str,
    denom: &str,
    unit_price: Option<Uint128>,
) -> Result<(), ContractError> {
    let key = price_key(tool, denom);
    let price_key = (service_id, key.as_str());
    let existed = PRICES.has(storage, price_key);
    let count = price_count(storage, service_id, denom)?;
    let next = match (unit_price, existed) {
        (Some(price), _) => {
            PRICES.save(storage, price_key, &price)?;
            if existed {
                return Ok(());
            }
            count
                .checked_add(1)
                .ok_or_else(|| OverflowError::new(OverflowOperation::Add, count, 1))?
        }
        (None, true) => {
            PRICES.remove(storage, price_key);
            count
                .checked_sub(1)
                .ok_or_else(|| OverflowError::new(OverflowOperation::Sub, count, 1))?
        }
        (None, false) => return Ok(()),
    };
    if next == 0 {
        PRICE_COUNTS.remove(storage, (service_id, denom));
    } else {
        PRICE_COUNTS.save(storage, (service_id, denom), &next)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::{mock_dependencies, mock_env};

    use super::*;

    #[test]
    fn migrate_refuses_another_contract_and_an_older_version() {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, "other", CONTRACT_VERSION).unwrap();
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), MigrateMsg {}),
            Err(ContractError::WrongContract { .. })
        ));

        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "99.0.0").unwrap();
        let err = migrate(deps.as_mut(), mock_env(), MigrateMsg {}).unwrap_err();
        assert!(
            err.to_string()
                .contains("Cannot migrate from newer version"),
            "{err}"
        );

        // The same version and an older one migrate; the older is raised.
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, CONTRACT_VERSION).unwrap();
        migrate(deps.as_mut(), mock_env(), MigrateMsg {}).unwrap();
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.0.1").unwrap();
        migrate(deps.as_mut(), mock_env(), MigrateMsg {}).unwrap();
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }
}
