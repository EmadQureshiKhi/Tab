//! Storage. Every key starts with `v`, so none can meet the keys of the
//! embedded cw20-base (`token_info`, `balance`, `allowance`,
//! `allowance_spender`, `marketing_info`, `logo`).

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Empty, Uint128};
use cw_storage_plus::{Item, Map};
use tab_types::vault::{LossCause, PendingParams, VaultParams, WrittenDown};

#[cw_serde]
pub struct Config {
    pub registry: Addr,
    pub book: Addr,
    pub bond: Addr,
    pub treasury: Addr,
    pub denom: String,
    pub params: VaultParams,
}

/// The vault's money, all in its one denom.
///
/// Assets (what shares are worth) are `idle + advanced + clawback`. The rest
/// of the bank balance is owed to someone and is not an asset:
/// `queue_cash` to lenders whose queued shares were filled, `recovery_cash`
/// to the lenders of past losses, `payable` to services. Coins sent by a
/// plain bank send are in none of these and change nothing.
#[cw_serde]
#[derive(Default)]
pub struct Pool {
    pub idle: Uint128,
    pub advanced: Uint128,
    pub clawback: Uint128,
    pub queue_cash: Uint128,
    pub recovery_cash: Uint128,
    pub payable: Uint128,
    /// Discount kept by lenders, ever.
    pub income: Uint128,
    /// Losses that lowered the share price, ever.
    pub losses: Uint128,
}

impl Pool {
    pub fn total_assets(&self) -> Uint128 {
        self.idle + self.advanced + self.clawback
    }
}

/// What the vault has at stake with one service.
#[cw_serde]
#[derive(Default)]
pub struct ServiceExposure {
    /// Advanced cash still out over its financed tabs.
    pub advanced: Uint128,
    /// Holdback the vault will owe it as its financed tabs are paid.
    pub holdback: Uint128,
    /// Holdback kept back for losses already covered; never above `holdback`.
    pub clawback: Uint128,
    /// Owed to it now.
    pub payable: Uint128,
}

/// One financed tab. Amounts are absolute and only ever shrink as money
/// comes in or is lost, so `face = principal + discount + holdback` while
/// the tab is live.
#[cw_serde]
pub struct Position {
    pub face: Uint128,
    pub principal: Uint128,
    pub discount: Uint128,
    pub holdback: Uint128,
    pub through_seq: u64,
    pub first_advanced_at: u64,
    pub last_advanced_at: u64,
    pub written_down: Option<WrittenDown>,
}

/// The redemption queue: batches `head..=open` may hold queued shares.
#[cw_serde]
pub struct Queue {
    /// The oldest batch not fully filled.
    pub head: u64,
    /// The batch new requests join; it closes when cash first reaches it or a
    /// loss is snapshotted.
    pub open: u64,
    /// Queued shares not yet filled, over every batch.
    pub shares: Uint128,
}

impl Default for Queue {
    fn default() -> Self {
        Queue {
            head: 1,
            open: 1,
            shares: Uint128::zero(),
        }
    }
}

#[cw_serde]
#[derive(Default)]
pub struct Batch {
    /// Shares put in by its members.
    pub shares: Uint128,
    /// Of those, filled (and retired).
    pub filled: Uint128,
    /// Cash set aside for its members, shared by the shares each put in.
    pub cash: Uint128,
}

#[cw_serde]
#[derive(Default)]
pub struct Entry {
    pub shares: Uint128,
    pub withdrawn: Uint128,
}

/// A realised loss and the shares of its moment.
#[cw_serde]
pub struct WriteDownRecord {
    pub did: String,
    pub service_id: String,
    pub cause: LossCause,
    pub at: u64,
    pub loss: Uint128,
    /// Shares in balances plus queued shares at the snapshot.
    pub shares: Uint128,
    /// Queued shares then sat in batches `first_batch..=last_batch`.
    pub first_batch: u64,
    pub last_batch: u64,
    pub recovered: Uint128,
    pub claimed: Uint128,
}

#[cw_serde]
pub struct PriceRecord {
    pub at: u64,
    pub height: u64,
    pub total_assets: Uint128,
    pub total_shares: Uint128,
}

pub const CONFIG: Item<Config> = Item::new("vcfg");
pub const PENDING_PARAMS: Item<PendingParams> = Item::new("vpp");
pub const POOL: Item<Pool> = Item::new("vpool");

/// Service id -> exposure.
pub const SERVICES: Map<&str, ServiceExposure> = Map::new("vsvc");
/// DID -> advanced cash still out.
pub const DIDS: Map<&str, Uint128> = Map::new("vdid");
/// (DID, service id) -> financed tab (one denom per vault).
pub const POSITIONS: Map<(&str, &str), Position> = Map::new("vpos");
/// (DID, service id, seq) of financed deliveries already recorded as lost to a dispute.
pub const DISPUTE_LOSSES: Map<(&str, &str, u64), Empty> = Map::new("vdl");

pub const QUEUE: Item<Queue> = Item::new("vq");
/// Batch id -> batch.
pub const BATCHES: Map<u64, Batch> = Map::new("vb");
/// (lender, batch id) -> the lender's place in the batch. Kept for good, so a
/// loss snapshot can always be read back.
pub const ENTRIES: Map<(&Addr, u64), Entry> = Map::new("ve");
/// Shares held back from the redemption queue until `until`: a hold covers
/// an amount, never a holder's whole balance. Past `until` it holds nothing.
#[cw_serde]
#[derive(Default)]
pub struct Hold {
    pub amount: Uint128,
    pub until: u64,
}

impl Hold {
    /// What it holds at `now`.
    pub fn at(&self, now: u64) -> Uint128 {
        if now < self.until {
            self.amount
        } else {
            Uint128::zero()
        }
    }
}

/// Holder -> the shares their own deposits minted, held until `min_hold_secs`
/// after the latest of those deposits. Only the holder's own deposits add to
/// it and push its time.
pub const DEPOSIT_HOLDS: Map<&Addr, Hold> = Map::new("vhd");
/// Most lots of received shares one holder keeps (`RECEIVED_HOLDS`).
pub const MAX_RECEIVED_LOTS: usize = 8;
/// Holder -> lots of shares received while their sender still held them,
/// soonest end first, each held until its own sender's time. Others'
/// transfers add lots here only, so they never hold the holder's own
/// deposits or free shares, and a new arrival never makes an earlier lot
/// wait longer (with every lot taken it joins the soonest lot ending no
/// earlier, or, ending after them all, the newest).
pub const RECEIVED_HOLDS: Map<&Addr, Vec<Hold>> = Map::new("vhr");
/// Lender -> the first batch that may still owe them cash.
pub const CURSORS: Map<&Addr, u64> = Map::new("vcur");

/// Realised losses snapshotted so far; checkpoints are taken only once it is
/// above zero.
pub const EPOCH: Item<u64> = Item::new("vep");
/// (address, epoch) -> share balance at the start of that epoch, written on
/// the first change in the epoch.
pub const BALANCE_CHECKPOINTS: Map<(&Addr, u64), Uint128> = Map::new("vbck");
/// (batch id, epoch) -> the batch's `filled` at the start of that epoch.
pub const BATCH_CHECKPOINTS: Map<(u64, u64), Uint128> = Map::new("vqck");
/// Epoch -> the loss that started it.
pub const WRITE_DOWNS: Map<u64, WriteDownRecord> = Map::new("vwd");
/// (write-down id, lender) -> claimed.
pub const RECOVERY_CLAIMS: Map<(u64, &Addr), Uint128> = Map::new("vrc");

/// Index -> realised share price point.
pub const PRICES: Map<u64, PriceRecord> = Map::new("vpx");
pub const PRICE_COUNT: Item<u64> = Item::new("vpxn");
