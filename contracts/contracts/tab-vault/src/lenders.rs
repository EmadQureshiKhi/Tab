//! Deposits, redemptions and recovery claims. None of this reads ME ID or
//! needs anyone's cooperation.

use cosmwasm_std::{coins, Addr, BankMsg, DepsMut, Env, MessageInfo, Response, Storage, Uint128};
use tab_types::events::{key as k, kind};
use tab_types::vault::{DEAD_SHARES, DEFAULT_ENTRY_LIMIT, DEFAULT_FILL_BATCHES, MAX_FILL_BATCHES};

use crate::emit::Ev;
use crate::error::ContractError;
use crate::finance::fill_into;
use crate::math::mul_div_floor;
use crate::queue;
use crate::shares;
use crate::state::{CONFIG, POOL, QUEUE, RECOVERY_CLAIMS, WRITE_DOWNS};

type Res = Result<Response, ContractError>;

pub fn deposit(deps: DepsMut, env: Env, info: MessageInfo) -> Res {
    let config = CONFIG.load(deps.storage)?;
    let amount = cw_utils::must_pay(&info, &config.denom)?;
    let mut pool = POOL.load(deps.storage)?;
    let queue_state = QUEUE.load(deps.storage)?;
    let price = queue::price(deps.storage, &pool, &queue_state)?;
    if price.shares.is_zero() {
        // The first deposit locks DEAD_SHARES of its shares for good.
        let dead = Uint128::new(DEAD_SHARES);
        if amount <= dead {
            return Err(ContractError::FirstDepositTooSmall {
                min: dead + Uint128::one(),
            });
        }
        shares::mint(deps.storage, &env.contract.address, dead)?;
    } else if price.assets.is_zero() {
        return Err(ContractError::AssetsLost {});
    }
    let minted = if price.shares.is_zero() {
        amount - Uint128::new(DEAD_SHARES)
    } else {
        price.shares_for(amount)?
    };
    if minted.is_zero() {
        return Err(ContractError::ZeroShares {});
    }
    shares::mint(deps.storage, &info.sender, minted)?;
    let now = env.block.time.seconds();
    shares::hold_deposit(
        deps.storage,
        &info.sender,
        minted,
        now,
        now.saturating_add(config.params.min_hold_secs),
    )?;
    pool.idle += amount;
    POOL.save(deps.storage, &pool)?;
    let total_shares = queue::total_shares(deps.storage, &queue_state)?;
    let response = Response::new().add_event(
        Ev::new(kind::VAULT_DEPOSITED)
            .a(k::LENDER, &info.sender)
            .a(k::AMOUNT, amount.to_string())
            .a(k::SHARES, minted.to_string())
            .a(k::TOTAL_ASSETS, pool.total_assets().to_string())
            .a(k::TOTAL_SHARES, total_shares.to_string())
            .done(),
    );
    // New cash fills waiting redemptions before it can be advanced.
    fill_into(deps.storage, DEFAULT_FILL_BATCHES, response)
}

/// Pays `lender` the cash filled for their queued shares, if any.
fn pay_filled(
    storage: &mut dyn Storage,
    denom: &str,
    lender: &Addr,
    limit: u32,
    response: Response,
) -> Result<(Response, Uint128), ContractError> {
    let amount = queue::take_filled_cash(storage, lender, limit)?;
    if amount.is_zero() {
        return Ok((response, amount));
    }
    Ok((
        response
            .add_message(BankMsg::Send {
                to_address: lender.to_string(),
                amount: coins(amount.u128(), denom),
            })
            .add_event(
                Ev::new(kind::VAULT_WITHDRAWN)
                    .a(k::LENDER, lender)
                    .a(k::AMOUNT, amount.to_string())
                    .done(),
            ),
        amount,
    ))
}

pub fn request_redeem(deps: DepsMut, env: Env, info: MessageInfo, amount: Uint128) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    // Held shares wait; the sender's other shares never do.
    let (held, until) = shares::held(deps.storage, &info.sender, env.block.time.seconds())?;
    if !held.is_zero() && amount > shares::balance(deps.storage, &info.sender)?.saturating_sub(held)
    {
        return Err(ContractError::HoldRunning { held, until });
    }
    let batch = queue::enqueue(deps.storage, &info.sender, amount)?;
    let response = Response::new().add_event(
        Ev::new(kind::VAULT_REDEEM_REQUESTED)
            .a(k::LENDER, &info.sender)
            .a(k::SHARES, amount.to_string())
            .a(k::BATCH, batch.to_string())
            .done(),
    );
    let response = fill_into(deps.storage, DEFAULT_FILL_BATCHES, response)?;
    let (response, _) = pay_filled(
        deps.storage,
        &config.denom,
        &info.sender,
        DEFAULT_ENTRY_LIMIT,
        response,
    )?;
    Ok(response)
}

pub fn withdraw(deps: DepsMut, info: MessageInfo, limit: Option<u32>) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let limit = limit
        .unwrap_or(DEFAULT_ENTRY_LIMIT)
        .clamp(1, MAX_FILL_BATCHES);
    let (response, amount) = pay_filled(
        deps.storage,
        &config.denom,
        &info.sender,
        limit,
        Response::new(),
    )?;
    if amount.is_zero() {
        return Err(ContractError::NothingToWithdraw {});
    }
    Ok(response)
}

pub fn process_queue(deps: DepsMut, info: MessageInfo, limit: Option<u32>) -> Res {
    cw_utils::nonpayable(&info)?;
    let limit = queue::fill_limit(limit, DEFAULT_FILL_BATCHES);
    fill_into(deps.storage, limit, Response::new())
}

/// The shares `lender` held at write-down `id`, queued ones included, and
/// their share of what was recovered so far.
pub fn recovery_of(
    storage: &dyn Storage,
    id: u64,
    lender: &Addr,
) -> Result<(Uint128, Uint128, Uint128), ContractError> {
    let record = WRITE_DOWNS
        .may_load(storage, id)?
        .ok_or(ContractError::WriteDownUnknown { id })?;
    let held = shares::balance_at(storage, lender, id)?
        + queue::queued_at(storage, lender, id, record.first_batch, record.last_batch)?;
    let entitled = if record.shares.is_zero() {
        Uint128::zero()
    } else {
        mul_div_floor(record.recovered, held, record.shares)?
    };
    let claimed = RECOVERY_CLAIMS
        .may_load(storage, (id, lender))?
        .unwrap_or_default();
    Ok((held, entitled, claimed))
}

pub fn claim_recovery(deps: DepsMut, info: MessageInfo, id: u64) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let (_, entitled, claimed) = recovery_of(deps.storage, id, &info.sender)?;
    let amount = entitled.saturating_sub(claimed);
    if amount.is_zero() {
        return Err(ContractError::NothingToClaim { id });
    }
    RECOVERY_CLAIMS.save(deps.storage, (id, &info.sender), &entitled)?;
    let mut record = WRITE_DOWNS.load(deps.storage, id)?;
    record.claimed += amount;
    WRITE_DOWNS.save(deps.storage, id, &record)?;
    let mut pool = POOL.load(deps.storage)?;
    pool.recovery_cash -= amount;
    POOL.save(deps.storage, &pool)?;
    Ok(Response::new()
        .add_message(BankMsg::Send {
            to_address: info.sender.to_string(),
            amount: coins(amount.u128(), &config.denom),
        })
        .add_event(
            Ev::new(kind::VAULT_RECOVERY_CLAIMED)
                .a(k::WRITE_DOWN_ID, id.to_string())
                .a(k::LENDER, &info.sender)
                .a(k::AMOUNT, amount.to_string())
                .done(),
        ))
}
