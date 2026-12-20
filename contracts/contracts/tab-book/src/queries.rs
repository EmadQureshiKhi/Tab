//! Queries. `credit_limit` and `headroom` read ME ID live; nothing else does.

use cosmwasm_std::{
    to_json_binary, Addr, Binary, Deps, Env, Order, StdError, StdResult, Storage, Uint128,
};
use cw_storage_plus::Bound;
use tab_types::book::{
    AgentCapInfo, AgentInfo, AgentResponse, AgentsResponse, AuthorisationInfo,
    AuthorisationsResponse, ConfigResponse, CreditLimitResponse, DelegateInfo, DelegatesResponse,
    DeliveriesResponse, Delivery, DisputeInfo, DisputeKey, DisputeResponse, DisputesResponse,
    DueResponse, HeadroomResponse, HistoryEntry, HistoryResponse, NonceResponse, Owner,
    OwnerResponse, QueryMsg, ServiceStatsResponse, TabInfo, TabKey, TabResponse, TabsResponse,
    HISTORY_RING,
};
use tab_types::common::page_limit;

use crate::credit;
use crate::error::ContractError;
use crate::external;
use crate::settlement::{counterparty_bonds, due_parts, live_tier};
use crate::state::{
    AgentRecord, DisputeRecord, TabRecord, AGENTS, AGENTS_BY_DID, AGENT_SPENT, AUTHS, CONFIG,
    DELEGATES, DELIVERIES, DISPUTES, HISTORY, HISTORY_COUNT, LIMIT_CACHE, NONCES, OWNERS,
    OWNER_BY_ADDR, PENDING_VAULT, PERSON_OPEN, SERVICE_STATS, TABS,
};
use crate::terms;

fn std_err(err: ContractError) -> StdError {
    match err {
        ContractError::Std(e) => e,
        other => StdError::generic_err(other.to_string()),
    }
}

pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::Config {} => to_json_binary(&config(deps)?),
        QueryMsg::Owner { did } => to_json_binary(&owner(deps, &did)?),
        QueryMsg::OwnerByAddress { address } => {
            let address = deps.api.addr_validate(&address)?;
            let did = OWNER_BY_ADDR
                .may_load(deps.storage, &address)?
                .ok_or_else(|| {
                    StdError::generic_err(format!("{address} is not a registered owner"))
                })?;
            to_json_binary(&owner(deps, &did)?)
        }
        QueryMsg::Agents {
            did,
            start_after,
            limit,
        } => to_json_binary(&agents(deps, &did, start_after, limit)?),
        QueryMsg::Agent { agent } => {
            let agent = deps.api.addr_validate(&agent)?;
            let record = AGENTS
                .may_load(deps.storage, &agent)?
                .ok_or_else(|| StdError::generic_err(format!("{agent} is not an agent")))?;
            to_json_binary(&AgentResponse {
                agent: agent_info(deps.storage, agent, record)?,
            })
        }
        QueryMsg::Authorisations {
            agent,
            start_after,
            limit,
        } => to_json_binary(&authorisations(deps, &agent, start_after, limit)?),
        QueryMsg::Delegates { agent } => {
            let agent = deps.api.addr_validate(&agent)?;
            let delegates = DELEGATES
                .prefix(&agent)
                .range(deps.storage, None, None, Order::Ascending)
                .map(|item| {
                    item.map(|(pubkey, expiry)| DelegateInfo {
                        pubkey: Binary::from(pubkey),
                        expiry,
                    })
                })
                .collect::<StdResult<_>>()?;
            to_json_binary(&DelegatesResponse { agent, delegates })
        }
        QueryMsg::Nonce { agent, service_id } => {
            let agent = deps.api.addr_validate(&agent)?;
            let nonce = NONCES
                .may_load(deps.storage, (&agent, &service_id))?
                .unwrap_or_default();
            to_json_binary(&NonceResponse {
                agent,
                service_id,
                nonce,
            })
        }
        QueryMsg::Tab {
            did,
            service_id,
            denom,
        } => {
            let tab = load_tab(deps.storage, &did, &service_id, &denom)?;
            to_json_binary(&TabResponse {
                tab: tab_info(did, service_id, denom, &tab),
            })
        }
        QueryMsg::Tabs {
            did,
            start_after,
            limit,
        } => to_json_binary(&tabs(deps, &did, start_after, limit)?),
        QueryMsg::Deliveries {
            did,
            service_id,
            denom,
            start_after,
            limit,
        } => to_json_binary(&deliveries(
            deps,
            &did,
            &service_id,
            &denom,
            start_after,
            limit,
        )?),
        QueryMsg::Due {
            did,
            service_id,
            denom,
            through_seq,
        } => {
            let tab = load_tab(deps.storage, &did, &service_id, &denom)?;
            let parts = due_parts(deps.storage, &did, &service_id, &denom, &tab, through_seq)
                .map_err(std_err)?;
            to_json_binary(&DueResponse {
                did,
                service_id,
                denom,
                from_seq: parts.from_seq,
                through_seq: parts.through_seq,
                total: parts.total,
                prepaid: Uint128::zero(),
                disputed: parts.disputed,
                due: parts.due,
                financed: parts.financed,
            })
        }
        QueryMsg::CreditLimit { did, denom } => {
            to_json_binary(&credit_limit(deps, &env, did, denom).map_err(std_err)?)
        }
        QueryMsg::Headroom { did, denom } => {
            to_json_binary(&headroom(deps, &env, did, denom).map_err(std_err)?)
        }
        QueryMsg::History {
            did,
            denom,
            start_after,
            limit,
        } => to_json_binary(&history(deps, &did, &denom, start_after, limit)?),
        QueryMsg::Disputes {
            did,
            start_after,
            limit,
        } => to_json_binary(&disputes(deps, &did, start_after, limit)?),
        QueryMsg::Dispute {
            did,
            service_id,
            denom,
            seq,
        } => {
            let record = DISPUTES
                .may_load(deps.storage, (&did, &service_id, (&denom, seq)))?
                .ok_or_else(|| StdError::generic_err(format!("no dispute on delivery {seq}")))?;
            to_json_binary(&DisputeResponse {
                dispute: dispute_info(did, service_id, denom, seq, record),
            })
        }
        QueryMsg::ServiceStats { service_id } => {
            let stats = SERVICE_STATS
                .may_load(deps.storage, &service_id)?
                .unwrap_or_default();
            to_json_binary(&ServiceStatsResponse {
                service_id,
                lost_disputes: stats.lost,
                upheld_disputes: stats.upheld,
                open_disputes: stats.open,
                split_disputes: stats.split,
            })
        }
        QueryMsg::VaultHooks { start_after, limit } => {
            to_json_binary(&crate::vault::query_hooks(deps, start_after, limit)?)
        }
        QueryMsg::CoverPool { denom } => to_json_binary(&crate::cover::query_pool(deps, denom)?),
    }
}

fn config(deps: Deps) -> StdResult<ConfigResponse> {
    let c = CONFIG.load(deps.storage)?;
    let curation = external::registry_config(&deps.querier, &c.registry)?.curation;
    Ok(ConfigResponse {
        registry: c.registry,
        bond: c.bond,
        curation,
        treasury: c.treasury,
        vault: c.vault,
        pending_vault: PENDING_VAULT.may_load(deps.storage)?,
        protocol_fee_bps: c.protocol_fee_bps,
        cover_share_bps: c.cover_share_bps,
        claim_max_age_secs: c.claim_max_age_secs,
        response_window_secs: c.response_window_secs,
        escalation_window_secs: c.escalation_window_secs,
        ruling_window_secs: c.ruling_window_secs,
        dispute_cap_bps: c.dispute_cap_bps,
        max_open_disputes: c.max_open_disputes,
        lost_dispute_cooldown_secs: c.lost_dispute_cooldown_secs,
        credit: c.credit,
        growth_factor_bps: c.growth_factor_bps,
        ramp_secs: c.ramp_secs,
        min_settlement_window_secs: c.min_settlement_window_secs,
        min_dispute_window_secs: c.min_dispute_window_secs,
    })
}

fn owner(deps: Deps, did: &str) -> StdResult<OwnerResponse> {
    let record = OWNERS
        .may_load(deps.storage, did)?
        .ok_or_else(|| StdError::generic_err(format!("no owner is registered for DID {did}")))?;
    Ok(OwnerResponse {
        owner: Owner {
            did: did.to_string(),
            main: record.main,
            guardian: record.guardian,
            frozen: record.frozen,
            registered_at: record.registered_at,
            delinquent_tabs: record.delinquent_tabs,
            lost_dispute_at: record.lost_dispute_at,
            frozen_at: record.frozen_at,
        },
    })
}

fn agent_info(storage: &dyn Storage, address: Addr, record: AgentRecord) -> StdResult<AgentInfo> {
    let caps = record
        .caps
        .iter()
        .map(|cap| {
            Ok(AgentCapInfo {
                denom: cap.denom.clone(),
                max_spend: cap.max_spend,
                spent: AGENT_SPENT
                    .may_load(storage, (&address, &cap.denom))?
                    .unwrap_or_default(),
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(AgentInfo {
        address,
        did: record.did,
        pubkey: record.pubkey,
        label: record.label,
        caps,
        expiry: record.expiry,
        revoked: record.revoked,
        added_at: record.added_at,
        revoked_at: record.revoked_at,
        services: record.services,
    })
}

fn agents(
    deps: Deps,
    did: &str,
    start_after: Option<String>,
    limit: Option<u32>,
) -> StdResult<AgentsResponse> {
    let start = start_after
        .map(|a| deps.api.addr_validate(&a))
        .transpose()?;
    let agents = AGENTS_BY_DID
        .prefix(did)
        .keys(
            deps.storage,
            start.as_ref().map(Bound::exclusive),
            None,
            Order::Ascending,
        )
        .take(page_limit(limit))
        .map(|key| {
            let address = key?;
            let record = AGENTS.load(deps.storage, &address)?;
            agent_info(deps.storage, address, record)
        })
        .collect::<StdResult<_>>()?;
    Ok(AgentsResponse { agents })
}

fn authorisations(
    deps: Deps,
    agent: &str,
    start_after: Option<TabKey>,
    limit: Option<u32>,
) -> StdResult<AuthorisationsResponse> {
    let agent = deps.api.addr_validate(agent)?;
    let start = start_after
        .as_ref()
        .map(|key| Bound::exclusive((key.service_id.as_str(), key.denom.as_str())));
    let authorisations = AUTHS
        .sub_prefix(&agent)
        .range(deps.storage, start, None, Order::Ascending)
        .take(page_limit(limit))
        .map(|item| {
            item.map(|((service_id, denom), auth)| AuthorisationInfo {
                agent: agent.clone(),
                service_id,
                denom,
                max: auth.max,
                spent: auth.spent,
                expiry: auth.expiry,
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(AuthorisationsResponse { authorisations })
}

fn load_tab(
    storage: &dyn Storage,
    did: &str,
    service_id: &str,
    denom: &str,
) -> StdResult<TabRecord> {
    TABS.may_load(storage, (did, service_id, denom))?
        .ok_or_else(|| {
            StdError::generic_err(format!("no tab for {did} with {service_id} in {denom}"))
        })
}

fn tab_info(did: String, service_id: String, denom: String, tab: &TabRecord) -> TabInfo {
    TabInfo {
        did,
        service_id,
        denom,
        last_seq: tab.last_seq,
        settled_seq: tab.settled_seq,
        open: tab.open,
        prepaid: tab.prepaid,
        first_delivery_at: tab.first_delivery_at,
        delinquent_seq: tab.delinquent_seq,
        financed_seq: tab.financed_seq,
        financed_by: tab.financed_by.clone(),
        covered: tab.covered,
    }
}

fn tabs(
    deps: Deps,
    did: &str,
    start_after: Option<TabKey>,
    limit: Option<u32>,
) -> StdResult<TabsResponse> {
    let start = start_after
        .as_ref()
        .map(|key| Bound::exclusive((key.service_id.as_str(), key.denom.as_str())));
    let tabs = TABS
        .sub_prefix(did)
        .range(deps.storage, start, None, Order::Ascending)
        .take(page_limit(limit))
        .map(|item| {
            item.map(|((service_id, denom), tab)| {
                tab_info(did.to_string(), service_id, denom, &tab)
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(TabsResponse { tabs })
}

fn deliveries(
    deps: Deps,
    did: &str,
    service_id: &str,
    denom: &str,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<DeliveriesResponse> {
    let tab = load_tab(deps.storage, did, service_id, denom)?;
    let deliveries = DELIVERIES
        .prefix(tab.id)
        .range(
            deps.storage,
            start_after.map(Bound::exclusive),
            None,
            Order::Ascending,
        )
        .take(page_limit(limit))
        .map(|item| {
            item.map(|(seq, d)| Delivery {
                seq,
                agent: d.agent,
                tool: d.tool,
                units: d.units,
                unit_price: d.unit_price,
                amount: d.amount,
                at: d.at,
                settle_by: d.settle_by,
                dispute_by: d.dispute_by,
                claim_hash: d.claim_hash,
                from_prepaid: d.from_prepaid,
                cum_total: d.cum_total,
                cum_prepaid: d.cum_prepaid,
                state: d.state,
                settled: seq <= tab.settled_seq,
                request_hash: d.request_hash,
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(DeliveriesResponse { deliveries })
}

fn credit_limit(
    deps: Deps,
    env: &Env,
    did: String,
    denom: String,
) -> Result<CreditLimitResponse, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let tier = live_tier(deps, &did)?;
    let now = env.block.time.seconds();
    let free = counterparty_bonds(deps, &config, &did, &denom)?;
    let computed = credit::compute(
        deps.storage,
        &deps.querier,
        &config,
        &did,
        &denom,
        tier,
        &free,
        now,
    )?
    .map_or(Uint128::zero(), |detail| detail.limit);
    let delinquent = OWNERS.load(deps.storage, &did)?.delinquent_tabs > 0;
    let effective = if delinquent {
        Uint128::zero()
    } else {
        computed
            .min(credit::terms(&config, &denom, tier).ceiling)
            .min(credit::bond_cap(&free))
    };
    Ok(CreditLimitResponse {
        cached: LIMIT_CACHE.may_load(deps.storage, (&did, &denom))?,
        did,
        denom,
        tier,
        computed,
        effective,
        delinquent,
    })
}

fn headroom(
    deps: Deps,
    env: &Env,
    did: String,
    denom: String,
) -> Result<HeadroomResponse, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let tier = live_tier(deps, &did)?;
    let delinquent = OWNERS.load(deps.storage, &did)?.delinquent_tabs > 0;
    let ceiling = credit::terms(&config, &denom, tier).ceiling;
    let limit = if delinquent || ceiling.is_zero() {
        Uint128::zero()
    } else {
        // As `record_deliveries` sees it: the cache, recomputed only when it
        // no longer holds (another tier, or a Bond it relied on has fallen).
        let free = counterparty_bonds(deps, &config, &did, &denom)?;
        let cached = match terms::current_cache(
            deps.storage,
            LIMIT_CACHE.may_load(deps.storage, (&did, &denom))?,
        )? {
            Some(cache) if credit::cache_holds(&cache, tier, &free) => cache.value,
            _ => credit::compute(
                deps.storage,
                &deps.querier,
                &config,
                &did,
                &denom,
                tier,
                &free,
                env.block.time.seconds(),
            )?
            .map_or(Uint128::zero(), |detail| detail.limit),
        };
        cached.min(ceiling).min(credit::bond_cap(&free))
    };
    let open = PERSON_OPEN
        .may_load(deps.storage, (&did, &denom))?
        .unwrap_or_default();
    Ok(HeadroomResponse {
        did,
        denom,
        limit,
        open,
        headroom: limit.saturating_sub(open),
        delinquent,
    })
}

/// Records in the order they were written, oldest first, each with its ring index.
fn history(
    deps: Deps,
    did: &str,
    denom: &str,
    start_after: Option<u32>,
    limit: Option<u32>,
) -> StdResult<HistoryResponse> {
    let ring = HISTORY_RING as u64;
    let count = HISTORY_COUNT
        .may_load(deps.storage, (did, denom))?
        .unwrap_or_default();
    let held = count.min(ring);
    let oldest = if count >= ring { count % ring } else { 0 };
    let first = match start_after {
        None => 0,
        Some(index) => (u64::from(index) % ring + ring - oldest) % ring + 1,
    };
    let records = (first..held)
        .take(page_limit(limit))
        .map(|position| {
            let index = ((oldest + position) % ring) as u32;
            Ok(HistoryEntry {
                index,
                record: HISTORY.load(deps.storage, (did, denom, index))?,
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(HistoryResponse { records })
}

fn dispute_info(
    did: String,
    service_id: String,
    denom: String,
    seq: u64,
    d: DisputeRecord,
) -> DisputeInfo {
    DisputeInfo {
        did,
        service_id,
        denom,
        seq,
        amount: d.amount,
        credit: d.credit,
        opened_at: d.opened_at,
        reason_hash: d.reason_hash,
        contest_hash: d.contest_hash,
        status: d.status,
        deadline: d.deadline,
        resolved_by: d.resolved_by,
        resolved_at: d.resolved_at,
        financed: d.financed,
        vault: d.vault,
    }
}

fn disputes(
    deps: Deps,
    did: &str,
    start_after: Option<DisputeKey>,
    limit: Option<u32>,
) -> StdResult<DisputesResponse> {
    let start = start_after
        .as_ref()
        .map(|key| Bound::exclusive((key.service_id.as_str(), (key.denom.as_str(), key.seq))));
    let disputes = DISPUTES
        .sub_prefix(did)
        .range(deps.storage, start, None, Order::Ascending)
        .take(page_limit(limit))
        .map(|item| {
            item.map(|((service_id, (denom, seq)), record)| {
                dispute_info(did.to_string(), service_id, denom, seq, record)
            })
        })
        .collect::<StdResult<_>>()?;
    Ok(DisputesResponse { disputes })
}
