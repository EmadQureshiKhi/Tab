//! Vault shares: cw20-base's storage and transfer logic, embedded on the
//! vault's own address. Shares are minted only by `deposit` and retired only
//! by the redemption queue; there is no minter, mint, burn or marketing
//! message. Every balance change goes through this module, which first
//! writes the balance checkpoint a loss snapshot needs.

use cosmwasm_std::{
    Addr, Binary, Deps, DepsMut, Env, MessageInfo, Order, Response, StdResult, Storage, Uint128,
};
use cw20_base::state::{TokenInfo, BALANCES, TOKEN_INFO};
use cw_storage_plus::{Bound, Map};
use cw_utils::Expiration;
use tab_types::vault::{
    AllAccountsResponse, AllAllowancesResponse, AllowanceInfo, AllowanceResponse, BalanceResponse,
    ShareExpiry, TokenInfoResponse,
};

use crate::error::ContractError;
use crate::state::{Hold, BALANCE_CHECKPOINTS, DEPOSIT_HOLDS, EPOCH, RECEIVED_HOLDS};

/// The shares of `holder` held from the queue at `now`, and until when the
/// last of them is held (0 when none is).
pub fn held(storage: &dyn Storage, holder: &Addr, now: u64) -> StdResult<(Uint128, u64)> {
    let mut amount = Uint128::zero();
    let mut until = 0;
    for hold in [
        DEPOSIT_HOLDS.may_load(storage, holder)?,
        RECEIVED_HOLDS.may_load(storage, holder)?,
    ]
    .into_iter()
    .flatten()
    {
        let part = hold.at(now);
        if !part.is_zero() {
            amount += part;
            until = until.max(hold.until);
        }
    }
    Ok((amount, until))
}

fn save_hold(
    storage: &mut dyn Storage,
    map: Map<&Addr, Hold>,
    holder: &Addr,
    hold: &Hold,
    now: u64,
) -> StdResult<()> {
    if hold.at(now).is_zero() {
        map.remove(storage, holder);
        Ok(())
    } else {
        map.save(storage, holder, hold)
    }
}

/// Adds `minted` shares of `holder`'s own deposit to their deposit hold,
/// held until `until` (and the rest of that hold no earlier than before).
pub fn hold_deposit(
    storage: &mut dyn Storage,
    holder: &Addr,
    minted: Uint128,
    now: u64,
    until: u64,
) -> StdResult<()> {
    if until <= now || minted.is_zero() {
        return Ok(());
    }
    let mut hold = DEPOSIT_HOLDS.may_load(storage, holder)?.unwrap_or_default();
    hold.amount = hold.at(now) + minted;
    hold.until = hold.until.max(until);
    save_hold(storage, DEPOSIT_HOLDS, holder, &hold, now)
}

/// When `amount` shares move from `from` to `to`: `from`'s free shares move
/// first, so only the part beyond them moves held, from `from`'s received
/// hold first and then its deposit hold, and joins `to`'s received hold with
/// its time. A fresh deposit cannot leave early through another address, and
/// shares `to` already held free stay free.
fn move_holds(
    storage: &mut dyn Storage,
    from: &Addr,
    to: &Addr,
    amount: Uint128,
    now: u64,
) -> StdResult<()> {
    let mut deposit = DEPOSIT_HOLDS.may_load(storage, from)?.unwrap_or_default();
    let mut received = RECEIVED_HOLDS.may_load(storage, from)?.unwrap_or_default();
    let (deposit_held, received_held) = (deposit.at(now), received.at(now));
    let free = balance(storage, from)?.saturating_sub(deposit_held + received_held);
    if amount <= free {
        return Ok(());
    }
    let moved = amount - free;
    let from_received = moved.min(received_held);
    let from_deposit = (moved - from_received).min(deposit_held);
    let mut until = 0;
    if !from_received.is_zero() {
        received.amount = received_held - from_received;
        until = received.until;
        save_hold(storage, RECEIVED_HOLDS, from, &received, now)?;
    }
    if !from_deposit.is_zero() {
        deposit.amount = deposit_held - from_deposit;
        until = until.max(deposit.until);
        save_hold(storage, DEPOSIT_HOLDS, from, &deposit, now)?;
    }
    let mut to_hold = RECEIVED_HOLDS.may_load(storage, to)?.unwrap_or_default();
    to_hold.amount = to_hold.at(now) + from_received + from_deposit;
    to_hold.until = to_hold.until.max(until);
    save_hold(storage, RECEIVED_HOLDS, to, &to_hold, now)
}

pub fn save_token_info(
    storage: &mut dyn Storage,
    name: String,
    symbol: String,
    decimals: u8,
) -> StdResult<()> {
    TOKEN_INFO.save(
        storage,
        &TokenInfo {
            name,
            symbol,
            decimals,
            total_supply: Uint128::zero(),
            mint: None,
        },
    )
}

/// Shares in balances (queued shares are counted by the queue).
pub fn supply(storage: &dyn Storage) -> StdResult<Uint128> {
    Ok(TOKEN_INFO.load(storage)?.total_supply)
}

pub fn balance(storage: &dyn Storage, address: &Addr) -> StdResult<Uint128> {
    Ok(BALANCES.may_load(storage, address)?.unwrap_or_default())
}

/// Saves `address`'s balance as it was at the start of the current epoch,
/// once per epoch, before its first change in it. Nothing is saved before
/// the first loss snapshot.
pub fn checkpoint(storage: &mut dyn Storage, address: &Addr) -> StdResult<()> {
    let epoch = EPOCH.may_load(storage)?.unwrap_or_default();
    if epoch == 0 || BALANCE_CHECKPOINTS.has(storage, (address, epoch)) {
        return Ok(());
    }
    let current = balance(storage, address)?;
    BALANCE_CHECKPOINTS.save(storage, (address, epoch), &current)
}

/// `address`'s balance at the snapshot that started epoch `epoch`.
pub fn balance_at(storage: &dyn Storage, address: &Addr, epoch: u64) -> StdResult<Uint128> {
    let saved = BALANCE_CHECKPOINTS
        .prefix(address)
        .range(
            storage,
            Some(Bound::inclusive(epoch)),
            None,
            Order::Ascending,
        )
        .next()
        .transpose()?;
    match saved {
        Some((_, value)) => Ok(value),
        None => balance(storage, address),
    }
}

pub fn mint(storage: &mut dyn Storage, to: &Addr, amount: Uint128) -> Result<(), ContractError> {
    checkpoint(storage, to)?;
    BALANCES.update(storage, to, |b| -> StdResult<_> {
        Ok(b.unwrap_or_default().checked_add(amount)?)
    })?;
    TOKEN_INFO.update(storage, |mut info| -> StdResult<_> {
        info.total_supply = info.total_supply.checked_add(amount)?;
        Ok(info)
    })?;
    Ok(())
}

pub fn burn(storage: &mut dyn Storage, from: &Addr, amount: Uint128) -> Result<(), ContractError> {
    checkpoint(storage, from)?;
    BALANCES.update(storage, from, |b| -> StdResult<_> {
        Ok(b.unwrap_or_default().checked_sub(amount)?)
    })?;
    TOKEN_INFO.update(storage, |mut info| -> StdResult<_> {
        info.total_supply = info.total_supply.checked_sub(amount)?;
        Ok(info)
    })?;
    Ok(())
}

fn expiration(expires: Option<ShareExpiry>) -> Option<Expiration> {
    expires.map(|e| match e {
        ShareExpiry::AtHeight(h) => Expiration::AtHeight(h),
        ShareExpiry::AtTime(t) => Expiration::AtTime(t),
        ShareExpiry::Never {} => Expiration::Never {},
    })
}

fn share_expiry(expires: Expiration) -> ShareExpiry {
    match expires {
        Expiration::AtHeight(h) => ShareExpiry::AtHeight(h),
        Expiration::AtTime(t) => ShareExpiry::AtTime(t),
        Expiration::Never {} => ShareExpiry::Never {},
    }
}

/// A recipient of shares: a valid address that is not the vault.
fn recipient(deps: &DepsMut, env: &Env, address: &str) -> Result<Addr, ContractError> {
    let address = deps.api.addr_validate(address)?;
    if address == env.contract.address {
        return Err(ContractError::SharesToVault {});
    }
    Ok(address)
}

pub fn transfer(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    to: String,
    amount: Uint128,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let to_addr = recipient(&deps, &env, &to)?;
    checkpoint(deps.storage, &info.sender)?;
    checkpoint(deps.storage, &to_addr)?;
    move_holds(
        deps.storage,
        &info.sender,
        &to_addr,
        amount,
        env.block.time.seconds(),
    )?;
    Ok(cw20_base::contract::execute_transfer(
        deps, env, info, to, amount,
    )?)
}

pub fn send(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    contract: String,
    amount: Uint128,
    msg: Binary,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let to_addr = recipient(&deps, &env, &contract)?;
    checkpoint(deps.storage, &info.sender)?;
    checkpoint(deps.storage, &to_addr)?;
    move_holds(
        deps.storage,
        &info.sender,
        &to_addr,
        amount,
        env.block.time.seconds(),
    )?;
    Ok(cw20_base::contract::execute_send(
        deps, env, info, contract, amount, msg,
    )?)
}

pub fn transfer_from(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    owner: String,
    to: String,
    amount: Uint128,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let owner_addr = deps.api.addr_validate(&owner)?;
    let to_addr = recipient(&deps, &env, &to)?;
    checkpoint(deps.storage, &owner_addr)?;
    checkpoint(deps.storage, &to_addr)?;
    move_holds(
        deps.storage,
        &owner_addr,
        &to_addr,
        amount,
        env.block.time.seconds(),
    )?;
    Ok(cw20_base::allowances::execute_transfer_from(
        deps, env, info, owner, to, amount,
    )?)
}

pub fn send_from(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    owner: String,
    contract: String,
    amount: Uint128,
    msg: Binary,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    let owner_addr = deps.api.addr_validate(&owner)?;
    let to_addr = recipient(&deps, &env, &contract)?;
    checkpoint(deps.storage, &owner_addr)?;
    checkpoint(deps.storage, &to_addr)?;
    move_holds(
        deps.storage,
        &owner_addr,
        &to_addr,
        amount,
        env.block.time.seconds(),
    )?;
    Ok(cw20_base::allowances::execute_send_from(
        deps, env, info, owner, contract, amount, msg,
    )?)
}

pub fn increase_allowance(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    spender: String,
    amount: Uint128,
    expires: Option<ShareExpiry>,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    Ok(cw20_base::allowances::execute_increase_allowance(
        deps,
        env,
        info,
        spender,
        amount,
        expiration(expires),
    )?)
}

pub fn decrease_allowance(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    spender: String,
    amount: Uint128,
    expires: Option<ShareExpiry>,
) -> Result<Response, ContractError> {
    cw_utils::nonpayable(&info)?;
    Ok(cw20_base::allowances::execute_decrease_allowance(
        deps,
        env,
        info,
        spender,
        amount,
        expiration(expires),
    )?)
}

pub fn query_balance(deps: Deps, address: String) -> StdResult<BalanceResponse> {
    let answer = cw20_base::contract::query_balance(deps, address)?;
    Ok(BalanceResponse {
        balance: answer.balance,
    })
}

pub fn query_token_info(deps: Deps) -> StdResult<TokenInfoResponse> {
    let answer = cw20_base::contract::query_token_info(deps)?;
    Ok(TokenInfoResponse {
        name: answer.name,
        symbol: answer.symbol,
        decimals: answer.decimals,
        total_supply: answer.total_supply,
    })
}

pub fn query_allowance(deps: Deps, owner: String, spender: String) -> StdResult<AllowanceResponse> {
    let answer = cw20_base::allowances::query_allowance(deps, owner, spender)?;
    Ok(AllowanceResponse {
        allowance: answer.allowance,
        expires: share_expiry(answer.expires),
    })
}

pub fn query_all_allowances(
    deps: Deps,
    owner: String,
    start_after: Option<String>,
    limit: Option<u32>,
) -> StdResult<AllAllowancesResponse> {
    let answer = cw20_base::enumerable::query_owner_allowances(deps, owner, start_after, limit)?;
    Ok(AllAllowancesResponse {
        allowances: answer
            .allowances
            .into_iter()
            .map(|a| AllowanceInfo {
                spender: a.spender,
                allowance: a.allowance,
                expires: share_expiry(a.expires),
            })
            .collect(),
    })
}

pub fn query_all_accounts(
    deps: Deps,
    start_after: Option<String>,
    limit: Option<u32>,
) -> StdResult<AllAccountsResponse> {
    let answer = cw20_base::enumerable::query_all_accounts(deps, start_after, limit)?;
    Ok(AllAccountsResponse {
        accounts: answer.accounts,
    })
}
