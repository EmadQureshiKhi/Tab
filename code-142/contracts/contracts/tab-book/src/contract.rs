//! Entry points.

#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use std::collections::BTreeMap;

use cosmwasm_std::{
    Api, Binary, Deps, DepsMut, Env, MessageInfo, Order, Response, StdResult, Storage,
};
use tab_limit::{validate_params, CreditTerms, LimitParams};
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::{ExecuteMsg, InstantiateMsg, QueryMsg};
use tab_types::common::{is_valid_denom, MigrateMsg};
use tab_types::MeMsg;

use crate::disputes::{self, Target};
use crate::error::ContractError;
use crate::external;
use crate::metering;
use crate::owners;
use crate::queries;
use crate::settlement;
use crate::state::{Config, PersonDisputes, CONFIG, NEXT_TAB_ID, PERSON_DISPUTES, TABS};
use crate::vault;

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Largest `max_open_disputes` accepted: each tab keeps its open disputes in one list.
pub const MAX_OPEN_DISPUTES_LIMIT: u32 = 64;

fn invalid(reason: impl Into<String>) -> ContractError {
    ContractError::InvalidConfig {
        reason: reason.into(),
    }
}

fn validate_config(api: &dyn Api, msg: InstantiateMsg) -> Result<Config, ContractError> {
    let registry = api.addr_validate(&msg.registry)?;
    let bond = api.addr_validate(&msg.bond)?;
    let treasury = api.addr_validate(&msg.treasury)?;
    if is_blocked_module_account(api, treasury.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: treasury.to_string(),
        });
    }
    if msg.protocol_fee_bps > 10_000 {
        return Err(invalid("protocol_fee_bps must be at most 10000"));
    }
    if msg.dispute_cap_bps > 10_000 {
        return Err(invalid("dispute_cap_bps must be at most 10000"));
    }
    if msg.claim_max_age_secs == 0
        || msg.response_window_secs == 0
        || msg.escalation_window_secs == 0
        || msg.ruling_window_secs == 0
    {
        return Err(invalid(
            "claim_max_age_secs and the dispute windows must be above zero",
        ));
    }
    if msg.min_dispute_window_secs == 0 {
        return Err(invalid("min_dispute_window_secs must be above zero"));
    }
    if msg.min_dispute_window_secs > msg.min_settlement_window_secs {
        return Err(invalid(
            "min_dispute_window_secs must not exceed min_settlement_window_secs",
        ));
    }
    if msg.max_open_disputes == 0 || msg.max_open_disputes > MAX_OPEN_DISPUTES_LIMIT {
        return Err(invalid(format!(
            "max_open_disputes must be in 1..={MAX_OPEN_DISPUTES_LIMIT}"
        )));
    }
    for (i, entry) in msg.credit.iter().enumerate() {
        if !is_valid_denom(&entry.denom) {
            return Err(ContractError::InvalidDenom {
                denom: entry.denom.clone(),
            });
        }
        if msg.credit[..i].iter().any(|e| e.denom == entry.denom) {
            return Err(invalid(format!(
                "denom {} has two credit entries",
                entry.denom
            )));
        }
        if entry.tier_two.baseline > entry.tier_two.ceiling {
            return Err(invalid(format!(
                "the baseline of {} is above its ceiling",
                entry.denom
            )));
        }
    }
    validate_params(&LimitParams {
        denom: String::new(),
        terms: CreditTerms::zero(),
        growth_factor_bps: msg.growth_factor_bps,
        ramp_secs: msg.ramp_secs,
        evaluated_at: 0,
        min_counterparty_contribution: Default::default(),
    })
    .map_err(|e| invalid(e.to_string()))?;
    Ok(Config {
        registry,
        bond,
        treasury,
        vault: None,
        protocol_fee_bps: msg.protocol_fee_bps,
        claim_max_age_secs: msg.claim_max_age_secs,
        response_window_secs: msg.response_window_secs,
        escalation_window_secs: msg.escalation_window_secs,
        ruling_window_secs: msg.ruling_window_secs,
        dispute_cap_bps: msg.dispute_cap_bps,
        max_open_disputes: msg.max_open_disputes,
        credit: msg.credit,
        growth_factor_bps: msg.growth_factor_bps,
        ramp_secs: msg.ramp_secs,
        min_settlement_window_secs: msg.min_settlement_window_secs,
        min_dispute_window_secs: msg.min_dispute_window_secs,
    })
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    let curation = deps.api.addr_validate(&msg.curation)?;
    let config = validate_config(deps.api, msg)?;
    // The book keeps no copy of curation; it must agree with the registry now.
    let live = external::registry_config(&deps.querier, &config.registry)?;
    if live.curation != curation {
        return Err(invalid(format!(
            "curation {curation} is not the registry's curation {}",
            live.curation
        )));
    }
    CONFIG.save(deps.storage, &config)?;
    NEXT_TAB_ID.save(deps.storage, &1)?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new())
}

/// `major.minor.patch` as numbers; anything else is not a version this book wrote.
fn version_parts(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// Migrates only from tab-book itself, and never to an older version.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(
    deps: DepsMut,
    _env: Env,
    _msg: MigrateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::MigrateFromOther {
            stored: stored.contract,
        });
    }
    match (
        version_parts(&stored.version),
        version_parts(CONTRACT_VERSION),
    ) {
        (Some(old), Some(new)) if old <= new => {
            if old < (0, 2, 0) {
                backfill_person_disputes(deps.storage)?;
            }
        }
        _ => {
            return Err(ContractError::MigrateVersion {
                stored: stored.version,
                new: CONTRACT_VERSION.to_string(),
            })
        }
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new())
}

/// 0.2.0 added each person's unsettled and disputed totals per denom (the
/// dispute cap's base); a book from before rebuilds them from its tabs.
/// The 0.2.0 config fields read zero (no minimum windows) through their
/// serde defaults, which is how the older book behaved.
fn backfill_person_disputes(storage: &mut dyn Storage) -> Result<(), ContractError> {
    let mut totals: BTreeMap<(String, String), PersonDisputes> = BTreeMap::new();
    for item in TABS.range(storage, None, None, Order::Ascending) {
        let ((did, _, denom), tab) = item?;
        let entry = totals.entry((did, denom)).or_default();
        entry.unsettled = entry
            .unsettled
            .checked_add(tab.cum_total.checked_sub(tab.settled_cum_total)?)?;
        entry.disputed = entry.disputed.checked_add(tab.disputed)?;
    }
    for ((did, denom), person) in totals {
        PERSON_DISPUTES.save(storage, (&did, &denom), &person)?;
    }
    Ok(())
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response<MeMsg>, ContractError> {
    match msg {
        ExecuteMsg::RegisterOwner { guardian } => owners::register_owner(deps, env, info, guardian),
        ExecuteMsg::SetGuardian { guardian } => owners::set_guardian(deps, info, guardian),
        ExecuteMsg::AddAgent {
            agent,
            pubkey,
            caps,
            expiry,
            label,
            signature,
        } => owners::add_agent(
            deps,
            env,
            info,
            owners::NewAgent {
                agent,
                pubkey,
                caps,
                expiry,
                label,
                signature,
            },
        ),
        ExecuteMsg::UpdateAgent {
            agent,
            caps,
            expiry,
            label,
        } => owners::update_agent(deps, env, info, agent, caps, expiry, label),
        ExecuteMsg::RevokeAgent { agent } => owners::revoke_agent(deps, info, agent),
        ExecuteMsg::Freeze { did } => owners::freeze(deps, info, did),
        ExecuteMsg::Unfreeze {} => owners::unfreeze(deps, info),
        ExecuteMsg::RemoveCounterparty { denom, service_id } => {
            owners::remove_counterparty(deps, env, info, denom, service_id)
        }
        ExecuteMsg::Authorise {
            service_id,
            denom,
            max,
            expiry,
        } => owners::authorise(deps, env, info, service_id, denom, max, expiry),
        ExecuteMsg::RevokeAuthorisation { service_id, denom } => {
            owners::revoke_authorisation(deps, info, service_id, denom)
        }
        ExecuteMsg::SetDelegate { pubkey, expiry } => {
            owners::set_delegate(deps, env, info, pubkey, expiry)
        }
        ExecuteMsg::RevokeDelegate { pubkey } => owners::revoke_delegate(deps, info, pubkey),
        ExecuteMsg::RecordDeliveries { items } => {
            metering::record_deliveries(deps, env, info, items)
        }
        ExecuteMsg::Settle {
            did,
            service_id,
            denom,
            through_seq,
        } => settlement::settle(deps, env, info, did, service_id, denom, through_seq),
        ExecuteMsg::SettleBatch { items } => settlement::settle_batch(deps, env, info, items),
        ExecuteMsg::Prepay {
            service_id,
            reference,
        } => settlement::prepay(deps, env, info, service_id, reference),
        ExecuteMsg::MarkDelinquent {
            did,
            service_id,
            denom,
            seq,
        } => settlement::mark_delinquent(deps, env, info, did, service_id, denom, seq),
        ExecuteMsg::RefreshLimit { did, denom } => {
            settlement::refresh_limit(deps, env, info, did, denom)
        }
        ExecuteMsg::OpenDispute {
            did,
            service_id,
            denom,
            seq,
            reason_hash,
        } => disputes::open_dispute(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
            reason_hash,
        ),
        ExecuteMsg::AcceptDispute {
            did,
            service_id,
            denom,
            seq,
        } => disputes::accept_dispute(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
        ),
        ExecuteMsg::ContestDispute {
            did,
            service_id,
            denom,
            seq,
            reason_hash,
        } => disputes::contest_dispute(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
            reason_hash,
        ),
        ExecuteMsg::EscalateDispute {
            did,
            service_id,
            denom,
            seq,
        } => disputes::escalate_dispute(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
        ),
        ExecuteMsg::RuleDispute {
            did,
            service_id,
            denom,
            seq,
            for_owner,
        } => disputes::rule_dispute(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
            for_owner,
        ),
        ExecuteMsg::ResolveExpired {
            did,
            service_id,
            denom,
            seq,
        } => disputes::resolve_expired(
            deps,
            env,
            info,
            Target {
                did,
                service_id,
                denom,
                seq,
            },
        ),
        ExecuteMsg::SetFinanced {
            did,
            service_id,
            denom,
            through_seq,
        } => settlement::set_financed(deps, info, did, service_id, denom, through_seq),
        ExecuteMsg::SetVault { vault } => vault::propose_vault(deps, env, info, vault),
        ExecuteMsg::AcceptVault {} => vault::accept_vault(deps, env, info),
        ExecuteMsg::CancelVault {} => vault::cancel_vault(deps, info),
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> StdResult<Binary> {
    queries::query(deps, env, msg)
}
