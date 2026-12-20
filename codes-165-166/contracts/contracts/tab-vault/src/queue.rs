//! The redemption queue.
//!
//! Requests join the open batch. Cash fills the oldest batch first, at the
//! realised share price of the moment; the first cash that reaches the open
//! batch closes it, so a batch's members are fixed before it shares any cash
//! and each member gets exactly its shares' part of every fill (pro rata
//! within a batch, oldest batch first). In a crunch nothing fills, every
//! request lands in the same open batch, and returning cash is shared pro
//! rata among them all.
//!
//! Gas stays bounded: a fill touches at most `limit` batches, and a lender's
//! `withdraw` reads only their own entries from their cursor.
//!
//! Exit: every cash arrival (a deposit, a settlement, a dispute release, a
//! Bond take) fills the queue before the cash can be advanced again, and
//! `advance` is refused while any share is queued, so once cash returns a
//! lender needs nobody: `process_queue` and `withdraw` are open to them.

use cosmwasm_std::{Addr, Order, StdResult, Storage, Uint128};
use cw_storage_plus::Bound;
use tab_types::vault::{QueueEntryInfo, MAX_FILL_BATCHES};

use crate::error::ContractError;
use crate::math::{mul_div_floor, Price};
use crate::shares;
use crate::state::{
    Batch, Entry, Pool, Queue, BATCHES, BATCH_CHECKPOINTS, CURSORS, ENTRIES, EPOCH, POOL, QUEUE,
};

/// Shares in balances plus queued shares: what every asset is shared by.
pub fn total_shares(storage: &dyn Storage, queue: &Queue) -> StdResult<Uint128> {
    Ok(shares::supply(storage)? + queue.shares)
}

/// The realised share price now.
pub fn price(storage: &dyn Storage, pool: &Pool, queue: &Queue) -> StdResult<Price> {
    Ok(Price::new(
        pool.total_assets(),
        total_shares(storage, queue)?,
    ))
}

pub fn fill_limit(limit: Option<u32>, default: u32) -> u32 {
    limit.unwrap_or(default).clamp(1, MAX_FILL_BATCHES)
}

/// What one fill did.
#[derive(Default, Debug, PartialEq)]
pub struct Filled {
    pub batches: u32,
    pub shares: Uint128,
    pub cash: Uint128,
}

/// Saves a batch's `filled` as it was at the start of the current epoch,
/// once per epoch, before its first fill in it.
fn checkpoint_batch(storage: &mut dyn Storage, id: u64, batch: &Batch) -> StdResult<()> {
    let epoch = EPOCH.may_load(storage)?.unwrap_or_default();
    if epoch == 0 || BATCH_CHECKPOINTS.has(storage, (id, epoch)) {
        return Ok(());
    }
    BATCH_CHECKPOINTS.save(storage, (id, epoch), &batch.filled)
}

/// A batch's `filled` at the snapshot that started epoch `epoch`.
pub fn filled_at(storage: &dyn Storage, id: u64, batch: &Batch, epoch: u64) -> StdResult<Uint128> {
    let saved = BATCH_CHECKPOINTS
        .prefix(id)
        .range(
            storage,
            Some(Bound::inclusive(epoch)),
            None,
            Order::Ascending,
        )
        .next()
        .transpose()?;
    Ok(saved.map(|(_, v)| v).unwrap_or(batch.filled))
}

/// Fills queued shares from idle cash, oldest batch first, touching at most
/// `max_batches` batches. Updates and saves the pool and the queue.
pub fn fill(storage: &mut dyn Storage, max_batches: u32) -> StdResult<Filled> {
    let mut pool = POOL.load(storage)?;
    let mut queue = QUEUE.load(storage)?;
    let mut out = Filled::default();
    while out.batches < max_batches && queue.head <= queue.open {
        let id = queue.head;
        let mut batch = BATCHES.may_load(storage, id)?.unwrap_or_default();
        let remaining = batch.shares - batch.filled;
        if remaining.is_zero() {
            if id == queue.open {
                break;
            }
            queue.head += 1;
            continue;
        }
        let price = price(storage, &pool, &queue)?;
        // The whole batch when idle cash covers what it is worth (shares are
        // fully backed, so the last ones always fit once cash is back);
        // otherwise as many shares as idle cash buys. Rounded down: never
        // more than the shares are worth, never more than idle.
        let all = price.cash_for(remaining)?;
        let (shares, cash) = if all <= pool.idle {
            (remaining, all)
        } else {
            let shares = price.shares_for(pool.idle)?.min(remaining);
            (shares, price.cash_for(shares)?.min(pool.idle))
        };
        if shares.is_zero() {
            break;
        }
        checkpoint_batch(storage, id, &batch)?;
        batch.filled += shares;
        batch.cash += cash;
        BATCHES.save(storage, id, &batch)?;
        queue.shares -= shares;
        pool.idle -= cash;
        pool.queue_cash += cash;
        out.batches += 1;
        out.shares += shares;
        out.cash += cash;
        // Cash has reached this batch: its members are now fixed.
        if id == queue.open {
            queue.open += 1;
        }
        if batch.filled == batch.shares {
            queue.head += 1;
        } else {
            break;
        }
    }
    POOL.save(storage, &pool)?;
    QUEUE.save(storage, &queue)?;
    Ok(out)
}

/// Moves `amount` of `lender`'s shares into the open batch. Returns its id.
pub fn enqueue(
    storage: &mut dyn Storage,
    lender: &Addr,
    amount: Uint128,
) -> Result<u64, ContractError> {
    if amount.is_zero() {
        return Err(ContractError::ZeroAmount {});
    }
    shares::burn(storage, lender, amount)?;
    let mut queue = QUEUE.load(storage)?;
    let id = queue.open;
    let mut batch = BATCHES.may_load(storage, id)?.unwrap_or_default();
    batch.shares += amount;
    BATCHES.save(storage, id, &batch)?;
    let mut entry = ENTRIES.may_load(storage, (lender, id))?.unwrap_or_default();
    entry.shares += amount;
    ENTRIES.save(storage, (lender, id), &entry)?;
    queue.shares += amount;
    QUEUE.save(storage, &queue)?;
    let cursor = CURSORS.may_load(storage, lender)?.unwrap_or(id);
    CURSORS.save(storage, lender, &cursor.min(id))?;
    Ok(id)
}

/// A member's part of a batch's cash so far, rounded down.
fn entitled(entry: &Entry, batch: &Batch) -> StdResult<Uint128> {
    if batch.shares.is_zero() {
        return Ok(Uint128::zero());
    }
    mul_div_floor(entry.shares, batch.cash, batch.shares)
}

/// Marks as withdrawn the cash filled for `lender`'s entries, from their
/// cursor, reading at most `limit` entries; moves the cursor past entries
/// that are fully filled and withdrawn. Returns the amount to pay.
pub fn take_filled_cash(
    storage: &mut dyn Storage,
    lender: &Addr,
    limit: u32,
) -> StdResult<Uint128> {
    let Some(cursor) = CURSORS.may_load(storage, lender)? else {
        return Ok(Uint128::zero());
    };
    let entries: Vec<(u64, Entry)> = ENTRIES
        .prefix(lender)
        .range(
            storage,
            Some(Bound::inclusive(cursor)),
            None,
            Order::Ascending,
        )
        .take(limit as usize)
        .collect::<StdResult<_>>()?;
    let exhausted = entries.len() < limit as usize;
    let mut total = Uint128::zero();
    let mut next_cursor = cursor;
    let mut contiguous = true;
    for (id, mut entry) in entries {
        let batch = BATCHES.may_load(storage, id)?.unwrap_or_default();
        let due = entitled(&entry, &batch)?;
        if due > entry.withdrawn {
            total += due - entry.withdrawn;
            entry.withdrawn = due;
            ENTRIES.save(storage, (lender, id), &entry)?;
        }
        if contiguous && batch.filled == batch.shares {
            next_cursor = id + 1;
        } else {
            contiguous = false;
        }
    }
    if exhausted && contiguous {
        // Every entry is fully filled and withdrawn: nothing can owe this
        // lender cash until they queue again.
        CURSORS.remove(storage, lender);
    } else if next_cursor != cursor {
        CURSORS.save(storage, lender, &next_cursor)?;
    }
    if !total.is_zero() {
        let mut pool = POOL.load(storage)?;
        pool.queue_cash -= total;
        POOL.save(storage, &pool)?;
    }
    Ok(total)
}

/// `lender`'s entries from their cursor, at most `limit`.
pub fn entries(
    storage: &dyn Storage,
    lender: &Addr,
    limit: usize,
) -> StdResult<Vec<QueueEntryInfo>> {
    let Some(cursor) = CURSORS.may_load(storage, lender)? else {
        return Ok(vec![]);
    };
    ENTRIES
        .prefix(lender)
        .range(
            storage,
            Some(Bound::inclusive(cursor)),
            None,
            Order::Ascending,
        )
        .take(limit)
        .map(|item| {
            let (id, entry) = item?;
            let batch = BATCHES.may_load(storage, id)?.unwrap_or_default();
            let queued = if batch.shares.is_zero() {
                Uint128::zero()
            } else {
                mul_div_floor(entry.shares, batch.shares - batch.filled, batch.shares)?
            };
            let due = entitled(&entry, &batch)?;
            Ok(QueueEntryInfo {
                batch: id,
                shares: entry.shares,
                queued,
                withdrawn: entry.withdrawn,
                claimable: due.saturating_sub(entry.withdrawn),
            })
        })
        .collect()
}

/// `lender`'s queued shares at the snapshot of write-down `epoch`, which
/// found queued shares in batches `first..=last`.
pub fn queued_at(
    storage: &dyn Storage,
    lender: &Addr,
    epoch: u64,
    first: u64,
    last: u64,
) -> StdResult<Uint128> {
    if last < first {
        return Ok(Uint128::zero());
    }
    let mut total = Uint128::zero();
    for item in ENTRIES.prefix(lender).range(
        storage,
        Some(Bound::inclusive(first)),
        Some(Bound::inclusive(last)),
        Order::Ascending,
    ) {
        let (id, entry) = item?;
        let batch = BATCHES.may_load(storage, id)?.unwrap_or_default();
        if batch.shares.is_zero() {
            continue;
        }
        let filled = filled_at(storage, id, &batch, epoch)?;
        total += mul_div_floor(entry.shares, batch.shares - filled, batch.shares)?;
    }
    Ok(total)
}
