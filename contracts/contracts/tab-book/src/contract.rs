//! Entry points.

#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{Api, Binary, Deps, DepsMut, Env, MessageInfo, Reply, Response, StdResult};
use tab_limit::{validate_params, CreditTerms, LimitParams};
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::{
    DenomCredit, ExecuteMsg, InstantiateMsg, MigrateMsg, QueryMsg, DEFAULT_COVER_SHARE_BPS,
    DEFAULT_LOST_DISPUTE_COOLDOWN_SECS, MAX_LOST_DISPUTE_COOLDOWN_SECS,
};
use tab_types::book_terms::{MAX_CLAIM_MAX_AGE_SECS, MAX_CREDIT_DENOMS, MAX_PROTOCOL_FEE_BPS};
use tab_types::common::is_valid_denom;
use tab_types::MeMsg;

use crate::cover;
use crate::disputes::{self, Target};
use crate::error::ContractError;
use crate::external;
use crate::metering;
use crate::owners;
use crate::queries;
use crate::settlement;
use crate::state::{Config, CONFIG, DISPUTES, NEXT_TAB_ID, PENDING_VAULT, TABS};
use crate::terms;
use crate::vault;

pub const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
pub const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Largest `max_open_disputes` accepted: each tab keeps its open disputes in one list.
pub use tab_types::book_terms::MAX_OPEN_DISPUTES_LIMIT;

fn invalid(reason: impl Into<String>) -> ContractError {
    ContractError::InvalidConfig {
        reason: reason.into(),
    }
}

/// The config of an instantiate message, or of the terms the registry sends
/// in `set_terms`: the same rules for both. `legacy` is the credit the book
/// stores already (empty at instantiation): a denom it stores with a
/// `min_bond` of zero, which only a book migrated from before 0.5.0 holds,
/// may keep that zero.
pub(crate) fn validate_config(
    api: &dyn Api,
    msg: InstantiateMsg,
    legacy: &[DenomCredit],
) -> Result<Config, ContractError> {
    let registry = api.addr_validate(&msg.registry)?;
    let bond = api.addr_validate(&msg.bond)?;
    let treasury = api.addr_validate(&msg.treasury)?;
    if is_blocked_module_account(api, treasury.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: treasury.to_string(),
        });
    }
    if msg.protocol_fee_bps > MAX_PROTOCOL_FEE_BPS {
        return Err(invalid("protocol_fee_bps must be at most 500"));
    }
    validate_cover_share(msg.cover_share_bps)?;
    validate_cooldown(msg.lost_dispute_cooldown_secs)?;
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
    if msg.claim_max_age_secs > MAX_CLAIM_MAX_AGE_SECS {
        return Err(invalid("claim_max_age_secs must be at most 3600"));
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
    if msg.credit.len() > MAX_CREDIT_DENOMS {
        return Err(invalid("at most 16 denoms with credit terms"));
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
        let kept_zero = legacy
            .iter()
            .any(|l| l.denom == entry.denom && l.min_bond.is_zero());
        if entry.min_bond.is_zero() && !kept_zero {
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
        cover_share_bps: msg.cover_share_bps,
        claim_max_age_secs: msg.claim_max_age_secs,
        response_window_secs: msg.response_window_secs,
        escalation_window_secs: msg.escalation_window_secs,
        ruling_window_secs: msg.ruling_window_secs,
        dispute_cap_bps: msg.dispute_cap_bps,
        max_open_disputes: msg.max_open_disputes,
        lost_dispute_cooldown_secs: msg.lost_dispute_cooldown_secs,
        credit: msg.credit,
        growth_factor_bps: msg.growth_factor_bps,
        ramp_secs: msg.ramp_secs,
        min_settlement_window_secs: msg.min_settlement_window_secs,
        min_dispute_window_secs: msg.min_dispute_window_secs,
    })
}

/// `cover_share_bps` is a share of the fee: 0 to 10000.
pub(crate) fn validate_cover_share(bps: u16) -> Result<(), ContractError> {
    if bps > 10_000 {
        return Err(invalid("cover_share_bps must be at most 10000"));
    }
    Ok(())
}

/// `lost_dispute_cooldown_secs`: 1 to `MAX_LOST_DISPUTE_COOLDOWN_SECS`.
pub(crate) fn validate_cooldown(secs: u64) -> Result<(), ContractError> {
    if secs == 0 || secs > MAX_LOST_DISPUTE_COOLDOWN_SECS {
        return Err(invalid(
            "lost_dispute_cooldown_secs must be 1 s to 365 days",
        ));
    }
    Ok(())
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
    let config = validate_config(deps.api, msg, &[])?;
    // The book keeps no copy of curation; it must agree with the registry now.
    let live = external::registry_config(&deps.querier, &config.registry)?;
    if live.curation != curation {
        return Err(invalid(format!(
            "curation {curation} is not the registry's curation {}",
            live.curation
        )));
    }
    // Dispute windows under the migrate delay and a treasury that is not a
    // Tab contract, as every terms change checks them (`terms`).
    terms::check_config(&config, &config, &env.contract.address, &live)?;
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

/// The oldest stored version `migrate` accepts: every tab-book on chain
/// (mainnet code 13, testnet codes 167 and 180) runs 0.5.0, so no older
/// layout is read.
pub const OLDEST_MIGRATABLE: (u64, u64, u64) = (0, 5, 0);

/// Migrates only from tab-book itself, from 0.5.0 on, and never to an older
/// version. At the same version (the layout never changes without a version
/// bump) the config must still read with this code's layout.
///
/// From 0.5.0: 0.6.0 has no prepaid credit, so the migration is refused if
/// any tab still holds some, has an unsettled delivery paid from it
/// (`cum_prepaid` above `settled_cum_prepaid`), or has an open dispute with
/// a credit part. None does on any network, and 0.5.0 cannot create any
/// where none is held; the check makes sure. It reads every tab once (and
/// each open dispute), never a delivery. 0.6.0 also adds the time the credit
/// terms last changed (absent, meaning never), the service owner on each
/// settlement record (absent before: read from the registry when a limit is
/// computed, and stored by an execute that computes one), a mark on each cache (absent: recomputed), the moments of
/// revocations and freezes (absent: such a stop refuses every claim, as
/// before), an agent's service list (absent: any service) and a delivery's
/// request hash (absent: none); none of them is backfilled. The new
/// settings take the message's values, or their defaults when it leaves
/// them out (see `MigrateMsg`); at the same version a value given replaces
/// the stored one. A vault proposal still waiting is dropped
/// (`dropped_vault_proposal`): 0.5.0 made it wait less than the migrate
/// delay, and curation proposes it again. Any migration may set the treasury
/// (`msg.treasury`), checked as a terms change checks it.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(
    mut deps: DepsMut,
    env: Env,
    msg: MigrateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::MigrateFromOther {
            stored: stored.contract,
        });
    }
    let old = match (
        version_parts(&stored.version),
        version_parts(CONTRACT_VERSION),
    ) {
        (Some(old), Some(new)) if old <= new => old,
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
    if old < (0, 6, 0) {
        refuse_legacy_credit(deps.storage)?;
    }
    let Ok(mut config) = CONFIG.load(deps.storage) else {
        return Err(ContractError::MigrateLayout {
            version: stored.version,
        });
    };
    let upgrade = old < (0, 6, 0);
    if let Some(bps) = msg
        .cover_share_bps
        .or(upgrade.then_some(DEFAULT_COVER_SHARE_BPS))
    {
        validate_cover_share(bps)?;
        config.cover_share_bps = bps;
    }
    if let Some(secs) = msg
        .lost_dispute_cooldown_secs
        .or(upgrade.then_some(DEFAULT_LOST_DISPUTE_COOLDOWN_SECS))
    {
        validate_cooldown(secs)?;
        config.lost_dispute_cooldown_secs = secs;
    }
    CONFIG.save(deps.storage, &config)?;
    let mut response = Response::new();
    // A vault proposal 0.5.0 made waited only the longer of twice the bond's
    // notice plus one second and the timelock, so it could be accepted before
    // the registry's migrate delay has passed; curation proposes it again
    // under the longer wait, as tab-bond 0.4.0's migration does.
    if upgrade {
        if let Some(dropped) = PENDING_VAULT.may_load(deps.storage)? {
            PENDING_VAULT.remove(deps.storage);
            response = response.add_attribute("dropped_vault_proposal", dropped.vault.as_str());
        }
    }
    if let Some(treasury) = msg.treasury {
        response = response.add_event(terms::set_treasury(deps.branch(), &env, &treasury)?);
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(response)
}

/// Fails if any tab still holds prepaid credit, has an unsettled delivery
/// paid from it, or has an open dispute with a credit part.
fn refuse_legacy_credit(storage: &dyn cosmwasm_std::Storage) -> Result<(), ContractError> {
    for entry in TABS.range(storage, None, None, cosmwasm_std::Order::Ascending) {
        let ((did, service_id, denom), tab) = entry?;
        let mut credit = !tab.prepaid.is_zero() || tab.cum_prepaid != tab.settled_cum_prepaid;
        for seq in &tab.open_disputes {
            credit |= !DISPUTES
                .load(storage, (&did, &service_id, (&denom, *seq)))?
                .credit
                .is_zero();
        }
        if credit {
            return Err(ContractError::LegacyCredit {
                did,
                service_id,
                denom,
            });
        }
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
        ExecuteMsg::SetTerms { terms } => terms::set_terms(deps, env, info, terms),
        ExecuteMsg::FundCover {} => cover::fund_cover(deps, info),
        ExecuteMsg::ClaimCover {
            did,
            service_id,
            denom,
        } => cover::claim_cover(deps, env, info, did, service_id, denom),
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
