//! The vault address, set once in two steps: curation (read live from the
//! registry) proposes it, and anyone accepts it once the registry's timelock
//! in force at the proposal has passed, so a vault can never appear at once.
//! Curation may cancel a proposal before it is accepted.

use cosmwasm_std::{DepsMut, Env, MessageInfo, Response};
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::PendingVault;
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::emit::Ev;
use crate::error::ContractError;
use crate::external;
use crate::settlement::is_tab_contract;
use crate::state::{CONFIG, PENDING_VAULT};

type Res = Result<Response<MeMsg>, ContractError>;

/// cw2 names of the Tab contracts that are never a vault.
const OTHER_TAB_CONTRACTS: [&str; 4] = ["tab-book", "tab-registry", "tab-bond", "tab-rounds"];

fn require_curation(
    deps: &DepsMut,
    info: &MessageInfo,
    action: &str,
) -> Result<external::RegistryConfig, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let registry = external::registry_config(&deps.querier, &config.registry)?;
    if info.sender != registry.curation {
        return Err(ContractError::unauthorized(format!(
            "only curation may {action}"
        )));
    }
    Ok(registry)
}

pub fn propose_vault(deps: DepsMut, env: Env, info: MessageInfo, vault: String) -> Res {
    cw_utils::nonpayable(&info)?;
    let registry = require_curation(&deps, &info, "propose the vault")?;
    let config = CONFIG.load(deps.storage)?;
    if config.vault.is_some() {
        return Err(ContractError::VaultAlreadySet {});
    }
    let vault = deps.api.addr_validate(&vault)?;
    if is_blocked_module_account(deps.api, vault.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: vault.to_string(),
        });
    }
    // The book, registry and bond by address; other Tab contracts (rounds)
    // by their cw2 name, since the book does not know their addresses. The
    // registry's `tab_contracts` is not a refusal here: a vault belongs there.
    if is_tab_contract(&config, &env.contract.address, &[], &vault) {
        return Err(ContractError::TabContractDestination {
            address: vault.to_string(),
        });
    }
    if deps.querier.query_wasm_contract_info(&vault).is_err() {
        return Err(ContractError::NotAContract {
            address: vault.to_string(),
        });
    }
    if let Ok(version) = cw2::query_contract_info(&deps.querier, &vault) {
        if OTHER_TAB_CONTRACTS.contains(&version.contract.as_str()) {
            return Err(ContractError::TabContractDestination {
                address: vault.to_string(),
            });
        }
    }
    let eta = env
        .block
        .time
        .seconds()
        .saturating_add(registry.timelock_secs);
    PENDING_VAULT.save(
        deps.storage,
        &PendingVault {
            vault: vault.clone(),
            eta,
            proposed_by: registry.curation,
        },
    )?;
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PROPOSED)
            .a(k::VAULT, &vault)
            .a(k::PROPOSED_BY, &info.sender)
            .a(k::ACCEPT_AFTER, eta.to_string())
            .done(),
    ))
}

pub fn accept_vault(deps: DepsMut, env: Env, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    let pending = PENDING_VAULT
        .may_load(deps.storage)?
        .ok_or(ContractError::NoPendingVault {})?;
    if env.block.time.seconds() < pending.eta {
        return Err(ContractError::VaultNotReady { eta: pending.eta });
    }
    let mut config = CONFIG.load(deps.storage)?;
    if config.vault.is_some() {
        return Err(ContractError::VaultAlreadySet {});
    }
    // A proposal stands only while the curation that made it is still curation.
    let curation = external::registry_config(&deps.querier, &config.registry)?.curation;
    if curation != pending.proposed_by {
        return Err(ContractError::CurationChanged {});
    }
    config.vault = Some(pending.vault.clone());
    CONFIG.save(deps.storage, &config)?;
    PENDING_VAULT.remove(deps.storage);
    Ok(Response::new().add_event(Ev::new(kind::VAULT_SET).a(k::VAULT, &pending.vault).done()))
}

pub fn cancel_vault(deps: DepsMut, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    require_curation(&deps, &info, "cancel the vault")?;
    let pending = PENDING_VAULT
        .may_load(deps.storage)?
        .ok_or(ContractError::NoPendingVault {})?;
    PENDING_VAULT.remove(deps.storage);
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PROPOSAL_CANCELLED)
            .a(k::VAULT, &pending.vault)
            .a(k::BY, &info.sender)
            .done(),
    ))
}
