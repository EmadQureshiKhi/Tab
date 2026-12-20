#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    coins, to_json_binary, Addr, BankMsg, Binary, Deps, DepsMut, Env, MessageInfo, Order,
    OverflowError, OverflowOperation, Response, StdResult, Storage, Uint128,
};
use tab_types::accounts::is_blocked_module_account;
use tab_types::bond::{
    ConfigResponse, ExecuteMsg, FreeEntry, FreeResponse, FreeSumResponse, InstantiateMsg,
    LedgerResponse, QueryMsg, VaultProposal, MAX_FREE_SUM_SERVICES, MAX_NOTICE_SECS,
    VAULT_PROBE_DENOM, VAULT_PROBE_SERVICE_ID,
};
use tab_types::common::{is_valid_denom, is_valid_service_id, MigrateMsg};
use tab_types::events::{self, key, kind};
use tab_types::registry;
use tab_types::vault::VaultQueryMsg;

use crate::error::ContractError;
use crate::peers::{Billing, RegistryConfig, RequiredBond};
use crate::state::{Config, Position, BONDS, CONFIG};

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

fn addr(deps: Deps, field: &str, address: &str) -> Result<Addr, ContractError> {
    deps.api
        .addr_validate(address)
        .map_err(|_| ContractError::InvalidAddress {
            field: field.to_string(),
            address: address.to_string(),
        })
}

fn overflow(a: u64, b: u64) -> OverflowError {
    OverflowError::new(OverflowOperation::Add, a, b)
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let registry = addr(deps.as_ref(), "registry", &msg.registry)?;
    // Reading the registry's config both proves the address is a registry and
    // bounds the notice: no shorter than the longest settlement window, and
    // shorter than the registry's migrate delay, so an owner who starts
    // leaving when a migration is queued has the Bond out before it lands.
    let registry_config = registry_config(deps.as_ref(), &registry)?;
    let min = registry_config.max_settlement_window_secs;
    let max = match registry_config.migrate_delay_secs {
        Some(delay) => MAX_NOTICE_SECS.min(delay.saturating_sub(1)),
        None => MAX_NOTICE_SECS,
    };
    if msg.notice_secs < min || msg.notice_secs > max {
        return Err(ContractError::InvalidNotice {
            got: msg.notice_secs,
            min,
            max,
        });
    }
    CONFIG.save(
        deps.storage,
        &Config {
            registry,
            vault: None,
            proposed_vault: None,
            notice_secs: msg.notice_secs,
        },
    )?;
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
    // The layout never changes without a version bump, so at the same version
    // the config must still read with this code's layout. (0.1.0 and 0.2.0
    // share one layout.)
    if stored.version == CONTRACT_VERSION && CONFIG.load(deps.storage).is_err() {
        return Err(ContractError::MigrateLayout {
            version: stored.version,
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
        ExecuteMsg::Deposit { service_id } => deposit(deps, info, service_id),
        ExecuteMsg::RequestWithdraw {
            service_id,
            denom,
            amount,
        } => request_withdraw(deps, env, info, service_id, denom, amount),
        ExecuteMsg::CancelWithdraw { service_id, denom } => {
            cancel_withdraw(deps, info, service_id, denom)
        }
        ExecuteMsg::Withdraw { service_id, denom } => withdraw(deps, env, info, service_id, denom),
        ExecuteMsg::Take {
            service_id,
            denom,
            amount,
            to,
        } => take(deps, env, info, service_id, denom, amount, to),
        ExecuteMsg::ProposeVault { vault } => propose_vault(deps, env, info, vault),
        ExecuteMsg::AcceptVault {} => accept_vault(deps, env, info),
        ExecuteMsg::CancelVault {} => cancel_vault(deps, info),
    }
}

// ------------------------------------------------------------------ helpers

fn registry_config(deps: Deps, registry: &Addr) -> Result<RegistryConfig, ContractError> {
    Ok(deps
        .querier
        .query_wasm_smart(registry, &registry::QueryMsg::Config {})?)
}

/// The registry's curation right now. The bond keeps none of its own, so a
/// curation handover in the registry hands over the bond too.
fn current_curation(deps: Deps, config: &Config) -> Result<Addr, ContractError> {
    Ok(registry_config(deps, &config.registry)?.curation)
}

/// The service's owner and where it is paid in `denom`, from the registry's
/// `billing`, which never fails for an unknown service.
fn billing(
    deps: Deps,
    config: &Config,
    service_id: &str,
    denom: &str,
) -> Result<(Addr, Option<Addr>), ContractError> {
    let answer: Billing = deps.querier.query_wasm_smart(
        &config.registry,
        &registry::QueryMsg::Billing {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            tools: vec![],
        },
    )?;
    let service = answer
        .service
        .ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.to_string(),
        })?;
    Ok((service.owner, answer.collection))
}

/// Refuses anyone but the service's owner, as the registry records it now.
fn require_owner(
    deps: Deps,
    config: &Config,
    sender: &Addr,
    service_id: &str,
    denom: &str,
) -> Result<(), ContractError> {
    let (owner, _) = billing(deps, config, service_id, denom)?;
    if owner != *sender {
        return Err(ContractError::NotServiceOwner {
            service_id: service_id.to_string(),
        });
    }
    Ok(())
}

/// The position, or an empty one. A malformed service id or denom has none and
/// never reaches storage, so an oversized key cannot fail a query.
fn load_position(storage: &dyn Storage, service_id: &str, denom: &str) -> StdResult<Position> {
    if !is_valid_service_id(service_id) || !is_valid_denom(denom) {
        return Ok(Position::default());
    }
    Ok(BONDS
        .may_load(storage, (service_id, denom))?
        .unwrap_or_default())
}

/// What `vault` requires to stay free; a failed query aborts the call.
fn ask_vault(
    deps: Deps,
    vault: &Addr,
    service_id: &str,
    denom: &str,
) -> Result<Uint128, ContractError> {
    let answer: RequiredBond = deps.querier.query_wasm_smart(
        vault,
        &VaultQueryMsg::RequiredBond {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
        },
    )?;
    Ok(answer.required)
}

/// What the vault requires to stay free; zero while no vault is set. A failed
/// vault query aborts the call rather than counting as zero.
fn required_bond(
    deps: Deps,
    config: &Config,
    service_id: &str,
    denom: &str,
) -> Result<Uint128, ContractError> {
    match &config.vault {
        None => Ok(Uint128::zero()),
        Some(vault) => ask_vault(deps, vault, service_id, denom),
    }
}

/// A vault candidate must be a contract that answers `required_bond`, or a
/// mistaken address would block every withdrawal for good once set.
fn probe_vault(deps: Deps, vault: &Addr) -> Result<(), ContractError> {
    let not_a_vault = || ContractError::NotAVault {
        address: vault.to_string(),
    };
    deps.querier
        .query_wasm_contract_info(vault)
        .map_err(|_| not_a_vault())?;
    ask_vault(deps, vault, VAULT_PROBE_SERVICE_ID, VAULT_PROBE_DENOM).map_err(|_| not_a_vault())?;
    Ok(())
}

fn nonzero(amount: Uint128) -> Result<(), ContractError> {
    if amount.is_zero() {
        return Err(ContractError::ZeroAmount);
    }
    Ok(())
}

// ------------------------------------------------------------------ deposit

fn deposit(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
) -> Result<Response, ContractError> {
    let coin = cw_utils::one_coin(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let (_, collection) = billing(deps.as_ref(), &config, &service_id, &coin.denom)?;
    if collection.is_none() {
        return Err(ContractError::DenomNotAccepted {
            service_id,
            denom: coin.denom,
        });
    }
    let mut position = load_position(deps.storage, &service_id, &coin.denom)?;
    position.staked = position.staked.checked_add(coin.amount)?;
    let free = position.free()?;
    BONDS.save(deps.storage, (&service_id, &coin.denom), &position)?;

    let event = events::event(kind::BOND_DEPOSITED)
        .add_attribute(key::SERVICE_ID, &service_id)
        .add_attribute(key::DENOM, &coin.denom)
        .add_attribute(key::AMOUNT, coin.amount.to_string())
        .add_attribute(key::FROM, info.sender.as_str())
        .add_attribute(key::FREE, free.to_string());
    Ok(Response::new()
        .add_attribute("action", "deposit")
        .add_event(event))
}

// ------------------------------------------------------------------ withdrawals

fn request_withdraw(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    denom: String,
    amount: Uint128,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    nonzero(amount)?;
    let config = CONFIG.load(deps.storage)?;
    require_owner(deps.as_ref(), &config, &info.sender, &service_id, &denom)?;
    let mut position = load_position(deps.storage, &service_id, &denom)?;
    let free = position.free()?;
    if amount > free {
        return Err(ContractError::InsufficientFree { free, amount });
    }
    let free_after = free - amount;
    let required = required_bond(deps.as_ref(), &config, &service_id, &denom)?;
    if free_after < required {
        return Err(ContractError::BelowRequired {
            required,
            free_after,
        });
    }
    let now = env.block.time.seconds();
    let notice_ends = now
        .checked_add(config.notice_secs)
        .ok_or_else(|| overflow(now, config.notice_secs))?;
    position.pending = position.pending.checked_add(amount)?;
    position.notice_ends = Some(notice_ends);
    BONDS.save(deps.storage, (&service_id, &denom), &position)?;

    let event = events::event(kind::BOND_WITHDRAW_REQUESTED)
        .add_attribute(key::SERVICE_ID, &service_id)
        .add_attribute(key::DENOM, &denom)
        .add_attribute(key::AMOUNT, amount.to_string())
        .add_attribute(key::PENDING, position.pending.to_string())
        .add_attribute(key::NOTICE_ENDS, notice_ends.to_string())
        .add_attribute(key::FREE, position.free()?.to_string());
    Ok(Response::new()
        .add_attribute("action", "request_withdraw")
        .add_event(event))
}

fn cancel_withdraw(
    deps: DepsMut,
    info: MessageInfo,
    service_id: String,
    denom: String,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    require_owner(deps.as_ref(), &config, &info.sender, &service_id, &denom)?;
    let mut position = load_position(deps.storage, &service_id, &denom)?;
    if position.pending.is_zero() {
        return Err(ContractError::NothingPending);
    }
    let amount = position.pending;
    position.pending = Uint128::zero();
    position.notice_ends = None;
    BONDS.save(deps.storage, (&service_id, &denom), &position)?;

    let event = events::event(kind::BOND_WITHDRAW_CANCELLED)
        .add_attribute(key::SERVICE_ID, &service_id)
        .add_attribute(key::DENOM, &denom)
        .add_attribute(key::AMOUNT, amount.to_string())
        .add_attribute(key::FREE, position.free()?.to_string());
    Ok(Response::new()
        .add_attribute("action", "cancel_withdraw")
        .add_event(event))
}

fn withdraw(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    denom: String,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    require_owner(deps.as_ref(), &config, &info.sender, &service_id, &denom)?;
    let mut position = load_position(deps.storage, &service_id, &denom)?;
    let notice_ends = match position.notice_ends {
        Some(notice_ends) if !position.pending.is_zero() => notice_ends,
        _ => return Err(ContractError::NothingPending),
    };
    let now = env.block.time.seconds();
    if now < notice_ends {
        return Err(ContractError::NoticeRunning { notice_ends, now });
    }
    // The pending amount is already outside the free Bond; the requirement may
    // have grown since the request, so it is checked again on what stays.
    let free = position.free()?;
    let required = required_bond(deps.as_ref(), &config, &service_id, &denom)?;
    if free < required {
        return Err(ContractError::BelowRequired {
            required,
            free_after: free,
        });
    }
    let amount = position.pending;
    position.withdrawn = position.withdrawn.checked_add(amount)?;
    position.pending = Uint128::zero();
    position.notice_ends = None;
    BONDS.save(deps.storage, (&service_id, &denom), &position)?;

    let event = events::event(kind::BOND_WITHDRAWN)
        .add_attribute(key::SERVICE_ID, &service_id)
        .add_attribute(key::DENOM, &denom)
        .add_attribute(key::AMOUNT, amount.to_string())
        .add_attribute(key::TO, info.sender.as_str())
        .add_attribute(key::FREE, position.free()?.to_string());
    Ok(Response::new()
        .add_attribute("action", "withdraw")
        .add_message(BankMsg::Send {
            to_address: info.sender.into_string(),
            amount: coins(amount.u128(), denom),
        })
        .add_event(event))
}

// ------------------------------------------------------------------ vault

#[allow(clippy::too_many_arguments)]
fn take(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    denom: String,
    amount: Uint128,
    to: String,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    if config.vault.as_ref() != Some(&info.sender) {
        return Err(ContractError::NotVault);
    }
    nonzero(amount)?;
    let to = addr(deps.as_ref(), "recipient", &to)?;
    if to == env.contract.address {
        return Err(ContractError::RecipientIsBond);
    }
    if is_blocked_module_account(deps.api, to.as_str()) {
        return Err(ContractError::BlockedRecipient {
            address: to.into_string(),
        });
    }
    let mut position = load_position(deps.storage, &service_id, &denom)?;
    let free = position.free()?;
    // Free first, then the amount pending withdrawal: a requested withdrawal
    // stays first loss until it is paid out.
    let available = free.checked_add(position.pending)?;
    if amount > available {
        return Err(ContractError::InsufficientBond { available, amount });
    }
    let from_pending = amount.saturating_sub(free);
    position.pending = position.pending.checked_sub(from_pending)?;
    if position.pending.is_zero() {
        position.notice_ends = None;
    }
    position.taken = position.taken.checked_add(amount)?;
    BONDS.save(deps.storage, (&service_id, &denom), &position)?;

    let event = events::event(kind::BOND_TAKEN)
        .add_attribute(key::SERVICE_ID, &service_id)
        .add_attribute(key::DENOM, &denom)
        .add_attribute(key::AMOUNT, amount.to_string())
        .add_attribute(key::TO, to.as_str())
        .add_attribute(key::FREE, position.free()?.to_string())
        .add_attribute(key::PENDING, position.pending.to_string());
    Ok(Response::new()
        .add_attribute("action", "take")
        .add_message(BankMsg::Send {
            to_address: to.into_string(),
            amount: coins(amount.u128(), denom),
        })
        .add_event(event))
}

fn propose_vault(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    vault: String,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    if info.sender != current_curation(deps.as_ref(), &config)? {
        return Err(ContractError::NotCuration);
    }
    if config.vault.is_some() {
        return Err(ContractError::VaultAlreadySet);
    }
    let vault = addr(deps.as_ref(), "vault", &vault)?;
    probe_vault(deps.as_ref(), &vault)?;
    // Twice the notice plus one second: an owner who requests a withdrawal
    // within one notice of the proposal can withdraw strictly before the vault
    // can be accepted, so never in the same block as a take.
    let now = env.block.time.seconds();
    let delay = config
        .notice_secs
        .checked_mul(2)
        .and_then(|d| d.checked_add(1))
        .ok_or_else(|| overflow(config.notice_secs, config.notice_secs))?;
    let accept_after = now.checked_add(delay).ok_or_else(|| overflow(now, delay))?;
    let proposal = VaultProposal {
        vault,
        proposed_by: info.sender,
        accept_after,
    };
    let event = events::event(kind::VAULT_PROPOSED)
        .add_attribute(key::VAULT, proposal.vault.as_str())
        .add_attribute(key::PROPOSED_BY, proposal.proposed_by.as_str())
        .add_attribute(key::ACCEPT_AFTER, accept_after.to_string());
    config.proposed_vault = Some(proposal);
    CONFIG.save(deps.storage, &config)?;
    Ok(Response::new()
        .add_attribute("action", "propose_vault")
        .add_event(event))
}

fn accept_vault(deps: DepsMut, env: Env, info: MessageInfo) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    if config.vault.is_some() {
        return Err(ContractError::VaultAlreadySet);
    }
    let proposal = config
        .proposed_vault
        .clone()
        .ok_or(ContractError::NoVaultProposal)?;
    let now = env.block.time.seconds();
    if now < proposal.accept_after {
        return Err(ContractError::VaultDelayRunning {
            accept_after: proposal.accept_after,
            now,
        });
    }
    if current_curation(deps.as_ref(), &config)? != proposal.proposed_by {
        return Err(ContractError::CurationChanged);
    }
    probe_vault(deps.as_ref(), &proposal.vault)?;
    config.vault = Some(proposal.vault.clone());
    config.proposed_vault = None;
    CONFIG.save(deps.storage, &config)?;

    let event = events::event(kind::VAULT_SET).add_attribute(key::VAULT, proposal.vault.as_str());
    Ok(Response::new()
        .add_attribute("action", "accept_vault")
        .add_event(event))
}

fn cancel_vault(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    if info.sender != current_curation(deps.as_ref(), &config)? {
        return Err(ContractError::NotCuration);
    }
    let proposal = config
        .proposed_vault
        .take()
        .ok_or(ContractError::NoVaultProposal)?;
    CONFIG.save(deps.storage, &config)?;
    let event = events::event(kind::VAULT_PROPOSAL_CANCELLED)
        .add_attribute(key::VAULT, proposal.vault.as_str())
        .add_attribute(key::BY, info.sender.as_str());
    Ok(Response::new()
        .add_attribute("action", "cancel_vault")
        .add_event(event))
}

// ------------------------------------------------------------------ queries

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => {
            let config = CONFIG.load(deps.storage)?;
            to_json_binary(&ConfigResponse {
                registry: config.registry,
                vault: config.vault,
                proposed_vault: config.proposed_vault,
                notice_secs: config.notice_secs,
            })?
        }
        QueryMsg::Free { service_id, denom } => {
            let free = load_position(deps.storage, &service_id, &denom)?.free()?;
            to_json_binary(&FreeResponse {
                service_id,
                denom,
                free,
            })?
        }
        QueryMsg::FreeSum { service_ids, denom } => {
            to_json_binary(&free_sum(deps, service_ids, denom)?)?
        }
        QueryMsg::Ledger { service_id } => to_json_binary(&ledger(deps, service_id)?)?,
    })
}

fn free_sum(
    deps: Deps,
    service_ids: Vec<String>,
    denom: String,
) -> Result<FreeSumResponse, ContractError> {
    if service_ids.len() > MAX_FREE_SUM_SERVICES {
        return Err(ContractError::TooManyServices {
            got: service_ids.len(),
            max: MAX_FREE_SUM_SERVICES,
        });
    }
    let mut entries: Vec<FreeEntry> = Vec::with_capacity(service_ids.len());
    let mut total = Uint128::zero();
    for service_id in service_ids {
        if entries.iter().any(|e| e.service_id == service_id) {
            return Err(ContractError::DuplicateService { service_id });
        }
        let free = load_position(deps.storage, &service_id, &denom)?.free()?;
        total = total.checked_add(free)?;
        entries.push(FreeEntry { service_id, free });
    }
    Ok(FreeSumResponse {
        denom,
        entries,
        total,
    })
}

fn ledger(deps: Deps, service_id: String) -> Result<LedgerResponse, ContractError> {
    let mut positions = vec![];
    if is_valid_service_id(&service_id) {
        for item in BONDS
            .prefix(&service_id)
            .range(deps.storage, None, None, Order::Ascending)
        {
            let (denom, position) = item?;
            positions.push(position.to_response(&denom)?);
        }
    }
    Ok(LedgerResponse {
        service_id,
        positions,
    })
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
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.0.1").unwrap();
        migrate(deps.as_mut(), mock_env(), MigrateMsg {}).unwrap();
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }
}
