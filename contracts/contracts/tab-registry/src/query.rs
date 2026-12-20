use cosmwasm_std::{to_json_binary, Binary, Deps, Order, StdError, StdResult, Uint128};
use cw_storage_plus::Bound;
use tab_types::common::{is_valid_denom, is_valid_service_id, is_valid_tool, page_limit};
use tab_types::registry::{
    BillingResponse, ConfigResponse, PendingChangeResponse, PendingChangesResponse, Price,
    PriceKey, PriceResponse, PricesResponse, QueryMsg, ServiceInfo, ServiceResponse,
    ServicesResponse, ToolPrice, MAX_BILLING_TOOLS, MAX_PENDING_CHANGES_PAGE,
};

use crate::contract::load_change;
use crate::error::ContractError;
use crate::state::{
    price_key, split_price_key, Service, CONFIG, PENDING, PENDING_BY_SERVICE, PRICES, SERVICES,
};

pub fn query(deps: Deps, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => to_json_binary(&config(deps)?)?,
        QueryMsg::Service { service_id } => to_json_binary(&service(deps, service_id)?)?,
        QueryMsg::Services { start_after, limit } => {
            to_json_binary(&services(deps, start_after, limit)?)?
        }
        QueryMsg::Price {
            service_id,
            tool,
            denom,
        } => to_json_binary(&price(deps, service_id, tool, denom)?)?,
        QueryMsg::Prices {
            service_id,
            start_after,
            limit,
        } => to_json_binary(&prices(deps, service_id, start_after, limit)?)?,
        QueryMsg::Billing {
            service_id,
            denom,
            tools,
        } => to_json_binary(&billing(deps, service_id, denom, tools)?)?,
        QueryMsg::PendingChange { change_id } => to_json_binary(&PendingChangeResponse {
            change: load_change(deps.storage, change_id)?,
        })?,
        QueryMsg::PendingChanges {
            service_id,
            start_after,
            limit,
        } => to_json_binary(&pending_changes(deps, service_id, start_after, limit)?)?,
    })
}

fn config(deps: Deps) -> StdResult<ConfigResponse> {
    let config = CONFIG.load(deps.storage)?;
    Ok(ConfigResponse {
        curation: config.curation,
        timelock_secs: config.timelock_secs,
        min_timelock_secs: config.min_timelock_secs,
        max_settlement_window_secs: config.max_settlement_window_secs,
        tab_contracts: config.tab_contracts,
        migrate_delay_secs: config.migrate_delay_secs,
        upgrades_renounced: config.upgrades_renounced,
    })
}

/// The service, or `None` for an unknown or malformed id. Malformed ids never
/// reach storage, so a huge key cannot fail a query that must not fail.
fn find_service(deps: Deps, service_id: &str) -> StdResult<Option<Service>> {
    if !is_valid_service_id(service_id) {
        return Ok(None);
    }
    SERVICES.may_load(deps.storage, service_id)
}

fn service(deps: Deps, service_id: String) -> Result<ServiceResponse, ContractError> {
    let service =
        find_service(deps, &service_id)?.ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.clone(),
        })?;
    Ok(ServiceResponse {
        service: service.info(&service_id),
    })
}

fn services(
    deps: Deps,
    start_after: Option<String>,
    limit: Option<u32>,
) -> Result<ServicesResponse, ContractError> {
    if let Some(service_id) = start_after.as_ref().filter(|id| !is_valid_service_id(id)) {
        return Err(ContractError::InvalidServiceId {
            service_id: service_id.clone(),
        });
    }
    let start = start_after.as_deref().map(Bound::exclusive);
    let services = SERVICES
        .range(deps.storage, start, None, Order::Ascending)
        .take(page_limit(limit))
        .map(|item| item.map(|(id, service)| service.info(&id)))
        .collect::<StdResult<Vec<ServiceInfo>>>()?;
    Ok(ServicesResponse { services })
}

fn price(deps: Deps, service_id: String, tool: String, denom: String) -> StdResult<PriceResponse> {
    let unit_price = if is_valid_service_id(&service_id) {
        stored_price(deps, &service_id, &tool, &denom)?
    } else {
        None
    };
    Ok(PriceResponse {
        service_id,
        tool,
        denom,
        unit_price,
    })
}

fn prices(
    deps: Deps,
    service_id: String,
    start_after: Option<PriceKey>,
    limit: Option<u32>,
) -> Result<PricesResponse, ContractError> {
    if find_service(deps, &service_id)?.is_none() {
        return Err(ContractError::ServiceUnknown { service_id });
    }
    if let Some(key) = &start_after {
        if !is_valid_tool(&key.tool) {
            return Err(ContractError::InvalidTool {
                tool: key.tool.clone(),
            });
        }
        if !is_valid_denom(&key.denom) {
            return Err(ContractError::InvalidDenom {
                denom: key.denom.clone(),
            });
        }
    }
    let start_key = start_after.map(|k| price_key(&k.tool, &k.denom));
    let start = start_key.as_deref().map(Bound::exclusive);
    let prices = PRICES
        .prefix(&service_id)
        .range(deps.storage, start, None, Order::Ascending)
        .take(page_limit(limit))
        .map(|item| {
            let (key, unit_price) = item?;
            let (tool, denom) = split_price_key(&key)
                .ok_or_else(|| StdError::generic_err(format!("malformed price key {key:?}")))?;
            Ok(Price {
                tool: tool.to_string(),
                denom: denom.to_string(),
                unit_price,
            })
        })
        .collect::<StdResult<Vec<Price>>>()?;
    Ok(PricesResponse { service_id, prices })
}

/// The stored price of a tool, or `None`; a malformed tool name or denom has
/// none and never reaches storage, so an oversized key cannot fail the query.
fn stored_price(
    deps: Deps,
    service_id: &str,
    tool: &str,
    denom: &str,
) -> StdResult<Option<Uint128>> {
    if !is_valid_tool(tool) || !is_valid_denom(denom) {
        return Ok(None);
    }
    PRICES.may_load(deps.storage, (service_id, &price_key(tool, denom)))
}

fn billing(
    deps: Deps,
    service_id: String,
    denom: String,
    tools: Vec<String>,
) -> Result<BillingResponse, ContractError> {
    if tools.len() > MAX_BILLING_TOOLS {
        return Err(ContractError::TooManyTools {
            got: tools.len(),
            max: MAX_BILLING_TOOLS,
        });
    }
    let Some(service) = find_service(deps, &service_id)? else {
        return Ok(BillingResponse {
            service: None,
            collection: None,
            paused: false,
            prices: tools
                .into_iter()
                .map(|tool| ToolPrice {
                    tool,
                    unit_price: None,
                })
                .collect(),
        });
    };
    let prices = tools
        .into_iter()
        .map(|tool| {
            let unit_price = stored_price(deps, &service_id, &tool, &denom)?;
            Ok(ToolPrice { tool, unit_price })
        })
        .collect::<StdResult<Vec<ToolPrice>>>()?;
    Ok(BillingResponse {
        collection: service.collection(&denom).cloned(),
        paused: service.paused,
        service: Some(service.info(&service_id)),
        prices,
    })
}

fn pending_changes(
    deps: Deps,
    service_id: Option<String>,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<PendingChangesResponse> {
    let start = start_after.map(Bound::exclusive);
    // A queued change can carry 64 prices or a migrate message, so pages stay small.
    let limit = page_limit(limit).min(MAX_PENDING_CHANGES_PAGE as usize);
    let changes = match service_id {
        None => PENDING
            .range(deps.storage, start, None, Order::Ascending)
            .take(limit)
            .map(|item| item.map(|(_, change)| change))
            .collect::<StdResult<Vec<_>>>()?,
        Some(service_id) if !is_valid_service_id(&service_id) => vec![],
        Some(service_id) => PENDING_BY_SERVICE
            .prefix(&service_id)
            .keys(deps.storage, start, None, Order::Ascending)
            .take(limit)
            .map(|id| PENDING.load(deps.storage, id?))
            .collect::<StdResult<Vec<_>>>()?,
    };
    Ok(PendingChangesResponse { changes })
}
