#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    coins, to_json_binary, Addr, BankMsg, Binary, Deps, DepsMut, Env, Event, MessageInfo, Order,
    OverflowError, OverflowOperation, Response, StdResult, Storage, Uint128,
};
use tab_types::accounts::is_blocked_module_account;
use tab_types::bond::{
    ConfigResponse, ExecuteMsg, FreeEntry, FreeResponse, FreeSumResponse, InstantiateMsg,
    LedgerResponse, MigrateMsg, QueryMsg, VaultProposal, VaultRemoval, MAX_FREE_SUM_SERVICES,
    MAX_NOTICE_SECS, MAX_RETIRING, VAULT_PROBE_DENOM, VAULT_PROBE_SERVICE_ID,
};
use tab_types::common::{is_valid_denom, is_valid_service_id};
use tab_types::events::{self, key, kind};
use tab_types::registry;
use tab_types::vault::VaultQueryMsg;

use crate::error::ContractError;
use crate::peers::{Billing, RegistryConfig, RequiredBond, VaultPool, VaultPoolQuery};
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

/// A credit grace shorter than the notice, so a pending amount always stops
/// counting toward credit before it can be withdrawn.
fn credit_grace(grace: u64, notice: u64) -> Result<(), ContractError> {
    if grace >= notice {
        return Err(ContractError::InvalidCreditGrace { got: grace, notice });
    }
    Ok(())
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
    // short enough that the slowest exit, a withdrawal while the vault does
    // not answer (a vault proposal accepted at twice the notice plus one
    // second), stays shorter than the registry's migrate delay, so an owner
    // who starts leaving when a migration is queued has the Bond out before
    // it lands: `2 * notice + 1 < migrate_delay_secs`.
    let registry_config = registry_config(deps.as_ref(), &registry)?;
    let min = registry_config.max_settlement_window_secs;
    let max = match registry_config.migrate_delay_secs {
        Some(delay) => MAX_NOTICE_SECS.min(delay.saturating_sub(2) / 2),
        None => MAX_NOTICE_SECS,
    };
    if msg.notice_secs < min || msg.notice_secs > max {
        return Err(ContractError::InvalidNotice {
            got: msg.notice_secs,
            min,
            max,
        });
    }
    credit_grace(msg.credit_grace_secs, msg.notice_secs)?;
    CONFIG.save(
        deps.storage,
        &Config {
            registry,
            vault: None,
            proposed_vault: None,
            notice_secs: msg.notice_secs,
            retiring: vec![],
            proposed_removal: None,
            credit_grace_secs: msg.credit_grace_secs,
        },
    )?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("version", CONTRACT_VERSION))
}

/// Accepts only state written by this contract, at the same or an older
/// version. From before 0.4.0 it sets the credit grace `msg` must give and
/// drops a vault proposal still waiting, which curation proposes again under
/// the longer wait; from 0.4.0 on the grace is fixed and `msg` must not give it.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, msg: MigrateMsg) -> Result<Response, ContractError> {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::WrongContract {
            expected: CONTRACT_NAME.to_string(),
            found: stored.contract,
        });
    }
    // The layout never changes without a version bump, so at the same version
    // the config must still read with this code's layout. (0.3.0 adds
    // `retiring` to the config, read as empty from before; 0.4.0 adds
    // `credit_grace_secs`, set here.)
    if stored.version == CONTRACT_VERSION && CONFIG.load(deps.storage).is_err() {
        return Err(ContractError::MigrateLayout {
            version: stored.version,
        });
    }
    let old = cw2::ensure_from_older_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    let mismatch = |reason: &str| ContractError::MigrateMsgMismatch {
        stored: stored.version.clone(),
        reason: reason.to_string(),
    };
    let mut response = Response::new()
        .add_attribute("action", "migrate")
        .add_attribute("version", CONTRACT_VERSION);
    if (old.major, old.minor, old.patch) < (0, 4, 0) {
        let grace = msg
            .credit_grace_secs
            .ok_or_else(|| mismatch("needs credit_grace_secs"))?;
        let mut config = CONFIG.load(deps.storage)?;
        credit_grace(grace, config.notice_secs)?;
        config.credit_grace_secs = grace;
        // A proposal made under the shorter wait would otherwise be accepted
        // before the registry's migrate delay has passed.
        if let Some(dropped) = config.proposed_vault.take() {
            response = response.add_attribute("dropped_vault_proposal", dropped.vault.as_str());
        }
        CONFIG.save(deps.storage, &config)?;
    } else if msg.credit_grace_secs.is_some() {
        return Err(mismatch("cannot change credit_grace_secs"));
    }
    Ok(response)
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
        ExecuteMsg::ReleaseVaults {} => release_vaults(deps, info),
        ExecuteMsg::ProposeRemoval {
            vault,
            service_id,
            denom,
        } => propose_removal(deps, env, info, vault, service_id, denom),
        ExecuteMsg::RemoveVault {} => remove_vault(deps, env, info),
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

/// What the vaults require to stay free.
struct Requirement {
    /// The sum of the answers of every vault that answered, each capped at the
    /// Bond (`bond`, free plus pending), and the sum capped at the Bond too: no
    /// vault can need more than the whole Bond, so an answer above it holds
    /// the whole Bond, never nothing.
    answered: Uint128,
    /// Whether a vault's query failed. Its answer is unknown, never zero: each
    /// caller decides how long it waits on it, and the other vaults' answers
    /// count regardless.
    unanswered: bool,
}

/// What the vault and every replaced vault still holding exposure require;
/// zero with none. `removed` is a retiring vault whose removal is in force
/// (see [`removal_in_force`]) and no longer counts.
fn required_bond(
    deps: Deps,
    config: &Config,
    removed: Option<&Addr>,
    service_id: &str,
    denom: &str,
    bond: Uint128,
) -> Requirement {
    let mut answered = Uint128::zero();
    let mut unanswered = false;
    let retiring = config.retiring.iter().filter(|v| Some(*v) != removed);
    for vault in config.vault.iter().chain(retiring) {
        match ask_vault(deps, vault, service_id, denom) {
            Ok(answer) => answered = answered.saturating_add(answer.min(bond)),
            Err(_) => unanswered = true,
        }
    }
    Requirement {
        answered: answered.min(bond),
        unanswered,
    }
}

/// Whether `vault` answers as a vault must for `service_id` in `denom`: it
/// answers, and never more than that service's Bond there (free plus
/// pending), which no vault needs (a vault caps its own answer at it).
fn answers_as_vault(
    deps: Deps,
    vault: &Addr,
    service_id: &str,
    denom: &str,
) -> Result<bool, ContractError> {
    let position = load_position(deps.storage, service_id, denom)?;
    let bond = position.free()?.checked_add(position.pending)?;
    Ok(matches!(
        ask_vault(deps, vault, service_id, denom),
        Ok(required) if required <= bond
    ))
}

/// Whether `sender` may take from Bonds: the vault, or a replaced one still
/// holding exposure whose removal is not in force.
fn may_take(config: &Config, removed: Option<&Addr>, sender: &Addr) -> bool {
    config.vault.as_ref() == Some(sender)
        || (config.retiring.contains(sender) && removed != Some(sender))
}

/// The retiring vault whose proposed removal is in force now, without anyone
/// calling `remove_vault`: its delay has passed, curation is still the one
/// that proposed it, it is still retiring and, for a removal shown on a
/// witness, it still does not answer as a vault must there. So once curation
/// proposes it, an owner's exit needs nobody after the delay.
fn removal_in_force(deps: Deps, config: &Config, now: u64) -> Result<Option<Addr>, ContractError> {
    let Some(removal) = &config.proposed_removal else {
        return Ok(None);
    };
    if now < removal.remove_after || !config.retiring.contains(&removal.vault) {
        return Ok(None);
    }
    if current_curation(deps, config)? != removal.proposed_by {
        return Ok(None);
    }
    if removal.witnessed
        && answers_as_vault(deps, &removal.vault, &removal.service_id, &removal.denom)?
    {
        return Ok(None);
    }
    Ok(Some(removal.vault.clone()))
}

/// Drops every retiring vault whose pool reports nothing advanced and nothing
/// owed back (`advanced` and `clawback` zero); a vault that does not answer
/// stays. Returns the release events. Run by `release_vaults` and before
/// every withdrawal request and withdrawal, so an empty vault never holds a
/// Bond waiting for someone to release it.
fn release_empty(deps: Deps, config: &mut Config) -> Vec<Event> {
    let mut released = vec![];
    for vault in config.retiring.clone() {
        let pool: Result<VaultPool, _> = deps
            .querier
            .query_wasm_smart(&vault, &VaultPoolQuery::Pool {});
        if matches!(pool, Ok(p) if p.advanced.is_zero() && p.clawback.is_zero()) {
            released.push(vault);
        }
    }
    config.retiring.retain(|v| !released.contains(v));
    clear_stale_removal(config);
    released
        .iter()
        .map(|v| events::event(kind::VAULT_RELEASED).add_attribute(key::VAULT, v.as_str()))
        .collect()
}

/// A vault candidate must be a contract that answers `required_bond`, or a
/// mistaken address would block every withdrawal for good once set; and its
/// admin must be the registry, so curation can always migrate it, even one
/// that answers like a vault while holding Bonds it should not.
fn probe_vault(deps: Deps, config: &Config, vault: &Addr) -> Result<(), ContractError> {
    let not_a_vault = || ContractError::NotAVault {
        address: vault.to_string(),
    };
    let info = deps
        .querier
        .query_wasm_contract_info(vault)
        .map_err(|_| not_a_vault())?;
    ask_vault(deps, vault, VAULT_PROBE_SERVICE_ID, VAULT_PROBE_DENOM).map_err(|_| not_a_vault())?;
    if info.admin.as_deref() != Some(config.registry.as_str()) {
        return Err(ContractError::VaultAdminNotRegistry {
            address: vault.to_string(),
        });
    }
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
    let mut config = CONFIG.load(deps.storage)?;
    require_owner(deps.as_ref(), &config, &info.sender, &service_id, &denom)?;
    let released = release_empty(deps.as_ref(), &mut config);
    if !released.is_empty() {
        CONFIG.save(deps.storage, &config)?;
    }
    let removed = removal_in_force(deps.as_ref(), &config, env.block.time.seconds())?;
    let mut position = load_position(deps.storage, &service_id, &denom)?;
    let free = position.free()?;
    if amount > free {
        return Err(ContractError::InsufficientFree { free, amount });
    }
    let free_after = free - amount;
    // A request moves nothing out of reach: the pending amount stays first
    // loss until it is paid out. So a vault that does not answer counts as
    // requiring nothing here, and the owner's exit starts regardless of it;
    // every vault that answers still counts.
    let bond = free.checked_add(position.pending)?;
    let required = required_bond(
        deps.as_ref(),
        &config,
        removed.as_ref(),
        &service_id,
        &denom,
        bond,
    )
    .answered;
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
        .add_events(released)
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
    let mut config = CONFIG.load(deps.storage)?;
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
    // A vault that does not answer holds the withdrawal for one more notice
    // (time for curation to replace it), then counts as requiring nothing: an
    // owner's exit never depends on a broken vault for good. Every vault that
    // answers still counts.
    let bond = free.checked_add(position.pending)?;
    let released = release_empty(deps.as_ref(), &mut config);
    if !released.is_empty() {
        CONFIG.save(deps.storage, &config)?;
    }
    let removed = removal_in_force(deps.as_ref(), &config, now)?;
    let requirement = required_bond(
        deps.as_ref(),
        &config,
        removed.as_ref(),
        &service_id,
        &denom,
        bond,
    );
    if requirement.unanswered {
        let until = notice_ends.saturating_add(config.notice_secs);
        if now < until {
            return Err(ContractError::VaultUnresponsive { until });
        }
    }
    let required = requirement.answered;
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
        .add_events(released)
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
    // A registry that cannot be read leaves every retiring vault taking.
    let removed =
        removal_in_force(deps.as_ref(), &config, env.block.time.seconds()).unwrap_or(None);
    if !may_take(&config, removed.as_ref(), &info.sender) {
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
    let registry = registry_config(deps.as_ref(), &config.registry)?;
    if info.sender != registry.curation {
        return Err(ContractError::NotCuration);
    }
    let vault = addr(deps.as_ref(), "vault", &vault)?;
    // A set vault may be replaced (a broken one must not lock anything for
    // good), through the same proposal and delay.
    if config.vault.as_ref() == Some(&vault) {
        return Err(ContractError::VaultAlreadySet);
    }
    probe_vault(deps.as_ref(), &config, &vault)?;
    // Twice the notice plus one second: an owner who requests a withdrawal
    // within one notice of the proposal can withdraw strictly before the vault
    // can be accepted, so never in the same block as a take. And at least the
    // registry's migrate delay: a vault can take from Bonds, so it never
    // arrives sooner than a code upgrade could (a registry before 0.2.0 has
    // no migrate delay).
    let now = env.block.time.seconds();
    let migrate_delay = registry.migrate_delay_secs.unwrap_or(0);
    let delay = config
        .notice_secs
        .checked_mul(2)
        .and_then(|d| d.checked_add(1))
        .ok_or_else(|| overflow(config.notice_secs, config.notice_secs))?
        .max(migrate_delay);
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
    probe_vault(deps.as_ref(), &config, &proposal.vault)?;
    // A replaced vault keeps its requirement and its takes until it is empty.
    if let Some(old) = config.vault.take() {
        if !config.retiring.contains(&old) {
            if config.retiring.len() >= MAX_RETIRING {
                return Err(ContractError::TooManyRetiring { max: MAX_RETIRING });
            }
            config.retiring.push(old);
        }
    }
    config.retiring.retain(|v| *v != proposal.vault);
    clear_stale_removal(&mut config);
    config.vault = Some(proposal.vault.clone());
    config.proposed_vault = None;
    CONFIG.save(deps.storage, &config)?;

    let event = events::event(kind::VAULT_SET).add_attribute(key::VAULT, proposal.vault.as_str());
    Ok(Response::new()
        .add_attribute("action", "accept_vault")
        .add_event(event))
}

/// Drops every replaced vault whose pool reports nothing advanced and
/// nothing owed back (`advanced` and `clawback` zero). Anyone. A vault that
/// does not answer stays.
fn release_vaults(deps: DepsMut, info: MessageInfo) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    let released = release_empty(deps.as_ref(), &mut config);
    if released.is_empty() {
        return Err(ContractError::NothingToRelease);
    }
    CONFIG.save(deps.storage, &config)?;
    Ok(Response::new()
        .add_attribute("action", "release_vaults")
        .add_events(released))
}

/// Drops a removal proposal whose vault is no longer retiring, so it can
/// never apply at once if that vault were ever retiring again.
fn clear_stale_removal(config: &mut Config) {
    if let Some(removal) = &config.proposed_removal {
        if !config.retiring.contains(&removal.vault) {
            config.proposed_removal = None;
        }
    }
}

/// Curation proposes to stop holding a retiring vault. When the witness shows
/// it does not answer as a vault must, after one notice; otherwise after the
/// registry's migrate delay, the time curation would need to migrate it, so
/// a vault that answers like an honest one while holding Bonds is freed even
/// once the registry has renounced upgrades, and an honest one keeps its
/// cover no shorter than curation could already end it.
fn propose_removal(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    vault: String,
    service_id: String,
    denom: String,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    if info.sender != current_curation(deps.as_ref(), &config)? {
        return Err(ContractError::NotCuration);
    }
    let vault = addr(deps.as_ref(), "vault", &vault)?;
    if !is_valid_service_id(&service_id) || !is_valid_denom(&denom) {
        return Err(ContractError::InvalidWitness);
    }
    if !config.retiring.contains(&vault) {
        return Err(ContractError::NotRetiring {
            address: vault.into_string(),
        });
    }
    let witnessed = !answers_as_vault(deps.as_ref(), &vault, &service_id, &denom)?;
    let delay = if witnessed {
        config.notice_secs
    } else {
        registry_config(deps.as_ref(), &config.registry)?
            .migrate_delay_secs
            .unwrap_or(MAX_NOTICE_SECS)
            .max(config.notice_secs)
    };
    let now = env.block.time.seconds();
    let remove_after = now.checked_add(delay).ok_or_else(|| overflow(now, delay))?;
    let removal = VaultRemoval {
        vault,
        service_id,
        denom,
        witnessed,
        proposed_by: info.sender,
        remove_after,
    };
    let event = events::event(kind::VAULT_REMOVAL_PROPOSED)
        .add_attribute(key::VAULT, removal.vault.as_str())
        .add_attribute(key::SERVICE_ID, &removal.service_id)
        .add_attribute(key::DENOM, &removal.denom)
        .add_attribute(key::WITNESSED, removal.witnessed.to_string())
        .add_attribute(key::PROPOSED_BY, removal.proposed_by.as_str())
        .add_attribute(key::REMOVE_AFTER, remove_after.to_string());
    config.proposed_removal = Some(removal);
    CONFIG.save(deps.storage, &config)?;
    Ok(Response::new()
        .add_attribute("action", "propose_removal")
        .add_event(event))
}

/// Removes the proposed retiring vault for good once its removal is in force
/// (its delay passed and, for a witnessed one, it still does not answer as a
/// vault must on the witness). Anyone; the removal already applies to every
/// withdrawal and take before this call.
fn remove_vault(deps: DepsMut, env: Env, info: MessageInfo) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let mut config = CONFIG.load(deps.storage)?;
    let removal = config
        .proposed_removal
        .clone()
        .ok_or(ContractError::NoRemovalProposal)?;
    let now = env.block.time.seconds();
    if now < removal.remove_after {
        return Err(ContractError::RemovalDelayRunning {
            remove_after: removal.remove_after,
            now,
        });
    }
    if current_curation(deps.as_ref(), &config)? != removal.proposed_by {
        return Err(ContractError::CurationChanged);
    }
    if !config.retiring.contains(&removal.vault) {
        return Err(ContractError::NotRetiring {
            address: removal.vault.into_string(),
        });
    }
    if removal.witnessed
        && answers_as_vault(
            deps.as_ref(),
            &removal.vault,
            &removal.service_id,
            &removal.denom,
        )?
    {
        return Err(ContractError::VaultAnswers {
            address: removal.vault.into_string(),
        });
    }
    config.retiring.retain(|v| *v != removal.vault);
    config.proposed_removal = None;
    CONFIG.save(deps.storage, &config)?;
    let event = events::event(kind::VAULT_REMOVED)
        .add_attribute(key::VAULT, removal.vault.as_str())
        .add_attribute(key::BY, info.sender.as_str());
    Ok(Response::new()
        .add_attribute("action", "remove_vault")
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
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => {
            let config = CONFIG.load(deps.storage)?;
            // A vault whose removal is in force is no longer retiring, before
            // anyone records it: a vault reading this never asks for a take
            // the bond would refuse.
            let removed = removal_in_force(deps, &config, env.block.time.seconds()).unwrap_or(None);
            let retiring = config
                .retiring
                .iter()
                .filter(|v| Some(*v) != removed.as_ref())
                .cloned()
                .collect();
            to_json_binary(&ConfigResponse {
                registry: config.registry,
                vault: config.vault,
                proposed_vault: config.proposed_vault,
                notice_secs: config.notice_secs,
                credit_grace_secs: config.credit_grace_secs,
                retiring,
                proposed_removal: config.proposed_removal,
            })?
        }
        QueryMsg::Free { service_id, denom } => {
            let position = load_position(deps.storage, &service_id, &denom)?;
            to_json_binary(&FreeResponse {
                free: position.free()?,
                credit: credit_of(deps, &mut None, &position, &env)?,
                service_id,
                denom,
            })?
        }
        QueryMsg::FreeSum { service_ids, denom } => {
            to_json_binary(&free_sum(deps, &env, service_ids, denom)?)?
        }
        QueryMsg::Ledger { service_id } => to_json_binary(&ledger(deps, service_id)?)?,
    })
}

/// What a position counts toward credit now (see `Position::credit`). The
/// config is read, once into `config`, only for a position with an amount
/// pending.
fn credit_of(
    deps: Deps,
    config: &mut Option<Config>,
    position: &Position,
    env: &Env,
) -> Result<Uint128, ContractError> {
    if position.notice_ends.is_none() {
        return Ok(position.free()?);
    }
    if config.is_none() {
        *config = Some(CONFIG.load(deps.storage)?);
    }
    let Some(config) = config.as_ref() else {
        return Ok(position.free()?);
    };
    Ok(position.credit(
        env.block.time.seconds(),
        config.notice_secs,
        config.credit_grace_secs,
    )?)
}

fn free_sum(
    deps: Deps,
    env: &Env,
    service_ids: Vec<String>,
    denom: String,
) -> Result<FreeSumResponse, ContractError> {
    if service_ids.len() > MAX_FREE_SUM_SERVICES {
        return Err(ContractError::TooManyServices {
            got: service_ids.len(),
            max: MAX_FREE_SUM_SERVICES,
        });
    }
    let mut config = None;
    let mut entries: Vec<FreeEntry> = Vec::with_capacity(service_ids.len());
    let mut total = Uint128::zero();
    for service_id in service_ids {
        if entries.iter().any(|e| e.service_id == service_id) {
            return Err(ContractError::DuplicateService { service_id });
        }
        let position = load_position(deps.storage, &service_id, &denom)?;
        let free = position.free()?;
        total = total.checked_add(free)?;
        entries.push(FreeEntry {
            service_id,
            free,
            credit: credit_of(deps, &mut config, &position, env)?,
        });
    }
    Ok(FreeSumResponse {
        denom,
        entries,
        total,
    })
}

fn ledger(deps: Deps, service_id: String) -> Result<LedgerResponse, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let mut positions = vec![];
    if is_valid_service_id(&service_id) {
        for item in BONDS
            .prefix(&service_id)
            .range(deps.storage, None, None, Order::Ascending)
        {
            let (denom, position) = item?;
            positions.push(position.to_response(
                &denom,
                config.notice_secs,
                config.credit_grace_secs,
            )?);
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
    use crate::state::BONDS;

    #[test]
    fn migrate_refuses_another_contract_and_an_older_version() {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, "other", CONTRACT_VERSION).unwrap();
        assert!(matches!(
            migrate(deps.as_mut(), mock_env(), MigrateMsg::default()),
            Err(ContractError::WrongContract { .. })
        ));
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "99.0.0").unwrap();
        let err = migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap_err();
        assert!(
            err.to_string()
                .contains("Cannot migrate from newer version"),
            "{err}"
        );
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.0.1").unwrap();
        CONFIG
            .save(
                &mut deps.storage,
                &Config {
                    registry: cosmwasm_std::Addr::unchecked("registry"),
                    vault: None,
                    proposed_vault: None,
                    notice_secs: 840,
                    retiring: vec![],
                    proposed_removal: None,
                    credit_grace_secs: 0,
                },
            )
            .unwrap();
        migrate(
            deps.as_mut(),
            mock_env(),
            MigrateMsg {
                credit_grace_secs: Some(300),
            },
        )
        .unwrap();
        assert_eq!(
            cw2::get_contract_version(&deps.storage).unwrap().version,
            CONTRACT_VERSION
        );
    }

    /// The live 0.3.0 configs, as `config` answers them on each network.
    const TESTNET_0_3_0: &str = r#"{"registry":"me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0","vault":"me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd","proposed_vault":null,"notice_secs":840,"retiring":[],"proposed_removal":null}"#;
    const MAINNET_0_3_0: &str = r#"{"registry":"me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4","vault":null,"proposed_vault":null,"notice_secs":993600,"retiring":[],"proposed_removal":null}"#;

    /// A 0.3.0 store: `config`, and one position of 1,000 with 400 pending
    /// from a request `requested_secs_ago` before `mock_env`'s time.
    fn stored_0_3_0(
        config: &str,
        notice_secs: u64,
        requested_secs_ago: u64,
    ) -> cosmwasm_std::OwnedDeps<
        cosmwasm_std::MemoryStorage,
        cosmwasm_std::testing::MockApi,
        cosmwasm_std::testing::MockQuerier,
    > {
        let mut deps = mock_dependencies();
        cw2::set_contract_version(&mut deps.storage, CONTRACT_NAME, "0.3.0").unwrap();
        deps.storage.set(CONFIG.as_slice(), config.as_bytes());
        let notice_ends = mock_env().block.time.seconds() - requested_secs_ago + notice_secs;
        let position = format!(
            r#"{{"staked":"1000","withdrawn":"0","taken":"0","pending":"400","notice_ends":{notice_ends}}}"#
        );
        deps.storage
            .set(&BONDS.key(("tab.demo.a", "umec")), position.as_bytes());
        deps
    }

    fn credit_now(deps: Deps) -> (Uint128, Uint128) {
        let answer: FreeSumResponse = cosmwasm_std::from_json(
            query(
                deps,
                mock_env(),
                QueryMsg::FreeSum {
                    service_ids: vec!["tab.demo.a".into()],
                    denom: "umec".into(),
                },
            )
            .unwrap(),
        )
        .unwrap();
        (answer.entries[0].free, answer.entries[0].credit)
    }

    /// Each network's 0.3.0 store gains the credit grace the migrate message
    /// must give, shorter than its notice. A withdrawal pending from before
    /// counts toward credit until the grace after its own request.
    #[test]
    fn migrate_from_0_3_0_sets_the_credit_grace() {
        for (config, notice, grace) in
            [(TESTNET_0_3_0, 840, 300), (MAINNET_0_3_0, 993_600, 259_200)]
        {
            let refused = |msg: MigrateMsg| -> ContractError {
                let mut deps = stored_0_3_0(config, notice, 10);
                migrate(deps.as_mut(), mock_env(), msg).unwrap_err()
            };
            assert!(matches!(
                refused(MigrateMsg::default()),
                ContractError::MigrateMsgMismatch { .. }
            ));
            assert_eq!(
                refused(MigrateMsg {
                    credit_grace_secs: Some(notice)
                }),
                ContractError::InvalidCreditGrace {
                    got: notice,
                    notice
                }
            );
            let mut deps = stored_0_3_0(config, notice, 10);
            migrate(
                deps.as_mut(),
                mock_env(),
                MigrateMsg {
                    credit_grace_secs: Some(grace),
                },
            )
            .unwrap();
            let after = CONFIG.load(&deps.storage).unwrap();
            assert_eq!(
                (after.notice_secs, after.credit_grace_secs),
                (notice, grace)
            );
            assert_eq!(
                cw2::get_contract_version(&deps.storage).unwrap().version,
                CONTRACT_VERSION
            );
            // Requested 10 s ago, so still inside the grace.
            assert_eq!(
                credit_now(deps.as_ref()),
                (Uint128::new(600), Uint128::new(1_000))
            );
            // Requested a grace ago: no longer counts.
            let mut late = stored_0_3_0(config, notice, grace);
            migrate(
                late.as_mut(),
                mock_env(),
                MigrateMsg {
                    credit_grace_secs: Some(grace),
                },
            )
            .unwrap();
            assert_eq!(
                credit_now(late.as_ref()),
                (Uint128::new(600), Uint128::new(600))
            );
            // Fixed for good: a later migration cannot give it again.
            assert!(matches!(
                migrate(
                    deps.as_mut(),
                    mock_env(),
                    MigrateMsg {
                        credit_grace_secs: Some(grace)
                    }
                ),
                Err(ContractError::MigrateMsgMismatch { .. })
            ));
            migrate(deps.as_mut(), mock_env(), MigrateMsg::default()).unwrap();
        }
    }

    /// A vault proposal made under the old, shorter wait is dropped, so no
    /// vault arrives before the registry's migrate delay; curation proposes it
    /// again.
    #[test]
    fn migrate_from_0_3_0_drops_a_waiting_vault_proposal() {
        let config = TESTNET_0_3_0.replace(
            r#""proposed_vault":null"#,
            r#""proposed_vault":{"vault":"me1newvault","proposed_by":"me1curation","accept_after":1}"#,
        );
        let mut deps = stored_0_3_0(&config, 840, 10);
        let res = migrate(
            deps.as_mut(),
            mock_env(),
            MigrateMsg {
                credit_grace_secs: Some(300),
            },
        )
        .unwrap();
        assert!(res
            .attributes
            .iter()
            .any(|a| a.key == "dropped_vault_proposal" && a.value == "me1newvault"));
        let after = CONFIG.load(&deps.storage).unwrap();
        assert_eq!(after.proposed_vault, None);
        assert_eq!(
            after.vault.map(Addr::into_string).as_deref(),
            Some("me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd")
        );
    }
}
