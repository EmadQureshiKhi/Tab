//! The book's terms: set at instantiation, and changed only by the registry
//! when curation's timelocked `set_book_terms` change applies (`set_terms`),
//! or by a migration that sets the treasury (`set_treasury`).
//!
//! The registry sends every term at once, in the shape of the instantiate
//! message, so a change is checked by exactly the rules instantiation uses
//! (`contract::validate_config`), then by [`check_config`] against the terms
//! it replaces and the registry's live config.

use cosmwasm_std::{Addr, DepsMut, Env, Event, MessageInfo, Response, StdResult, Storage};
use cw_storage_plus::Item;
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::{InstantiateMsg, LimitCache};
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::contract::validate_config;
use crate::emit::Ev;
use crate::error::ContractError;
use crate::external::{self, RegistryConfig};
use crate::settlement::is_tab_contract;
use crate::state::{Config, CONFIG};

/// When the credit terms (`credit`, `growth_factor_bps`, `ramp_secs`) last
/// changed (0.6.0 on; absent means never). A limit cached no later than
/// that is recomputed at its next use.
const CREDIT_TERMS_SET_AT: Item<u64> = Item::new("ctsa");

/// Until when a dispute opened before the last change of the dispute windows
/// may still be running (0.6.0 on; absent means no change yet): that change
/// plus each window at the longer of its two values. No other change of the
/// windows applies before then, so a dispute never runs windows of more than
/// two configs, which [`check_config`] bounds together.
const WINDOWS_SETTLED_AT: Item<u64> = Item::new("wsa");

fn invalid(reason: &str) -> ContractError {
    ContractError::InvalidConfig {
        reason: reason.to_string(),
    }
}

pub fn set_terms(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    terms: InstantiateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    let old = CONFIG.load(deps.storage)?;
    if info.sender != old.registry {
        return Err(ContractError::unauthorized(
            "only the registry may set the terms, when curation's set_book_terms change applies",
        ));
    }
    let live = external::registry_config(&deps.querier, &old.registry)?;
    if terms.registry != old.registry.as_str()
        || terms.bond != old.bond.as_str()
        || terms.curation != live.curation.as_str()
    {
        return Err(invalid(
            "set_terms keeps the book's registry, bond and curation",
        ));
    }
    let mut new = validate_config(deps.api, terms, &old.credit)?;
    new.vault = old.vault.clone();
    check_config(&old, &new, &env.contract.address, &live)?;
    let windows = |c: &Config| {
        (
            c.response_window_secs,
            c.escalation_window_secs,
            c.ruling_window_secs,
        )
    };
    if windows(&old) != windows(&new) {
        let now = env.block.time.seconds();
        if let Some(until) = WINDOWS_SETTLED_AT.may_load(deps.storage)? {
            if now < until {
                return Err(ContractError::InvalidConfig {
                    reason: format!(
                        "the dispute windows changed recently: disputes opened before may run until {until}, and the windows change again only after that"
                    ),
                });
            }
        }
        WINDOWS_SETTLED_AT.save(
            deps.storage,
            &now.saturating_add(longest_windows(&old, &new)),
        )?;
    }
    Ok(Response::new().add_event(save(deps.storage, &env, &old, &new)?))
}

/// The response, escalation and ruling windows together, each at the longer
/// of its old and new value: the longest a dispute open across the change
/// can run from it.
fn longest_windows(old: &Config, new: &Config) -> u64 {
    old.response_window_secs
        .max(new.response_window_secs)
        .saturating_add(old.escalation_window_secs.max(new.escalation_window_secs))
        .saturating_add(old.ruling_window_secs.max(new.ruling_window_secs))
}

/// The migration's treasury: a valid address the bank pays, not a Tab
/// contract, as a terms change checks it.
pub(crate) fn set_treasury(
    deps: DepsMut,
    env: &Env,
    treasury: &str,
) -> Result<Event, ContractError> {
    let old = CONFIG.load(deps.storage)?;
    let mut new = old.clone();
    new.treasury = deps.api.addr_validate(treasury)?;
    if is_blocked_module_account(deps.api, new.treasury.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: new.treasury.into_string(),
        });
    }
    let live = external::registry_config(&deps.querier, &old.registry)?;
    check_config(&old, &new, &env.contract.address, &live)?;
    Ok(save(deps.storage, env, &old, &new)?)
}

/// Stores `new` and returns the `tab_book_terms_set` event naming every term
/// whose value changed, in `BookTerms` field order.
fn save(storage: &mut dyn Storage, env: &Env, old: &Config, new: &Config) -> StdResult<Event> {
    let mut set = vec![];
    let mut changed = |differs: bool, name: &'static str| {
        if differs {
            set.push(name);
        }
    };
    changed(old.treasury != new.treasury, "treasury");
    changed(
        old.protocol_fee_bps != new.protocol_fee_bps,
        "protocol_fee_bps",
    );
    changed(
        old.cover_share_bps != new.cover_share_bps,
        "cover_share_bps",
    );
    changed(
        old.claim_max_age_secs != new.claim_max_age_secs,
        "claim_max_age_secs",
    );
    changed(
        old.response_window_secs != new.response_window_secs,
        "response_window_secs",
    );
    changed(
        old.escalation_window_secs != new.escalation_window_secs,
        "escalation_window_secs",
    );
    changed(
        old.ruling_window_secs != new.ruling_window_secs,
        "ruling_window_secs",
    );
    changed(
        old.min_settlement_window_secs != new.min_settlement_window_secs,
        "min_settlement_window_secs",
    );
    changed(
        old.min_dispute_window_secs != new.min_dispute_window_secs,
        "min_dispute_window_secs",
    );
    changed(
        old.dispute_cap_bps != new.dispute_cap_bps,
        "dispute_cap_bps",
    );
    changed(
        old.max_open_disputes != new.max_open_disputes,
        "max_open_disputes",
    );
    changed(
        old.lost_dispute_cooldown_secs != new.lost_dispute_cooldown_secs,
        "lost_dispute_cooldown_secs",
    );
    let credit = old.credit != new.credit
        || old.growth_factor_bps != new.growth_factor_bps
        || old.ramp_secs != new.ramp_secs;
    changed(old.credit != new.credit, "credit");
    changed(
        old.growth_factor_bps != new.growth_factor_bps,
        "growth_factor_bps",
    );
    changed(old.ramp_secs != new.ramp_secs, "ramp_secs");
    if credit {
        CREDIT_TERMS_SET_AT.save(storage, &env.block.time.seconds())?;
    }
    CONFIG.save(storage, new)?;
    Ok(Ev::new(kind::BOOK_TERMS_SET)
        .a(k::TERMS, set.join(","))
        .done())
}

/// The rules over the terms together, at instantiation (`old` is `new`) and
/// at every change: the response, escalation and ruling windows, each the
/// longer of its old and new value, add up to less than the registry's
/// migrate delay, so the escrow of a dispute open across the change (each
/// stage reads its window when it starts) is out before a migration queued
/// when it opened can land (`set_terms` refuses a second change of the
/// windows while a dispute from before the first may still run, so no
/// dispute mixes windows of three configs); and the treasury is not a Tab
/// contract, which would keep every fee it is paid.
pub(crate) fn check_config(
    old: &Config,
    new: &Config,
    book: &Addr,
    live: &RegistryConfig,
) -> Result<(), ContractError> {
    if let Some(delay) = live.migrate_delay_secs {
        let windows = longest_windows(old, new);
        if windows >= delay {
            return Err(ContractError::InvalidConfig {
                reason: format!(
                    "the dispute windows ({windows} s together) must be shorter than the registry's migrate delay ({delay} s)"
                ),
            });
        }
    }
    if is_tab_contract(new, book, &live.tab_contracts, &new.treasury) {
        return Err(ContractError::TabContractDestination {
            address: new.treasury.to_string(),
        });
    }
    Ok(())
}

/// The cached limit, unless it was computed no later than the last change of
/// the credit terms: such a cache is recomputed at its next use.
pub(crate) fn current_cache(
    storage: &dyn Storage,
    cache: Option<LimitCache>,
) -> StdResult<Option<LimitCache>> {
    let set_at = CREDIT_TERMS_SET_AT.may_load(storage)?;
    Ok(cache.filter(|c| set_at.map_or(true, |at| c.computed_at > at)))
}
