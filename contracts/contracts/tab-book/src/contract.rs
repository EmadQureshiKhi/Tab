//! Entry points.

#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{Api, Binary, Deps, DepsMut, Env, MessageInfo, Reply, Response, StdResult};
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
use crate::state::{
    Config, AGENTS, AGENTS_BY_DID, CONFIG, LIVE_AGENTS, NEXT_TAB_ID, PENDING_VAULT,
};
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
        if entry.min_bond.is_zero() {
            return Err(invalid(format!(
                "the min_bond of {} must be above zero",
                entry.denom
            )));
        }
    }
    validate_params(&LimitParams {
        denom: String::new(),
        person_did: String::new(),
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
    env: Env,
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
    // A dispute's escrow must be out before a migration queued when it opened
    // can land: its windows together stay under the registry's migrate delay.
    if let Some(delay) = live.migrate_delay_secs {
        let windows = config
            .response_window_secs
            .saturating_add(config.escalation_window_secs)
            .saturating_add(config.ruling_window_secs);
        if windows >= delay {
            return Err(invalid(format!(
                "the dispute windows ({windows} s together) must be shorter than the registry's migrate delay ({delay} s)"
            )));
        }
    }
    // A Tab contract as treasury would keep every fee it is paid.
    if settlement::is_tab_contract(
        &config,
        &env.contract.address,
        &live.tab_contracts,
        &config.treasury,
    ) {
        return Err(ContractError::TabContractDestination {
            address: config.treasury.to_string(),
        });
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

/// The oldest stored version `migrate` accepts. No tab-book before 0.2.0 was
/// ever deployed (testnet code 141 was instantiated at 0.2.0), so no older
/// layout is read.
pub const OLDEST_MIGRATABLE: (u64, u64, u64) = (0, 2, 0);

/// Migrates only from tab-book itself, from 0.2.0 on, and never to an older
/// version. From 0.2.x, a pending vault proposal (stored without its
/// proposing curation) is dropped; curation proposes it again. From before
/// 0.4.0, the index of unrevoked agents is built (one pass over every agent;
/// a few dozen on testnet). Disputes stored before 0.4.0 read with a zero
/// credit part. 0.5.0 adds storage for held vault hooks (empty after
/// migrating), each denom's `min_bond` (read as zero, which means one base
/// unit, the earlier rule) and the Bonds a cached limit relies on (absent, so
/// every older cache is recomputed at its next use). 0.6.0 adds the service
/// owner on each settlement record (absent before: read from the registry
/// when a limit is computed), a mark on each cache (absent: recomputed), the
/// moments of revocations and freezes (absent: such a stop refuses every
/// claim, as before), an agent's service list (absent: any service) and a
/// delivery's request hash (absent: none); nothing to backfill, so the
/// migration's cost does not grow with the state. At the same version (the layout never changes without a
/// version bump) the config must still read with this code's layout.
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
    if old < OLDEST_MIGRATABLE {
        let (major, minor, patch) = OLDEST_MIGRATABLE;
        return Err(ContractError::MigrateUnsupported {
            stored: stored.version,
            oldest: format!("{major}.{minor}.{patch}"),
        });
    }
    if old < (0, 3, 0) && new >= (0, 3, 0) {
        PENDING_VAULT.remove(deps.storage);
    }
    if old < (0, 4, 0) && new >= (0, 4, 0) {
        let agents: Vec<(String, cosmwasm_std::Addr)> = AGENTS_BY_DID
            .keys(deps.storage, None, None, cosmwasm_std::Order::Ascending)
            .collect::<StdResult<_>>()?;
        for (did, agent) in agents {
            if !AGENTS.load(deps.storage, &agent)?.revoked {
                LIVE_AGENTS.save(deps.storage, (&did, &agent), &cosmwasm_std::Empty {})?;
            }
        }
    }
    if old == new && CONFIG.load(deps.storage).is_err() {
        return Err(ContractError::MigrateLayout {
            version: stored.version,
        });
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new())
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
            services,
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
                services,
            },
        ),
        ExecuteMsg::UpdateAgent {
            agent,
            caps,
            expiry,
            label,
            services,
        } => owners::update_agent(
            deps,
            env,
            info,
            agent,
            owners::AgentChange {
                caps,
                expiry,
                label,
                services,
            },
        ),
        ExecuteMsg::RevokeAgent { agent } => owners::revoke_agent(deps, env, info, agent),
        ExecuteMsg::Freeze { did } => owners::freeze(deps, env, info, did),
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
        ExecuteMsg::SettleOwn {
            did,
            service_id,
            denom,
            through_seq,
        } => {
            settlement::require_own(deps.storage, &info.sender, [&did])?;
            settlement::settle(deps, env, info, did, service_id, denom, through_seq)
        }
        ExecuteMsg::SettleBatchOwn { items } => {
            settlement::require_own(deps.storage, &info.sender, items.iter().map(|i| &i.did))?;
            settlement::settle_batch(deps, env, info, items)
        }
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
        ExecuteMsg::ReturnCredit {
            did,
            service_id,
            denom,
        } => settlement::return_credit(deps, info, did, service_id, denom),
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
        } => vault::set_financed(deps, env, info, did, service_id, denom, through_seq),
        ExecuteMsg::SetVault { vault } => vault::propose_vault(deps, env, info, vault),
        ExecuteMsg::AcceptVault {} => vault::accept_vault(deps, env, info),
        ExecuteMsg::CancelVault {} => vault::cancel_vault(deps, info),
        ExecuteMsg::RetryVaultHook { id } => vault::retry_hook(deps, info, id),
    }
}

/// The result of a vault hook sent as a sub-message (see `vault::reply`).
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn reply(deps: DepsMut, _env: Env, msg: Reply) -> Result<Response<MeMsg>, ContractError> {
    vault::reply(deps, msg)
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> StdResult<Binary> {
    queries::query(deps, env, msg)
}
