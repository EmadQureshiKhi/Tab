//! Storage. Lines, payee addresses and payee DIDs hold the current split
//! version only: `propose_split` removes the previous version's entries.
//! Approvals carry the version in their key as well, so an approval can never
//! count for another version.
//!
//! Merkle mode stores no lines: `CLAIMS`, `PAID_DIDS` and `PAID_ADDRESSES` are
//! written only by `claim`, which runs after quorum, when the split can no
//! longer change, so they always belong to the round's one approved split
//! version.
//!
//! `CONTRIBUTIONS` holds what each address added to a `pro_rata` round (at
//! most `MAX_FUNDERS` entries per round), written by `create_round` and
//! `fund` and, once, by the close or cancel that returns the pool.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::Addr;
use cw_storage_plus::{Item, Map};
use tab_types::rounds::{Approval, Contribution, Line, LineState, RoundInfo};

#[cw_serde]
pub struct Config {
    /// Outputs per `multi_send` message.
    pub max_chunk: u32,
}

pub const CONFIG: Item<Config> = Item::new("config");
/// Id the next round gets; rounds start at 1.
pub const NEXT_ROUND_ID: Item<u64> = Item::new("next_round_id");
pub const ROUNDS: Map<u64, RoundInfo> = Map::new("rounds");
/// `(round_id, index)` -> line of the current split version.
pub const LINES: Map<(u64, u32), Line> = Map::new("lines");
/// `(round_id, did)` -> index of that DID's line in the current split version.
pub const PAYEE_DIDS: Map<(u64, &str), u32> = Map::new("payee_dids");
/// `(round_id, address)` -> index of that address's line in the current split version.
pub const PAYEE_ADDRESSES: Map<(u64, &Addr), u32> = Map::new("payee_addresses");
/// `(round_id, split_version, did)` -> that approver's approval.
pub const APPROVALS: Map<(u64, u32, &str), Approval> = Map::new("approvals");
/// Merkle mode: `(round_id, leaf index)` -> `paid` or `skipped`; a leaf with
/// no entry is pending. A paid leaf is never paid again.
pub const CLAIMS: Map<(u64, u32), LineState> = Map::new("claims");
/// Merkle mode: `(round_id, did)` -> the leaf index that paid that DID, so a
/// DID is paid at most once per round even if the tree lists it twice.
pub const PAID_DIDS: Map<(u64, &str), u32> = Map::new("paid_dids");
/// Merkle mode: `(round_id, address)` -> the leaf index that paid that
/// address, so an address is paid at most once per round even if the tree
/// lists it at two leaves under two DIDs.
pub const PAID_ADDRESSES: Map<(u64, &Addr), u32> = Map::new("paid_addresses");
/// `pro_rata` rounds: `(round_id, funder)` -> what that address added, and
/// what it got back once the round is closed or cancelled.
pub const CONTRIBUTIONS: Map<(u64, &Addr), Contribution> = Map::new("contributions");
