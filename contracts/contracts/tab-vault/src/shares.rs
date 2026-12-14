//! Vault shares: cw20-base's storage and transfer logic, embedded on the
//! vault's own address. Shares are minted only by `deposit` and retired only
//! by the redemption queue; there is no minter, mint, burn or marketing
//! message. Every balance change goes through this module, which first
//! writes the balance checkpoint a loss snapshot needs.

use cosmwasm_std::{
    Addr, Binary, Deps, DepsMut, Env, MessageInfo, Order, Response, StdResult, Storage, Uint128,
};
use cw20_base::state::{TokenInfo, BALANCES, TOKEN_INFO};
use cw_storage_plus::Bound;
use cw_utils::Expiration;
use tab_types::vault::{
    AllAccountsResponse, AllAllowancesResponse, AllowanceInfo, AllowanceResponse, BalanceResponse,
    ShareExpiry, TokenInfoResponse,
};

use crate::error::ContractError;
use crate::state::{
    Hold, BALANCE_CHECKPOINTS, DEPOSIT_HOLDS, EPOCH, MAX_RECEIVED_LOTS, RECEIVED_HOLDS,
};

/// The received lots of `holder` still holding something at `now`, soonest first.
fn received_lots(storage: &dyn Storage, holder: &Addr, now: u64) -> StdResult<Vec<Hold>> {
    let mut lots = RECEIVED_HOLDS
        .may_load(storage, holder)?
        .unwrap_or_default();
    lots.retain(|lot| !lot.at(now).is_zero());
    Ok(lots)
}

fn save_received_lots(storage: &mut dyn Storage, holder: &Addr, lots: &[Hold]) -> StdResult<()> {
    if lots.is_empty() {
        RECEIVED_HOLDS.remove(storage, holder);
        Ok(())
    } else {
        RECEIVED_HOLDS.save(storage, holder, &lots.to_vec())
    }
}

/// Adds `amount` received shares held until `until` to `lots` (live lots,
/// soonest first). No arrival ever moves an existing lot's end: it joins a
/// lot ending at the same time, or a new lot; with `MAX_RECEIVED_LOTS`
/// already live, it joins the soonest lot ending no earlier than it (its own
/// wait may grow, no one else's). An arrival ending after every live lot
/// when none is free is refused: `false`.
fn add_lot(lots: &mut Vec<Hold>, amount: Uint128, until: u64) -> bool {
    if amount.is_zero() {
        return true;
    }
    if let Some(lot) = lots.iter_mut().find(|lot| lot.until == until) {
        lot.amount += amount;
    } else if lots.len() < MAX_RECEIVED_LOTS {
        let at = lots.partition_point(|lot| lot.until < until);
        lots.insert(at, Hold { amount, until });
    } else if let Some(lot) = lots.iter_mut().find(|lot| lot.until >= until) {
        lot.amount += amount;
    } else {
        return false;
    }
    true
}

/// The shares of `holder` held from the queue at `now`, and until when the
/// last of them is held (0 when none is).
pub fn held(storage: &dyn Storage, holder: &Addr, now: u64) -> StdResult<(Uint128, u64)> {
    let mut lots = received_lots(storage, holder, now)?;
    if let Some(deposit) = DEPOSIT_HOLDS.may_load(storage, holder)? {
        lots.push(deposit);
    }
    let mut amount = Uint128::zero();
    let mut until = 0;
    for lot in lots {
        let part = lot.at(now);
        if !part.is_zero() {
            amount += part;
            until = until.max(lot.until);
        }
    }
    Ok((amount, until))
}

fn save_deposit_hold(
    storage: &mut dyn Storage,
    holder: &Addr,
    hold: &Hold,
    now: u64,
) -> StdResult<()> {
    if hold.at(now).is_zero() {
        DEPOSIT_HOLDS.remove(storage, holder);
        Ok(())
    } else {
        DEPOSIT_HOLDS.save(storage, holder, hold)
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
    save_deposit_hold(storage, holder, &hold, now)
}

/// When `amount` shares move from `from` to `to`: `from`'s free shares move
/// first, so only the part beyond them moves held: from `from`'s received
/// lots, latest first, and then its deposit hold, each part keeping its own
/// time in `to`'s received lots. A fresh deposit cannot leave early through
/// another address, shares `to` already held free stay free, and shares `to`
/// received earlier wait no longer than they did: a held part that would have
/// to move an existing lot's end refuses the whole transfer.
fn move_holds(
    storage: &mut dyn Storage,
    from: &Addr,
    to: &Addr,
    amount: Uint128,
    now: u64,
) -> Result<(), ContractError> {
    let mut deposit = DEPOSIT_HOLDS.may_load(storage, from)?.unwrap_or_default();
    let mut received = received_lots(storage, from, now)?;
    let deposit_held = deposit.at(now);
    let received_held: Uint128 = received.iter().map(|lot| lot.amount).sum();
    let free = balance(storage, from)?.saturating_sub(deposit_held + received_held);
    if amount <= free {
        return Ok(());
    }
    let mut left = amount - free;
    let mut parts: Vec<Hold> = vec![];
    for lot in received.iter_mut().rev() {
        if left.is_zero() {
            break;
        }
        let part = left.min(lot.amount);
        lot.amount -= part;
        left -= part;
        parts.push(Hold {
            amount: part,
            until: lot.until,
        });
    }
    received.retain(|lot| !lot.amount.is_zero());
    save_received_lots(storage, from, &received)?;
    let from_deposit = left.min(deposit_held);
    if !from_deposit.is_zero() {
        deposit.amount = deposit_held - from_deposit;
        save_deposit_hold(storage, from, &deposit, now)?;
        parts.push(Hold {
            amount: from_deposit,
            until: deposit.until,
        });
    }
    let mut lots = received_lots(storage, to, now)?;
    for part in parts {
        if !add_lot(&mut lots, part.amount, part.until) {
            return Err(ContractError::ReceiverLotsFull {
                recipient: to.to_string(),
                until: part.until,
            });
        }
    }
    Ok(save_received_lots(storage, to, &lots)?)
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
