//! Test doubles for tab-registry, tab-bond and the vault.
//!
//! Each answers the queries tab-book uses with the message types and the
//! response fields from `tab-types`, so the real contracts can replace them
//! unchanged. State is set through a test-only control message instead of
//! the real contracts' timelocked flows.
//!
//! Two switches go beyond the registry's own answers to prove the book reads
//! them leniently: `billing` leaves `paused` out until a test sets it (the
//! book must read a missing field as false), and `ExtraFields` makes every
//! answer carry a field no `tab-types` response has, which the book ignores.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{
    to_json_binary, Addr, Binary, Deps, DepsMut, Empty, Env, MessageInfo, Response, StdError,
    StdResult, Uint128,
};
use cw_multi_test::{Contract, ContractWrapper};
use cw_storage_plus::{Item, Map};
use serde::Serialize;
use tab_types::bond::{self, MAX_FREE_SUM_SERVICES};
use tab_types::registry::{
    self, CollectionInfo, PriceResponse, ServiceInfo, ServiceResponse, ServiceTier, ToolPrice,
    MAX_BILLING_TOOLS,
};
use tab_types::vault::{RequiredBondResponse, VaultExecuteMsg};
use tab_types::MeMsg;

/// The value of the field no `tab-types` response has.
const EXTRA: &str = "a field added after this book was built";

// ------------------------------------------------------------------ registry

const SERVICES: Map<&str, ServiceInfo> = Map::new("services");
const PRICES: Map<(&str, &str, &str), Uint128> = Map::new("prices");
const PAUSED: Map<&str, bool> = Map::new("paused");
const REGISTRY_CONFIG: Item<(Addr, u64)> = Item::new("config");
const TAB_CONTRACTS: Item<Vec<Addr>> = Item::new("tab_contracts");
const REGISTRY_EXTRA: Item<bool> = Item::new("extra");
/// Services whose `billing` query fails, as a broken registry's would.
const FAILING: Map<&str, bool> = Map::new("failing");

#[cw_serde]
pub struct RegistryInit {
    pub curation: String,
    pub timelock_secs: u64,
}

/// How a test sets the registry double's state.
#[cw_serde]
pub enum RegistryControl {
    /// Creates or replaces a service.
    Put { service: ServiceInfo },
    /// Sets or removes one price.
    SetPrice {
        service_id: String,
        tool: String,
        denom: String,
        unit_price: Option<Uint128>,
    },
    SetTier {
        service_id: String,
        tier: ServiceTier,
    },
    SetCollections {
        service_id: String,
        collections: Vec<CollectionInfo>,
    },
    SetOperator {
        service_id: String,
        operator: String,
    },
    /// The curation the registry names (as after a timelocked `set_curation`).
    SetCuration { curation: String },
    /// Pauses or resumes a service; `None` drops the field from `billing`.
    SetPaused {
        service_id: String,
        paused: Option<bool>,
    },
    /// Adds an unknown field to every answer.
    ExtraFields { on: bool },
    /// Makes `billing` for one service fail (or work again).
    FailBilling { service_id: String, fail: bool },
    /// The Tab contracts the registry lists in its config (none by default,
    /// when the field is left out of the answer).
    SetTabContracts { contracts: Vec<String> },
}

/// `ServiceInfo` as the registry may send it later.
#[derive(Serialize)]
struct ServiceOut {
    service_id: String,
    owner: Addr,
    owner_did: String,
    operator: Addr,
    collections: Vec<CollectionInfo>,
    settlement_window_secs: u64,
    dispute_window_secs: u64,
    tier: ServiceTier,
    paused: bool,
    registered_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

/// `BillingResponse` as the registry may send it later.
#[derive(Serialize)]
struct BillingOut {
    service: Option<ServiceOut>,
    collection: Option<Addr>,
    prices: Vec<ToolPrice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

/// `ConfigResponse` of the registry.
#[derive(Serialize)]
struct RegistryConfigOut {
    curation: Addr,
    timelock_secs: u64,
    max_settlement_window_secs: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    tab_contracts: Option<Vec<Addr>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

fn extra(on: bool) -> Option<String> {
    on.then(|| EXTRA.to_string())
}

fn registry_instantiate(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: RegistryInit,
) -> StdResult<Response<MeMsg>> {
    let curation = deps.api.addr_validate(&msg.curation)?;
    REGISTRY_CONFIG.save(deps.storage, &(curation, msg.timelock_secs))?;
    REGISTRY_EXTRA.save(deps.storage, &false)?;
    Ok(Response::new())
}

fn registry_execute(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: RegistryControl,
) -> StdResult<Response<MeMsg>> {
    let update = |deps: DepsMut, service_id: &str, change: &dyn Fn(&mut ServiceInfo)| {
        SERVICES.update(deps.storage, service_id, |s| {
            let mut s = s.ok_or_else(|| StdError::generic_err("no service"))?;
            change(&mut s);
            StdResult::Ok(s)
        })
    };
    match msg {
        RegistryControl::Put { service } => {
            SERVICES.save(deps.storage, &service.service_id.clone(), &service)?;
        }
        RegistryControl::SetPrice {
            service_id,
            tool,
            denom,
            unit_price,
        } => match unit_price {
            Some(price) => PRICES.save(deps.storage, (&service_id, &tool, &denom), &price)?,
            None => PRICES.remove(deps.storage, (&service_id, &tool, &denom)),
        },
        RegistryControl::SetTier { service_id, tier } => {
            update(deps, &service_id, &|s| s.tier = tier.clone())?;
        }
        RegistryControl::SetCollections {
            service_id,
            collections,
        } => {
            update(deps, &service_id, &|s| s.collections = collections.clone())?;
        }
        RegistryControl::SetOperator {
            service_id,
            operator,
        } => {
            let operator = deps.api.addr_validate(&operator)?;
            update(deps, &service_id, &|s| s.operator = operator.clone())?;
        }
        RegistryControl::SetCuration { curation } => {
            let curation = deps.api.addr_validate(&curation)?;
            REGISTRY_CONFIG.update(deps.storage, |(_, timelock)| {
                StdResult::Ok((curation, timelock))
            })?;
        }
        RegistryControl::SetPaused { service_id, paused } => match paused {
            Some(p) => PAUSED.save(deps.storage, &service_id, &p)?,
            None => PAUSED.remove(deps.storage, &service_id),
        },
        RegistryControl::ExtraFields { on } => REGISTRY_EXTRA.save(deps.storage, &on)?,
        RegistryControl::FailBilling { service_id, fail } => {
            FAILING.save(deps.storage, &service_id, &fail)?
        }
        RegistryControl::SetTabContracts { contracts } => {
            let contracts = contracts
                .iter()
                .map(|c| deps.api.addr_validate(c))
                .collect::<StdResult<Vec<_>>>()?;
            TAB_CONTRACTS.save(deps.storage, &contracts)?;
        }
    }
    Ok(Response::new())
}

fn registry_query(deps: Deps, _env: Env, msg: registry::QueryMsg) -> StdResult<Binary> {
    let more = REGISTRY_EXTRA.load(deps.storage)?;
    match msg {
        registry::QueryMsg::Config {} => {
            let (curation, timelock_secs) = REGISTRY_CONFIG.load(deps.storage)?;
            to_json_binary(&RegistryConfigOut {
                curation,
                timelock_secs,
                max_settlement_window_secs: 86_400,
                tab_contracts: TAB_CONTRACTS.may_load(deps.storage)?,
                added_later: extra(more),
            })
        }
        registry::QueryMsg::Service { service_id } => {
            let service = SERVICES
                .may_load(deps.storage, &service_id)?
                .ok_or_else(|| StdError::generic_err(format!("no service {service_id}")))?;
            to_json_binary(&ServiceResponse { service })
        }
        registry::QueryMsg::Price {
            service_id,
            tool,
            denom,
        } => {
            let unit_price = PRICES.may_load(deps.storage, (&service_id, &tool, &denom))?;
            to_json_binary(&PriceResponse {
                service_id,
                tool,
                denom,
                unit_price,
            })
        }
        registry::QueryMsg::Billing {
            service_id,
            denom,
            tools,
        } => {
            if tools.len() > MAX_BILLING_TOOLS {
                return Err(StdError::generic_err("at most 20 tools"));
            }
            if FAILING.may_load(deps.storage, &service_id)? == Some(true) {
                return Err(StdError::generic_err("the registry is broken"));
            }
            let service = SERVICES.may_load(deps.storage, &service_id)?;
            let collection = service.as_ref().and_then(|s| {
                s.collections
                    .iter()
                    .find(|c| c.denom == denom)
                    .map(|c| c.address.clone())
            });
            let prices = tools
                .into_iter()
                .map(|tool| {
                    let unit_price = match &service {
                        Some(_) => PRICES.may_load(deps.storage, (&service_id, &tool, &denom))?,
                        None => None,
                    };
                    Ok(ToolPrice { tool, unit_price })
                })
                .collect::<StdResult<_>>()?;
            let paused = PAUSED.may_load(deps.storage, &service_id)?;
            to_json_binary(&BillingOut {
                service: service.map(|s| ServiceOut {
                    service_id: s.service_id,
                    owner: s.owner,
                    owner_did: s.owner_did,
                    operator: s.operator,
                    collections: s.collections,
                    settlement_window_secs: s.settlement_window_secs,
                    dispute_window_secs: s.dispute_window_secs,
                    tier: s.tier,
                    paused: paused.unwrap_or(false),
                    registered_at: s.registered_at,
                    added_later: extra(more),
                }),
                collection,
                prices,
                paused,
                added_later: extra(more),
            })
        }
        other => Err(StdError::generic_err(format!(
            "the registry double does not serve {other:?}"
        ))),
    }
}

pub fn registry_contract() -> Box<dyn Contract<MeMsg, Empty>> {
    Box::new(ContractWrapper::new(
        registry_execute,
        registry_instantiate,
        registry_query,
    ))
}

// ------------------------------------------------------------------ bond

const FREE: Map<(&str, &str), Uint128> = Map::new("free");
const CREDIT: Map<(&str, &str), Uint128> = Map::new("credit");
const BOND_EXTRA: Item<bool> = Item::new("extra");

#[cw_serde]
pub enum BondControl {
    SetFree {
        service_id: String,
        denom: String,
        amount: Uint128,
    },
    /// What counts toward credit, as tab-bond 0.4.0 answers it beside the
    /// free Bond; `None` leaves the field out, as a bond before 0.4.0 does.
    SetCredit {
        service_id: String,
        denom: String,
        amount: Option<Uint128>,
    },
    /// Adds an unknown field to every answer.
    ExtraFields { on: bool },
}

/// The parts of the bond's `config` the book reads.
#[derive(Serialize)]
struct BondConfigOut {
    vault: Option<String>,
    notice_secs: u64,
}

#[derive(Serialize)]
struct FreeOut {
    service_id: String,
    denom: String,
    free: Uint128,
    #[serde(skip_serializing_if = "Option::is_none")]
    credit: Option<Uint128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

#[derive(Serialize)]
struct FreeEntryOut {
    service_id: String,
    free: Uint128,
    #[serde(skip_serializing_if = "Option::is_none")]
    credit: Option<Uint128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

#[derive(Serialize)]
struct FreeSumOut {
    denom: String,
    entries: Vec<FreeEntryOut>,
    total: Uint128,
    #[serde(skip_serializing_if = "Option::is_none")]
    added_later: Option<String>,
}

fn bond_execute(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: BondControl,
) -> StdResult<Response<MeMsg>> {
    match msg {
        BondControl::SetFree {
            service_id,
            denom,
            amount,
        } => FREE.save(deps.storage, (&service_id, &denom), &amount)?,
        BondControl::SetCredit {
            service_id,
            denom,
            amount,
        } => match amount {
            Some(amount) => CREDIT.save(deps.storage, (&service_id, &denom), &amount)?,
            None => CREDIT.remove(deps.storage, (&service_id, &denom)),
        },
        BondControl::ExtraFields { on } => BOND_EXTRA.save(deps.storage, &on)?,
    }
    Ok(Response::new())
}

fn bond_query(deps: Deps, _env: Env, msg: bond::QueryMsg) -> StdResult<Binary> {
    let more = BOND_EXTRA.may_load(deps.storage)?.unwrap_or(false);
    match msg {
        bond::QueryMsg::Free { service_id, denom } => {
            let free = FREE
                .may_load(deps.storage, (&service_id, &denom))?
                .unwrap_or_default();
            let credit = CREDIT.may_load(deps.storage, (&service_id, &denom))?;
            to_json_binary(&FreeOut {
                service_id,
                denom,
                free,
                credit,
                added_later: extra(more),
            })
        }
        bond::QueryMsg::FreeSum { service_ids, denom } => {
            if service_ids.len() > MAX_FREE_SUM_SERVICES {
                return Err(StdError::generic_err("at most 32 services"));
            }
            let mut total = Uint128::zero();
            let entries = service_ids
                .into_iter()
                .map(|service_id| {
                    let free = FREE
                        .may_load(deps.storage, (&service_id, &denom))?
                        .unwrap_or_default();
                    total += free;
                    let credit = CREDIT.may_load(deps.storage, (&service_id, &denom))?;
                    Ok(FreeEntryOut {
                        service_id,
                        free,
                        credit,
                        added_later: extra(more),
                    })
                })
                .collect::<StdResult<_>>()?;
            to_json_binary(&FreeSumOut {
                denom,
                entries,
                total,
                added_later: extra(more),
            })
        }
        bond::QueryMsg::Config {} => to_json_binary(&BondConfigOut {
            vault: None,
            notice_secs: super::BOND_NOTICE,
        }),
        other => Err(StdError::generic_err(format!(
            "the bond double does not serve {other:?}"
        ))),
    }
}

pub fn bond_contract() -> Box<dyn Contract<MeMsg, Empty>> {
    Box::new(ContractWrapper::new(
        bond_execute,
        |_: DepsMut, _: Env, _: MessageInfo, _: Empty| -> StdResult<Response<MeMsg>> {
            Ok(Response::new())
        },
        bond_query,
    ))
}

// ------------------------------------------------------------------ vault

const BOOK: Item<Addr> = Item::new("book");
/// (did, service, denom) -> total received through `on_settlement` and
/// `on_dispute_release`.
const RECEIVED: Map<(&str, &str, &str), Uint128> = Map::new("received");
/// Every hook call: (hook, did, service, denom, through_seq, amount);
/// `on_dispute_refund` is sent without funds, so its amount is zero.
const CALLS: Item<Vec<VaultCall>> = Item::new("calls");

#[cw_serde]
pub struct VaultInit {
    pub book: String,
}

#[cw_serde]
pub struct VaultCall {
    /// `on_settlement`, `on_dispute_release` or `on_dispute_refund`.
    pub hook: String,
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub through_seq: u64,
    pub amount: Uint128,
}

/// The vault double's queries: the real `required_bond`, plus what it received.
#[cw_serde]
pub enum VaultQuery {
    RequiredBond {
        service_id: String,
        denom: String,
    },
    Received {
        did: String,
        service_id: String,
        denom: String,
    },
    Calls {},
}

fn vault_instantiate(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: VaultInit,
) -> StdResult<Response<MeMsg>> {
    BOOK.save(deps.storage, &deps.api.addr_validate(&msg.book)?)?;
    CALLS.save(deps.storage, &vec![])?;
    Ok(Response::new())
}

fn vault_execute(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    msg: VaultExecuteMsg,
) -> StdResult<Response<MeMsg>> {
    match msg {
        VaultExecuteMsg::OnSettlement {
            did,
            service_id,
            denom,
            through_seq,
        } => {
            if info.sender != BOOK.load(deps.storage)? {
                return Err(StdError::generic_err("on_settlement is for tab-book only"));
            }
            let amount = cw_utils::must_pay(&info, &denom)
                .map_err(|e| StdError::generic_err(e.to_string()))?;
            let key = (did.as_str(), service_id.as_str(), denom.as_str());
            let before = RECEIVED.may_load(deps.storage, key)?.unwrap_or_default();
            RECEIVED.save(deps.storage, key, &(before + amount))?;
            let mut calls = CALLS.load(deps.storage)?;
            calls.push(VaultCall {
                hook: "on_settlement".into(),
                did,
                service_id,
                denom,
                through_seq,
                amount,
            });
            CALLS.save(deps.storage, &calls)?;
        }
        VaultExecuteMsg::OnDisputeRelease {
            did,
            service_id,
            denom,
            seq,
        } => {
            if info.sender != BOOK.load(deps.storage)? {
                return Err(StdError::generic_err(
                    "on_dispute_release is for tab-book only",
                ));
            }
            let amount = cw_utils::must_pay(&info, &denom)
                .map_err(|e| StdError::generic_err(e.to_string()))?;
            let key = (did.as_str(), service_id.as_str(), denom.as_str());
            let before = RECEIVED.may_load(deps.storage, key)?.unwrap_or_default();
            RECEIVED.save(deps.storage, key, &(before + amount))?;
            let mut calls = CALLS.load(deps.storage)?;
            calls.push(VaultCall {
                hook: "on_dispute_release".into(),
                did,
                service_id,
                denom,
                through_seq: seq,
                amount,
            });
            CALLS.save(deps.storage, &calls)?;
        }
        VaultExecuteMsg::OnDisputeRefund {
            did,
            service_id,
            denom,
            seq,
        } => {
            if info.sender != BOOK.load(deps.storage)? {
                return Err(StdError::generic_err(
                    "on_dispute_refund is for tab-book only",
                ));
            }
            let mut calls = CALLS.load(deps.storage)?;
            calls.push(VaultCall {
                hook: "on_dispute_refund".into(),
                did,
                service_id,
                denom,
                through_seq: seq,
                amount: Uint128::zero(),
            });
            CALLS.save(deps.storage, &calls)?;
        }
    }
    Ok(Response::new())
}

fn vault_query(deps: Deps, _env: Env, msg: VaultQuery) -> StdResult<Binary> {
    match msg {
        VaultQuery::RequiredBond { service_id, denom } => to_json_binary(&RequiredBondResponse {
            service_id,
            denom,
            required: Uint128::zero(),
        }),
        VaultQuery::Received {
            did,
            service_id,
            denom,
        } => to_json_binary(
            &RECEIVED
                .may_load(deps.storage, (&did, &service_id, &denom))?
                .unwrap_or_default(),
        ),
        VaultQuery::Calls {} => to_json_binary(&CALLS.load(deps.storage)?),
    }
}

pub fn vault_contract() -> Box<dyn Contract<MeMsg, Empty>> {
    Box::new(ContractWrapper::new(
        vault_execute,
        vault_instantiate,
        vault_query,
    ))
}
