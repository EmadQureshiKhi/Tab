#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{Addr, Binary, Deps, DepsMut, Env, MessageInfo, Response};
use tab_types::accounts::is_blocked_module_account;
use tab_types::common::{is_valid_denom, MigrateMsg};
use tab_types::events::kind;
use tab_types::vault::{
    is_valid_share_name, is_valid_share_symbol, params_problem, ExecuteMsg, InstantiateMsg,
    QueryMsg,
};

use crate::emit::Ev;
use crate::error::ContractError;
use crate::finance::{self, Source};
use crate::state::{Config, Pool, Queue, CONFIG, EPOCH, POOL, PRICE_COUNT, QUEUE};
use crate::{lenders, params, peers, query as queries, shares};

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

fn addr(deps: &DepsMut, field: &str, address: &str) -> Result<Addr, ContractError> {
    deps.api
        .addr_validate(address)
        .map_err(|_| ContractError::invalid(field, format!("{address} is not a valid address")))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let registry = addr(&deps, "registry", &msg.registry)?;
    let book = addr(&deps, "book", &msg.book)?;
    let bond = addr(&deps, "bond", &msg.bond)?;
    let treasury = addr(&deps, "treasury", &msg.treasury)?;
    if is_blocked_module_account(deps.api, treasury.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: treasury.into_string(),
        });
    }
    for (field, a) in [
        ("registry", &registry),
        ("book", &book),
        ("bond", &bond),
        ("treasury", &treasury),
    ] {
        if *a == env.contract.address {
            return Err(ContractError::invalid(field, "may not be the vault itself"));
        }
    }
    if !is_valid_denom(&msg.denom) {
        return Err(ContractError::invalid("denom", "not a denom"));
    }
    if !is_valid_share_name(&msg.share_name) {
        return Err(ContractError::invalid("share_name", "3 to 50 characters"));
    }
    if !is_valid_share_symbol(&msg.share_symbol) {
        return Err(ContractError::invalid(
            "share_symbol",
            "3 to 12 letters or -",
        ));
    }
    if msg.share_decimals > 18 {
        return Err(ContractError::invalid("share_decimals", "at most 18"));
    }
    if let Some(problem) = params_problem(&msg.params) {
        return Err(ContractError::invalid("params", problem));
    }
    // Reading the registry's config proves it is a registry; the vault
    // reads curation and the timelock from it live.
    peers::registry_config(&deps.querier, &registry)?;

    CONFIG.save(
        deps.storage,
        &Config {
            registry,
            book,
            bond,
            treasury,
            denom: msg.denom,
            params: msg.params.clone(),
        },
    )?;
    POOL.save(deps.storage, &Pool::default())?;
    QUEUE.save(deps.storage, &Queue::default())?;
    EPOCH.save(deps.storage, &0)?;
    PRICE_COUNT.save(deps.storage, &0)?;
    shares::save_token_info(
        deps.storage,
        msg.share_name,
        msg.share_symbol,
        msg.share_decimals,
    )?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("version", CONTRACT_VERSION)
        .add_event(Ev::new(kind::VAULT_PARAMS_SET).params(&msg.params).done()))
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
    match msg {
        ExecuteMsg::Deposit {} => lenders::deposit(deps, env, info),
        ExecuteMsg::RequestRedeem { shares } => lenders::request_redeem(deps, env, info, shares),
        ExecuteMsg::Withdraw { limit } => lenders::withdraw(deps, info, limit),
        ExecuteMsg::ProcessQueue { limit } => lenders::process_queue(deps, info, limit),
        ExecuteMsg::ClaimRecovery { write_down_id } => {
            lenders::claim_recovery(deps, info, write_down_id)
        }
        ExecuteMsg::Advance {
            service_id,
            did,
            denom,
            through_seq,
        } => finance::advance(deps, env, info, service_id, did, denom, through_seq),
        ExecuteMsg::PayService { service_id } => finance::pay_service(deps, env, info, service_id),
        ExecuteMsg::RecoverDispute {
            did,
            service_id,
            seq,
        } => finance::recover_dispute(deps, env, info, did, service_id, seq),
        ExecuteMsg::WriteDown {
            did,
            service_id,
            seq,
        } => finance::write_down(deps, env, info, did, service_id, seq),
        ExecuteMsg::OnSettlement {
            did,
            service_id,
            denom: _,
            through_seq,
        } => finance::collect(
            deps,
            env,
            info,
            did,
            service_id,
            through_seq,
            Source::Settlement,
        ),
        ExecuteMsg::OnDisputeRelease {
            did,
            service_id,
            denom: _,
            seq,
        } => finance::collect(
            deps,
            env,
            info,
            did,
            service_id,
            seq,
            Source::DisputeRelease,
        ),
        ExecuteMsg::OnDisputeRefund {
            did,
            service_id,
            denom: _,
            seq,
        } => finance::on_dispute_refund(deps, env, info, did, service_id, seq),
        ExecuteMsg::ProposeParams { params: p } => params::propose(deps, env, info, p),
        ExecuteMsg::ApplyParams {} => params::apply(deps, env, info),
        ExecuteMsg::CancelParams {} => params::cancel(deps, info),
        ExecuteMsg::Transfer { recipient, amount } => {
            shares::transfer(deps, env, info, recipient, amount)
        }
        ExecuteMsg::Send {
            contract,
            amount,
            msg,
        } => shares::send(deps, env, info, contract, amount, msg),
        ExecuteMsg::IncreaseAllowance {
            spender,
            amount,
            expires,
        } => shares::increase_allowance(deps, env, info, spender, amount, expires),
        ExecuteMsg::DecreaseAllowance {
            spender,
            amount,
            expires,
        } => shares::decrease_allowance(deps, env, info, spender, amount, expires),
        ExecuteMsg::TransferFrom {
            owner,
            recipient,
            amount,
        } => shares::transfer_from(deps, env, info, owner, recipient, amount),
        ExecuteMsg::SendFrom {
            owner,
            contract,
            amount,
            msg,
        } => shares::send_from(deps, env, info, owner, contract, amount, msg),
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    queries::query(deps, env, msg)
}
