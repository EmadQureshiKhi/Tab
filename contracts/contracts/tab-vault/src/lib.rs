//! `tab-vault`: Tab Vault on ME Network, one instance per denom.
//!
//! Lenders deposit and receive shares (a cw20 on the vault's own address);
//! a curated service sells a person's open, approved deliveries to the vault
//! for instant cash at a discount; the person's settlement pays the vault
//! back through tab-book; the service's Bond takes the first loss. The full
//! interface and its rules are documented in `tab_types::vault`.
//!
//! - `lenders`: deposit, the redemption queue, withdrawals, recovery claims.
//! - `queue`: batches filled pro rata from idle cash, oldest first.
//! - `finance`: advances, the tab-book hooks, losses, paying services.
//! - `shares`: the embedded cw20-base, with balance checkpoints for loss snapshots.
//! - `params`: parameter changes through the registry's curation and timelock.
//! - `math`: conversions and splits, every rounding against the caller.
//! - `peers`: lenient reads of the registry, book and bond.
//!
//! The vault never reads ME ID: redemptions and every payment work for anyone.
#![forbid(unsafe_code)]

pub mod contract;
mod emit;
pub mod error;
pub mod finance;
pub mod lenders;
pub mod math;
pub mod params;
pub mod peers;
pub mod query;
pub mod queue;
pub mod shares;
pub mod state;

pub use crate::error::ContractError;
