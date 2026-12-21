#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    to_json_binary, Addr, Binary, Deps, DepsMut, Empty, Env, Event, MessageInfo, Order,
    OverflowError, OverflowOperation, Response, StdResult, Storage, Uint128, WasmMsg,
};
use cw_storage_plus::Bound;
use me_id::{Lookup, MeId, Tier};
use tab_types::book;
use tab_types::book_terms::BookTerms;
use tab_types::common::is_valid_service_id;
use tab_types::events::{self, key, kind, or_none, NONE};
use tab_types::registry::{
    Change, ChangeTarget, Collection, CollectionInfo, ExecuteMsg, InstantiateMsg, MigrateMsg,
    PendingChange, Price, PriceUpdate, QueryMsg, ServiceTier, APPLY_GRACE_SECS,
    MAX_MIGRATE_MSG_BYTES, MAX_QUEUED_PER_KIND, MAX_TAB_CONTRACTS,
};

use crate::error::ContractError;
use crate::state::{
    price_key, target_key, Config, ConfigV1, ConfigV2, Service, CONFIG, LAST_CHANGE_ID, PENDING,
    PENDING_BY_KIND, PENDING_BY_SERVICE, PRICES, PRICE_COUNTS, SERVICES,
};
use crate::validate;

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The `target` attribute of a config change.
pub const CONFIG_TARGET: &str = "config";

/// The cw2 name a `set_book_terms` target must carry.
pub const BOOK_CONTRACT_NAME: &str = "tab-book";

/// tab-book's `set_terms` and `config`, as `tab_types::book::ExecuteMsg`
/// and `QueryMsg` serialise them; written out here so the registry carries
/// no serialiser for the book's other messages.
#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum BookExecuteMsg<'a> {
    SetTerms { terms: &'a book::InstantiateMsg },
}

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum BookQueryMsg {
    Config {},
}

/// The parts of tab-book's `config` answer `whole_terms` uses. Read into this
/// local shape rather than `tab_types::book::ConfigResponse`, which refuses
/// unknown fields, so a later book that adds a field to its config never
/// stops `set_book_terms`. The credit entries stay `DenomCredit`, which
/// refuses unknown fields: they go back to the book whole in `set_terms`, so
/// a per-denom term this registry does not know refuses the change instead
/// of being dropped from it.
#[derive(serde::Deserialize)]
struct BookConfig {
    registry: Addr,
    bond: Addr,
    treasury: Addr,
    protocol_fee_bps: u16,
    cover_share_bps: u16,
    claim_max_age_secs: u64,
    response_window_secs: u64,
    escalation_window_secs: u64,
    ruling_window_secs: u64,
    dispute_cap_bps: u16,
    max_open_disputes: u32,
    lost_dispute_cooldown_secs: u64,
    credit: Vec<book::DenomCredit>,
    growth_factor_bps: u32,
    ramp_secs: u64,
    min_settlement_window_secs: u64,
    min_dispute_window_secs: u64,
}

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
    validate::min_timelock(msg.min_timelock_secs, msg.timelock_secs)?;
    validate::max_settlement_window(msg.max_settlement_window_secs)?;
    validate::migrate_delay(msg.migrate_delay_secs)?;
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
            migrate_delay_secs: msg.migrate_delay_secs,
            upgrades_renounced: false,
            min_timelock_secs: msg.min_timelock_secs,
        },
    )?;
    LAST_CHANGE_ID.save(deps.storage, &0)?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("version", CONTRACT_VERSION))
}

/// `major.minor.patch` as numbers; anything else was never written here.
fn version_parts(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let parsed = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(parsed)
}

/// Accepts only state written by this contract, at the same or an older
/// version. From 0.1.x it adds the migrate delay `msg` must give, and from
/// 0.1.x and 0.2.x the timelock floor it must give (1 to the stored
/// timelock); at the same version (the layout never changes without a
/// version bump) it checks that the config still reads with this code's
/// layout and changes nothing. A value fixed for good is refused once set.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, msg: MigrateMsg) -> Result<Response, ContractError> {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::WrongContract {
            expected: CONTRACT_NAME.to_string(),
            found: stored.contract,
        });
    }
    let (old, new) = match (
        version_parts(&stored.version),
        version_parts(CONTRACT_VERSION),
    ) {
        (Some(old), Some(new)) if old <= new => (old, new),
        _ => {
            return Err(ContractError::MigrateVersion {
                stored: stored.version,
                new: CONTRACT_VERSION.to_string(),
            })
        }
    };
    let mismatch = |reason: &str| ContractError::MigrateMsgMismatch {
        stored: stored.version.clone(),
        reason: reason.to_string(),
    };
    if old < (0, 3, 0) {
        let stored_config = deps
            .storage
            .get(CONFIG.as_slice())
            .ok_or_else(|| cosmwasm_std::StdError::not_found("config"))?;
        let v2 = if old < (0, 2, 0) {
            let delay = msg
                .migrate_delay_secs
                .ok_or_else(|| mismatch("needs migrate_delay_secs"))?;
            validate::migrate_delay(delay)?;
            let v1: ConfigV1 = cosmwasm_std::from_json(stored_config)?;
            ConfigV2 {
                curation: v1.curation,
                timelock_secs: v1.timelock_secs,
                max_settlement_window_secs: v1.max_settlement_window_secs,
                tab_contracts: v1.tab_contracts,
                migrate_delay_secs: delay,
                upgrades_renounced: false,
            }
        } else {
            if msg.migrate_delay_secs.is_some() {
                return Err(mismatch("cannot change migrate_delay_secs"));
            }
            cosmwasm_std::from_json(stored_config)?
        };
        // A floor above the timelock in force would leave the config one no
        // `set_timelock` could reach, so it is refused.
        let floor = msg
            .min_timelock_secs
            .ok_or_else(|| mismatch("needs min_timelock_secs"))?;
        validate::min_timelock(floor, v2.timelock_secs)?;
        CONFIG.save(
            deps.storage,
            &Config {
                curation: v2.curation,
                timelock_secs: v2.timelock_secs,
                max_settlement_window_secs: v2.max_settlement_window_secs,
                tab_contracts: v2.tab_contracts,
                migrate_delay_secs: v2.migrate_delay_secs,
                upgrades_renounced: v2.upgrades_renounced,
                min_timelock_secs: floor,
            },
        )?;
    } else {
        if msg.migrate_delay_secs.is_some() {
            return Err(mismatch("cannot change migrate_delay_secs"));
        }
        if msg.min_timelock_secs.is_some() {
            return Err(mismatch("cannot change min_timelock_secs"));
        }
        if old == new && CONFIG.load(deps.storage).is_err() {
            return Err(ContractError::MigrateLayout {
                version: stored.version,
            });
        }
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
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
    /// The `set_terms` to send the book.
    BookTerms(WasmMsg),
    /// The admins to clear, and the addresses cleared.
    Renounce(Vec<WasmMsg>, Vec<String>),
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
        | Change::Migrate { .. }
        | Change::SetBookTerms { .. }
        | Change::RenounceUpgrades {} => Err(wrong_target(change)),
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
            validate::timelock_change(*timelock_secs, config.min_timelock_secs)?;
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
            if config.upgrades_renounced {
                return Err(ContractError::UpgradesRenounced);
            }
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
        Change::SetBookTerms { book, terms } => book_terms_plan(deps, config, book, terms),
        Change::RenounceUpgrades {} => {
            if config.upgrades_renounced {
                return Err(ContractError::UpgradesRenounced);
            }
            renounce_plan(deps, env, config)
        }
        Change::SetPrices { .. }
        | Change::SetCollections { .. }
        | Change::SetWindows { .. }
        | Change::SetOperator { .. }
        | Change::SetTier { .. }
        | Change::SetPaused { .. } => Err(wrong_target(change)),
    }
}

/// A terms change for a listed tab-book: at least one term, each meeting its
/// own rule. The book gets every term at once, its current ones read now
/// with the change's in their place, and checks them as at instantiation and
/// against the terms they replace, refusing (failing the apply) if they do
/// not fit.
fn book_terms_plan(
    deps: Deps,
    config: &Config,
    book: &str,
    terms: &BookTerms,
) -> Result<ConfigPlan, ContractError> {
    if terms.is_empty() {
        return Err(ContractError::NoBookTerms);
    }
    terms
        .check(deps.api)
        .map_err(|err| ContractError::InvalidBookTerms {
            reason: err.to_string(),
        })?;
    let address = validate::addr(deps.api, "book", book)?;
    if !config.tab_contracts.contains(&address) {
        return Err(ContractError::NotTabContract {
            address: address.into_string(),
        });
    }
    match cw2::query_contract_info(&deps.querier, &address) {
        Ok(version) if version.contract == BOOK_CONTRACT_NAME => {}
        _ => {
            return Err(ContractError::NotTheBook {
                address: address.into_string(),
            })
        }
    }
    let current: BookConfig = deps
        .querier
        .query_wasm_smart(&address, &BookQueryMsg::Config {})?;
    let whole = whole_terms(current, &config.curation, terms);
    Ok(ConfigPlan::BookTerms(WasmMsg::Execute {
        contract_addr: address.into_string(),
        msg: to_json_binary(&BookExecuteMsg::SetTerms { terms: &whole })?,
        funds: vec![],
    }))
}

/// The book's terms after the change: its current terms (`current`, its
/// `config` answer), each term the change sets in place of the old one, and
/// each credit entry the change lists replacing that denom's or added.
fn whole_terms(current: BookConfig, curation: &Addr, terms: &BookTerms) -> book::InstantiateMsg {
    let mut credit = current.credit;
    for entry in terms.credit.iter().flatten() {
        match credit.iter_mut().find(|old| old.denom == entry.denom) {
            Some(old) => *old = entry.clone(),
            None => credit.push(entry.clone()),
        }
    }
    let or = |new: Option<u64>, old: u64| new.unwrap_or(old);
    book::InstantiateMsg {
        registry: current.registry.into_string(),
        bond: current.bond.into_string(),
        curation: curation.to_string(),
        treasury: terms
            .treasury
            .clone()
            .unwrap_or_else(|| current.treasury.into_string()),
        protocol_fee_bps: terms.protocol_fee_bps.unwrap_or(current.protocol_fee_bps),
        cover_share_bps: terms.cover_share_bps.unwrap_or(current.cover_share_bps),
        claim_max_age_secs: or(terms.claim_max_age_secs, current.claim_max_age_secs),
        response_window_secs: or(terms.response_window_secs, current.response_window_secs),
        escalation_window_secs: or(terms.escalation_window_secs, current.escalation_window_secs),
        ruling_window_secs: or(terms.ruling_window_secs, current.ruling_window_secs),
        dispute_cap_bps: terms.dispute_cap_bps.unwrap_or(current.dispute_cap_bps),
        max_open_disputes: terms.max_open_disputes.unwrap_or(current.max_open_disputes),
        lost_dispute_cooldown_secs: or(
            terms.lost_dispute_cooldown_secs,
            current.lost_dispute_cooldown_secs,
        ),
        credit,
        growth_factor_bps: terms.growth_factor_bps.unwrap_or(current.growth_factor_bps),
        ramp_secs: or(terms.ramp_secs, current.ramp_secs),
        min_settlement_window_secs: or(
            terms.min_settlement_window_secs,
            current.min_settlement_window_secs,
        ),
        min_dispute_window_secs: or(
            terms.min_dispute_window_secs,
            current.min_dispute_window_secs,
        ),
    }
}

/// The `ClearAdmin` of every listed Tab contract and of the registry whose
/// admin is the registry. Refused if a listed address holds no contract or
/// has another admin: renouncing must leave nothing anyone can migrate.
fn renounce_plan(deps: Deps, env: &Env, config: &Config) -> Result<ConfigPlan, ContractError> {
    let registry = env.contract.address.as_str();
    let mut clears = vec![];
    let mut cleared = vec![];
    for address in config
        .tab_contracts
        .iter()
        .chain(std::iter::once(&env.contract.address))
    {
        let info = deps
            .querier
            .query_wasm_contract_info(address)
            .map_err(|_| ContractError::NotAContract {
                field: "tab contract".to_string(),
                address: address.to_string(),
            })?;
        match info.admin.as_deref() {
            None => {}
            Some(admin) if admin == registry => {
                clears.push(WasmMsg::ClearAdmin {
                    contract_addr: address.to_string(),
                });
                cleared.push(address.to_string());
            }
            Some(admin) => {
                return Err(ContractError::ForeignAdmin {
                    address: address.to_string(),
                    admin: admin.to_string(),
                })
            }
        }
    }
    Ok(ConfigPlan::Renounce(clears, cleared))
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

    // A migration runs with a contract's whole balance, so it waits at least
    // the migrate delay, which no change can lower: every exit started when
    // it is queued finishes first.
    let delay = match &change {
        Change::Migrate { .. } => config.timelock_secs.max(config.migrate_delay_secs),
        _ => config.timelock_secs,
    };
    let now = env.block.time.seconds();
    let eta = now.checked_add(delay).ok_or_else(|| overflow(now, delay))?;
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
                ConfigPlan::Migrate(msg) | ConfigPlan::BookTerms(msg) => {
                    response = response.add_message(msg)
                }
                ConfigPlan::Renounce(clears, cleared) => {
                    config.upgrades_renounced = true;
                    response = response.add_messages(clears);
                    events.push(
                        events::event(kind::UPGRADES_RENOUNCED)
                            .add_attribute(key::CLEARED, or_none(&cleared.join(","))),
                    );
                }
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

    /// The registry's own `set_terms` and `config` are exactly the book's.
    #[test]
    fn the_book_messages_are_the_books_own() {
        let terms = book::InstantiateMsg {
            registry: "me1registry".into(),
            bond: "me1bond".into(),
            curation: "me1curation".into(),
            treasury: "me1treasury".into(),
            protocol_fee_bps: 50,
            cover_share_bps: 5_000,
            claim_max_age_secs: 300,
            response_window_secs: 120,
            escalation_window_secs: 120,
            ruling_window_secs: 300,
            dispute_cap_bps: 2_000,
            max_open_disputes: 16,
            lost_dispute_cooldown_secs: 600,
            credit: vec![],
            growth_factor_bps: 5_000,
            ramp_secs: 1_800,
            min_settlement_window_secs: 300,
            min_dispute_window_secs: 240,
        };
        assert_eq!(
            to_json_binary(&BookExecuteMsg::SetTerms { terms: &terms }).unwrap(),
            to_json_binary(&book::ExecuteMsg::SetTerms {
                terms: terms.clone()
            })
            .unwrap()
        );
        assert_eq!(
            to_json_binary(&BookQueryMsg::Config {}).unwrap(),
            to_json_binary(&book::QueryMsg::Config {}).unwrap()
        );
    }

    /// The book's `config` answer as tab-book 0.6.0 gives it.
    fn book_config() -> book::ConfigResponse {
        book::ConfigResponse {
            registry: Addr::unchecked("me1registry"),
            bond: Addr::unchecked("me1bond"),
            curation: Addr::unchecked("me1curation"),
            treasury: Addr::unchecked("me1treasury"),
            vault: Some(Addr::unchecked("me1vault")),
            pending_vault: None,
            protocol_fee_bps: 50,
            cover_share_bps: 5_000,
            claim_max_age_secs: 300,
            response_window_secs: 129_600,
            escalation_window_secs: 259_200,
            ruling_window_secs: 345_600,
            dispute_cap_bps: 3_000,
            max_open_disputes: 16,
            lost_dispute_cooldown_secs: 2_592_000,
            credit: vec![cosmwasm_std::from_json(
                r#"{"denom":"umec","tier_two":{"baseline":"5000000","ceiling":"100000000"},"min_counterparty_contribution":null,"min_bond":"25000000"}"#,
            )
            .unwrap()],
            growth_factor_bps: 5_000,
            ramp_secs: 2_592_000,
            min_settlement_window_secs: 21_600,
            min_dispute_window_secs: 21_600,
        }
    }

    /// The registry reads the book's `config` leniently: every field of
    /// tab-book's answer reaches `set_terms` unchanged, and a field a later
    /// book adds to its config is ignored rather than failing the change. A
    /// field unknown inside a credit entry still refuses it.
    #[test]
    fn the_book_config_reads_leniently_and_every_term_goes_back() {
        let answer = book_config();
        let json = String::from_utf8(cosmwasm_std::to_json_vec(&answer).unwrap()).unwrap();
        let curation = Addr::unchecked("me1curation");
        let whole = whole_terms(
            cosmwasm_std::from_json(&json).unwrap(),
            &curation,
            &BookTerms::default(),
        );
        assert_eq!(
            whole,
            book::InstantiateMsg {
                registry: answer.registry.to_string(),
                bond: answer.bond.to_string(),
                curation: curation.to_string(),
                treasury: answer.treasury.to_string(),
                protocol_fee_bps: answer.protocol_fee_bps,
                cover_share_bps: answer.cover_share_bps,
                claim_max_age_secs: answer.claim_max_age_secs,
                response_window_secs: answer.response_window_secs,
                escalation_window_secs: answer.escalation_window_secs,
                ruling_window_secs: answer.ruling_window_secs,
                dispute_cap_bps: answer.dispute_cap_bps,
                max_open_disputes: answer.max_open_disputes,
                lost_dispute_cooldown_secs: answer.lost_dispute_cooldown_secs,
                credit: answer.credit.clone(),
                growth_factor_bps: answer.growth_factor_bps,
                ramp_secs: answer.ramp_secs,
                min_settlement_window_secs: answer.min_settlement_window_secs,
                min_dispute_window_secs: answer.min_dispute_window_secs,
            }
        );
        // A later book's config with a new field: read, and the same terms.
        let later = json.replacen('{', r#"{"a_later_term_secs":7,"#, 1);
        assert!(cosmwasm_std::from_json::<book::ConfigResponse>(&later).is_err());
        let read: BookConfig = cosmwasm_std::from_json(&later).unwrap();
        assert_eq!(whole_terms(read, &curation, &BookTerms::default()), whole);
        // A new field inside a credit entry is refused, not dropped.
        let later_credit = json.replace(r#""min_bond":"#, r#""a_later_credit_term":1,"min_bond":"#);
        assert_ne!(later_credit, json);
        assert!(cosmwasm_std::from_json::<BookConfig>(&later_credit).is_err());
    }

    #[test]
    fn migrate_refuses_another_contract_and_a_newer_version() {
        let mut deps = mock_dependencies();
        let none = MigrateMsg::default();
        cw2::set_contract_version(&mut deps.storage, "other", CONTRACT_VERSION).unwrap();
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), none.clone()),
            Err(ContractError::WrongContract { .. })
        ));
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "99.0.0").unwrap();
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), none),
            Err(ContractError::MigrateVersion { .. })
        ));
    }

    fn config_v1() -> ConfigV1 {
        ConfigV1 {
            curation: Addr::unchecked("curation"),
            timelock_secs: 120,
            max_settlement_window_secs: 300,
            tab_contracts: vec![Addr::unchecked("book")],
        }
    }

    /// The deployed 0.1.0 layout (no migrate delay) becomes the current one
    /// with the delay the migrate message gives, which it must give.
    #[test]
    fn migrate_from_0_1_0_adds_the_migrate_delay() {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.1.0").unwrap();
        deps.storage.set(
            CONFIG.as_slice(),
            &cosmwasm_std::to_json_vec(&config_v1()).unwrap(),
        );
        assert!(CONFIG.load(&deps.storage).is_err(), "the old layout");
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), MigrateMsg::default()),
            Err(ContractError::MigrateMsgMismatch { .. })
        ));
        assert!(matches!(
            migrate(
                deps.as_mut(),
                mock_env(),
                MigrateMsg {
                    migrate_delay_secs: Some(0),
                    min_timelock_secs: Some(60),
                }
            ),
            Err(ContractError::InvalidMigrateDelay { .. })
        ));
        // From 0.1.x the timelock floor is needed too.
        assert!(matches!(
            migrate(
                deps.as_mut(),
                mock_env(),
                MigrateMsg {
                    migrate_delay_secs: Some(1_800),
                    min_timelock_secs: None,
                }
            ),
            Err(ContractError::MigrateMsgMismatch { .. })
        ));
        migrate(
            deps.as_mut(),
            mock_env(),
            MigrateMsg {
                migrate_delay_secs: Some(1_800),
                min_timelock_secs: Some(60),
            },
        )
        .unwrap();
        let config = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(config.migrate_delay_secs, 1_800);
        assert_eq!(config.min_timelock_secs, 60);
        assert_eq!(config.timelock_secs, 120);
        assert_eq!(config.tab_contracts, vec![Addr::unchecked("book")]);
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }

    /// The same version migrates only if its state reads with this code's
    /// layout, and the delay can never be changed by a migration.
    #[test]
    fn migrate_at_the_same_version_needs_the_same_layout() {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, CONTRACT_VERSION).unwrap();
        deps.storage.set(
            CONFIG.as_slice(),
            &cosmwasm_std::to_json_vec(&config_v1()).unwrap(),
        );
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), MigrateMsg::default()),
            Err(ContractError::MigrateLayout { .. })
        ));
        let v1 = config_v1();
        CONFIG
            .save(
                &mut deps.storage,
                &Config {
                    curation: v1.curation,
                    timelock_secs: v1.timelock_secs,
                    max_settlement_window_secs: v1.max_settlement_window_secs,
                    tab_contracts: v1.tab_contracts,
                    migrate_delay_secs: 1_800,
                    upgrades_renounced: false,
                    min_timelock_secs: 60,
                },
            )
            .unwrap();
        for fixed in [
            MigrateMsg {
                migrate_delay_secs: Some(1),
                min_timelock_secs: None,
            },
            MigrateMsg {
                migrate_delay_secs: None,
                min_timelock_secs: Some(1),
            },
        ] {
            assert!(matches!(
                migrate(deps.as_mut(), mock_env(), fixed),
                Err(ContractError::MigrateMsgMismatch { .. })
            ));
        }
        migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        let config = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(
            (config.migrate_delay_secs, config.min_timelock_secs),
            (1_800, 60)
        );
    }

    /// The live 0.2.0 configs, as `config` answers them on each network.
    const TESTNET_0_2_0: &str = r#"{"curation":"me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6","timelock_secs":120,"max_settlement_window_secs":300,"tab_contracts":["me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw","me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j","me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq","me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd"],"migrate_delay_secs":1800,"upgrades_renounced":false}"#;
    const MAINNET_0_2_0: &str = r#"{"curation":"me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x","timelock_secs":172800,"max_settlement_window_secs":259200,"tab_contracts":["me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72","me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap","me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h"],"migrate_delay_secs":3024000,"upgrades_renounced":false}"#;

    fn stored_0_2_0(
        raw: &str,
    ) -> cosmwasm_std::OwnedDeps<
        cosmwasm_std::MemoryStorage,
        cosmwasm_std::testing::MockApi,
        cosmwasm_std::testing::MockQuerier,
    > {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.2.0").unwrap();
        deps.storage.set(CONFIG.as_slice(), raw.as_bytes());
        deps
    }

    /// Each network's 0.2.0 config gains the floor the migrate message gives,
    /// which must be from 1 to the stored timelock, and keeps every other
    /// field; the migrate delay cannot be given again.
    #[test]
    fn migrate_from_0_2_0_adds_the_timelock_floor() {
        for (raw, timelock, floor, delay) in [
            (TESTNET_0_2_0, 120, 60, 1_800),
            (MAINNET_0_2_0, 172_800, 86_400, 3_024_000),
        ] {
            let mut deps = stored_0_2_0(raw);
            assert!(CONFIG.load(&deps.storage).is_err(), "the 0.2.0 layout");
            let refused = |msg: MigrateMsg| -> ContractError {
                let mut deps = stored_0_2_0(raw);
                migrate(deps.as_mut(), mock_env(), msg).unwrap_err()
            };
            assert!(matches!(
                refused(MigrateMsg::default()),
                ContractError::MigrateMsgMismatch { .. }
            ));
            assert!(matches!(
                refused(MigrateMsg {
                    migrate_delay_secs: Some(delay),
                    min_timelock_secs: Some(floor),
                }),
                ContractError::MigrateMsgMismatch { .. }
            ));
            for bad in [0, timelock + 1] {
                assert_eq!(
                    refused(MigrateMsg {
                        migrate_delay_secs: None,
                        min_timelock_secs: Some(bad),
                    }),
                    ContractError::InvalidMinTimelock { got: bad, timelock }
                );
            }
            migrate(
                deps.as_mut(),
                mock_env(),
                MigrateMsg {
                    migrate_delay_secs: None,
                    min_timelock_secs: Some(floor),
                },
            )
            .unwrap();
            let before: ConfigV2 = cosmwasm_std::from_json(raw).unwrap();
            let after = CONFIG.load(&deps.storage).unwrap();
            assert_eq!(
                after,
                Config {
                    curation: before.curation,
                    timelock_secs: before.timelock_secs,
                    max_settlement_window_secs: before.max_settlement_window_secs,
                    tab_contracts: before.tab_contracts,
                    migrate_delay_secs: before.migrate_delay_secs,
                    upgrades_renounced: before.upgrades_renounced,
                    min_timelock_secs: floor,
                }
            );
            assert_eq!(after.migrate_delay_secs, delay);
            assert_eq!(
                cw2::get_contract_version(&deps.storage).unwrap().version,
                CONTRACT_VERSION
            );
            let query: tab_types::registry::ConfigResponse = cosmwasm_std::from_json(
                crate::query::query(deps.as_ref(), QueryMsg::Config {}).unwrap(),
            )
            .unwrap();
            assert_eq!(query.min_timelock_secs, floor);
        }
    }

    /// A `set_timelock` queued below the floor before the floor existed (on
    /// 0.2.0) is refused when someone applies it, and stays queued.
    #[test]
    fn a_timelock_queued_below_the_floor_before_it_existed_never_applies() {
        let mut deps = stored_0_2_0(TESTNET_0_2_0);
        let env = mock_env();
        let now = env.block.time.seconds();
        let curation =
            Addr::unchecked("me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6");
        let pending = PendingChange {
            id: 4,
            target: ChangeTarget::Config {},
            change: Change::SetTimelock { timelock_secs: 30 },
            proposer: curation,
            queued_at: now - 120,
            eta: now,
            expires_at: now + APPLY_GRACE_SECS,
        };
        PENDING.save(&mut deps.storage, 4, &pending).unwrap();
        migrate(
            deps.as_mut(),
            env.clone(),
            MigrateMsg {
                migrate_delay_secs: None,
                min_timelock_secs: Some(60),
            },
        )
        .unwrap();
        let anyone = cosmwasm_std::testing::mock_info("anyone", &[]);
        let err = execute(
            deps.as_mut(),
            env,
            anyone,
            ExecuteMsg::ApplyChange { change_id: 4 },
        )
        .unwrap_err();
        assert_eq!(err, ContractError::TimelockBelowFloor { got: 30, min: 60 });
        assert_eq!(CONFIG.load(&deps.storage).unwrap().timelock_secs, 120);
        assert_eq!(load_change(&deps.storage, 4).unwrap(), pending);
    }
}
