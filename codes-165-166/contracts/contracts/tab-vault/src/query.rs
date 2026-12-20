use cosmwasm_std::{to_json_binary, Binary, Deps, Env, Order, StdResult, Uint128};
use cw_storage_plus::Bound;
use tab_types::common::page_limit;
use tab_types::vault::{
    BatchInfo, BatchesResponse, ConfigResponse, DidExposureResponse, LenderResponse, PoolResponse,
    PositionInfo, PositionResponse, PositionsResponse, PriceHistoryResponse, PricePoint, QueryMsg,
    RecoveryResponse, RequiredBondResponse, ServiceExposureResponse, WriteDownInfo,
    WriteDownsResponse, DEFAULT_ENTRY_LIMIT,
};

use crate::error::ContractError;
use crate::lenders::recovery_of;
use crate::math::{required_bond, Price};
use crate::peers;
use crate::queue;
use crate::shares;
use crate::state::{
    Config, Position, ServiceExposure, BATCHES, CONFIG, DIDS, PENDING_PARAMS, POOL, POSITIONS,
    PRICES, QUEUE, SERVICES, WRITE_DOWNS,
};

pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => {
            let c = CONFIG.load(deps.storage)?;
            to_json_binary(&ConfigResponse {
                registry: c.registry,
                book: c.book,
                bond: c.bond,
                treasury: c.treasury,
                denom: c.denom,
                params: c.params,
                pending_params: PENDING_PARAMS.may_load(deps.storage)?,
            })?
        }
        QueryMsg::Pool {} => to_json_binary(&pool(deps)?)?,
        QueryMsg::RequiredBond { service_id, denom } => {
            to_json_binary(&required(deps, service_id, denom)?)?
        }
        QueryMsg::Service { service_id } => {
            let c = CONFIG.load(deps.storage)?;
            let s = SERVICES
                .may_load(deps.storage, &service_id)?
                .unwrap_or_default();
            to_json_binary(&ServiceExposureResponse {
                required_bond: capped_required(deps, &c, &service_id, &s)?,
                service_id,
                advanced: s.advanced,
                holdback: s.holdback,
                clawback: s.clawback,
                payable: s.payable,
            })?
        }
        QueryMsg::Did { did } => to_json_binary(&DidExposureResponse {
            advanced: DIDS.may_load(deps.storage, &did)?.unwrap_or_default(),
            did,
        })?,
        QueryMsg::Position { did, service_id } => {
            let p = POSITIONS.load(deps.storage, (&did, &service_id))?;
            to_json_binary(&PositionResponse {
                position: info(did, service_id, p),
            })?
        }
        QueryMsg::Positions { start_after, limit } => {
            let start = start_after
                .as_ref()
                .map(|k| Bound::exclusive((k.did.as_str(), k.service_id.as_str())));
            let positions = POSITIONS
                .range(deps.storage, start, None, Order::Ascending)
                .take(page_limit(limit))
                .map(|item| {
                    let ((did, service_id), p) = item?;
                    Ok(info(did, service_id, p))
                })
                .collect::<StdResult<Vec<_>>>()?;
            to_json_binary(&PositionsResponse { positions })?
        }
        QueryMsg::Lender { address } => to_json_binary(&lender(deps, address)?)?,
        QueryMsg::Batches { start_after, limit } => {
            let q = QUEUE.load(deps.storage)?;
            let batches = BATCHES
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| {
                    let (id, b) = item?;
                    Ok(BatchInfo {
                        id,
                        shares: b.shares,
                        filled: b.filled,
                        cash: b.cash,
                        open: id == q.open,
                    })
                })
                .collect::<StdResult<Vec<_>>>()?;
            to_json_binary(&BatchesResponse {
                head: q.head,
                open_batch: q.open,
                batches,
            })?
        }
        QueryMsg::WriteDowns { start_after, limit } => {
            let write_downs = WRITE_DOWNS
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| {
                    let (id, w) = item?;
                    Ok(WriteDownInfo {
                        id,
                        did: w.did,
                        service_id: w.service_id,
                        cause: w.cause,
                        at: w.at,
                        loss: w.loss,
                        shares: w.shares,
                        recovered: w.recovered,
                        claimed: w.claimed,
                    })
                })
                .collect::<StdResult<Vec<_>>>()?;
            to_json_binary(&WriteDownsResponse { write_downs })?
        }
        QueryMsg::Recovery {
            write_down_id,
            address,
        } => {
            let address = deps.api.addr_validate(&address)?;
            let (shares, entitled, claimed) = recovery_of(deps.storage, write_down_id, &address)?;
            to_json_binary(&RecoveryResponse {
                write_down_id,
                address,
                shares,
                entitled,
                claimed,
            })?
        }
        QueryMsg::PriceHistory { start_after, limit } => {
            let points = PRICES
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| {
                    let (index, p) = item?;
                    Ok(PricePoint {
                        index,
                        at: p.at,
                        height: p.height,
                        total_assets: p.total_assets,
                        total_shares: p.total_shares,
                        share_price: Price::new(p.total_assets, p.total_shares).decimal(),
                    })
                })
                .collect::<StdResult<Vec<_>>>()?;
            to_json_binary(&PriceHistoryResponse { points })?
        }
        QueryMsg::Balance { address } => to_json_binary(&shares::query_balance(deps, address)?)?,
        QueryMsg::TokenInfo {} => to_json_binary(&shares::query_token_info(deps)?)?,
        QueryMsg::Allowance { owner, spender } => {
            to_json_binary(&shares::query_allowance(deps, owner, spender)?)?
        }
        QueryMsg::AllAllowances {
            owner,
            start_after,
            limit,
        } => to_json_binary(&shares::query_all_allowances(
            deps,
            owner,
            start_after,
            limit,
        )?)?,
        QueryMsg::AllAccounts { start_after, limit } => {
            to_json_binary(&shares::query_all_accounts(deps, start_after, limit)?)?
        }
    })
}

fn info(did: String, service_id: String, p: Position) -> PositionInfo {
    PositionInfo {
        did,
        service_id,
        face: p.face,
        principal: p.principal,
        discount: p.discount,
        holdback: p.holdback,
        through_seq: p.through_seq,
        first_advanced_at: p.first_advanced_at,
        last_advanced_at: p.last_advanced_at,
        written_down: p.written_down,
    }
}

pub fn pool(deps: Deps) -> StdResult<PoolResponse> {
    let c = CONFIG.load(deps.storage)?;
    let p = POOL.load(deps.storage)?;
    let q = QUEUE.load(deps.storage)?;
    let total_shares = queue::total_shares(deps.storage, &q)?;
    Ok(PoolResponse {
        denom: c.denom,
        idle: p.idle,
        advanced: p.advanced,
        clawback: p.clawback,
        total_assets: p.total_assets(),
        total_shares,
        queued_shares: q.shares,
        queue_cash: p.queue_cash,
        recovery_cash: p.recovery_cash,
        payable: p.payable,
        income: p.income,
        losses: p.losses,
        share_price: Price::new(p.total_assets(), total_shares).decimal(),
    })
}

/// The Bond a service must keep for `s`, capped at its whole Bond (free
/// plus pending) in the vault's denom: a vault never needs more than the
/// whole Bond, and tab-bond reads an answer above it as the whole Bond. Zero
/// exposure needs no read; when tab-bond cannot be read, uncapped.
fn capped_required(
    deps: Deps,
    c: &Config,
    service_id: &str,
    s: &ServiceExposure,
) -> StdResult<Uint128> {
    let required = required_bond(s.advanced + s.clawback, c.params.bond_cover_bps)?;
    if required.is_zero() {
        return Ok(required);
    }
    Ok(
        match peers::takeable_bond(&deps.querier, &c.bond, service_id, &c.denom) {
            Ok(bond) => required.min(bond),
            Err(_) => required,
        },
    )
}

/// Never fails: zero for another denom or an unknown service.
fn required(deps: Deps, service_id: String, denom: String) -> StdResult<RequiredBondResponse> {
    let c = CONFIG.load(deps.storage)?;
    let required = if denom != c.denom {
        Uint128::zero()
    } else {
        let s = SERVICES
            .may_load(deps.storage, &service_id)?
            .unwrap_or_default();
        capped_required(deps, &c, &service_id, &s)?
    };
    Ok(RequiredBondResponse {
        service_id,
        denom,
        required,
    })
}

fn lender(deps: Deps, address: String) -> StdResult<LenderResponse> {
    let address = deps.api.addr_validate(&address)?;
    let p = POOL.load(deps.storage)?;
    let q = QUEUE.load(deps.storage)?;
    let balance = shares::balance(deps.storage, &address)?;
    let entries = queue::entries(deps.storage, &address, DEFAULT_ENTRY_LIMIT as usize)?;
    let queued: Uint128 = entries.iter().map(|e| e.queued).sum();
    let claimable: Uint128 = entries.iter().map(|e| e.claimable).sum();
    let value = queue::price(deps.storage, &p, &q)?.cash_for(balance + queued)?;
    Ok(LenderResponse {
        address,
        shares: balance,
        queued,
        claimable,
        value,
        entries,
    })
}
