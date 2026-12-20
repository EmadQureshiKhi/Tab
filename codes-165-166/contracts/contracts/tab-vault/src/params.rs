//! Parameter changes: the registry's curation (read live) proposes, anyone
//! applies after the registry's timelock in force at the proposal, and only
//! while that curation is still curation and within the apply grace. There
//! is no faster path. The vault keeps no curation of its own.

use cosmwasm_std::{DepsMut, Env, MessageInfo, Response};
use tab_types::events::{key as k, kind};
use tab_types::vault::{params_problem, PendingParams, VaultParams, PARAMS_APPLY_GRACE_SECS};

use crate::emit::Ev;
use crate::error::ContractError;
use crate::peers;
use crate::state::{CONFIG, PENDING_PARAMS};

type Res = Result<Response, ContractError>;

pub fn propose(deps: DepsMut, env: Env, info: MessageInfo, params: VaultParams) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let registry = peers::registry_config(&deps.querier, &config.registry)?;
    if info.sender != registry.curation {
        return Err(ContractError::unauthorized(
            "only the registry's curation may propose vault parameters",
        ));
    }
    if let Some(problem) = params_problem(&params) {
        return Err(ContractError::invalid("params", problem));
    }
    let eta = env
        .block
        .time
        .seconds()
        .saturating_add(registry.timelock_secs);
    PENDING_PARAMS.save(
        deps.storage,
        &PendingParams {
            params: params.clone(),
            eta,
            proposed_by: registry.curation.clone(),
        },
    )?;
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PARAMS_PROPOSED)
            .a(k::PROPOSED_BY, &registry.curation)
            .a(k::ACCEPT_AFTER, eta.to_string())
            .params(&params)
            .done(),
    ))
}

pub fn apply(deps: DepsMut, env: Env, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    let pending = PENDING_PARAMS
        .may_load(deps.storage)?
        .ok_or(ContractError::NoPendingParams {})?;
    let now = env.block.time.seconds();
    if now < pending.eta {
        return Err(ContractError::ParamsNotReady { eta: pending.eta });
    }
    let expired_at = pending.eta.saturating_add(PARAMS_APPLY_GRACE_SECS);
    if now > expired_at {
        return Err(ContractError::ParamsExpired { expired_at });
    }
    let mut config = CONFIG.load(deps.storage)?;
    let curation = peers::registry_config(&deps.querier, &config.registry)?.curation;
    if curation != pending.proposed_by {
        return Err(ContractError::CurationChanged {});
    }
    config.params = pending.params;
    CONFIG.save(deps.storage, &config)?;
    PENDING_PARAMS.remove(deps.storage);
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PARAMS_SET)
            .params(&config.params)
            .done(),
    ))
}

pub fn cancel(deps: DepsMut, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let curation = peers::registry_config(&deps.querier, &config.registry)?.curation;
    if info.sender != curation {
        return Err(ContractError::unauthorized(
            "only the registry's curation may cancel proposed parameters",
        ));
    }
    if !PENDING_PARAMS.exists(deps.storage) {
        return Err(ContractError::NoPendingParams {});
    }
    PENDING_PARAMS.remove(deps.storage);
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PARAMS_CANCELLED)
            .a(k::BY, &info.sender)
            .done(),
    ))
}
