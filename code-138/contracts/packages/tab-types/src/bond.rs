//! `tab-bond`: service Bonds. A Bond only caps credit (95% of the free Bond
//! of a person's counterparties) and is never slashed, except that the vault
//! may `take` from the Bond of a service whose tab it financed and lost on.
//!
//! - `deposit`: anyone, for any registered service, in a denom it accepts.
//! - `request_withdraw`, `cancel_withdraw`, `withdraw`: the service owner
//!   (the registry's `owner` address). Withdrawals wait `notice_secs`, which
//!   must cover the longest settlement window plus the longest dispute response
//!   chain, so a Bond cannot disappear under an open tab.
//! - A request or withdrawal that would leave the free Bond below the vault's
//!   `required_bond{service_id, denom}` is refused.
//! - `take`: the vault only. `set_vault`: curation, once.
//! - None of this reads ME ID.
//!
//! Amounts per (service, denom): `free = staked - withdrawn - taken - pending`.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Uint128};

/// Most services in one `free_sum` query (the most counterparties a limit uses).
pub const MAX_FREE_SUM_SERVICES: usize = 32;

#[cw_serde]
pub struct InstantiateMsg {
    pub registry: String,
    pub curation: String,
    /// Withdrawal notice. At least the longest settlement window plus the
    /// response, escalation and ruling windows (24 h + 24 h + 24 h + 72 h in
    /// production); fixed for the life of the contract.
    pub notice_secs: u64,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Adds the one attached coin to the service's Bond. Anyone; the service
    /// must exist and accept the denom.
    Deposit { service_id: String },
    /// Moves `amount` from free to pending and (re)starts the notice period.
    /// A second request adds to the pending amount and restarts the clock.
    RequestWithdraw {
        service_id: String,
        denom: String,
        amount: Uint128,
    },
    /// Returns the whole pending amount to free.
    CancelWithdraw { service_id: String, denom: String },
    /// Pays the pending amount to the sender (the service owner) once the
    /// notice has passed, after checking the vault requirement again.
    Withdraw { service_id: String, denom: String },
    /// Pays `amount` of the free Bond to `to`. The vault only, for a loss on a
    /// tab it financed.
    Take {
        service_id: String,
        denom: String,
        amount: Uint128,
        to: String,
    },
    /// Sets the vault address. Curation only, once.
    SetVault { vault: String },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Zero for an unknown service or denom.
    #[returns(FreeResponse)]
    Free { service_id: String, denom: String },
    /// Free Bonds of up to 32 services in one denom, and their sum.
    #[returns(FreeSumResponse)]
    FreeSum {
        service_ids: Vec<String>,
        denom: String,
    },
    /// Every denom of one service.
    #[returns(LedgerResponse)]
    Ledger { service_id: String },
}

#[cw_serde]
pub struct ConfigResponse {
    pub registry: Addr,
    pub curation: Addr,
    pub vault: Option<Addr>,
    pub notice_secs: u64,
}

#[cw_serde]
pub struct FreeResponse {
    pub service_id: String,
    pub denom: String,
    pub free: Uint128,
}

#[cw_serde]
pub struct FreeEntry {
    pub service_id: String,
    pub free: Uint128,
}

#[cw_serde]
pub struct FreeSumResponse {
    pub denom: String,
    /// One entry per requested service, in request order.
    pub entries: Vec<FreeEntry>,
    pub total: Uint128,
}

/// One denom of a service's Bond.
#[cw_serde]
pub struct BondPosition {
    pub denom: String,
    pub staked: Uint128,
    pub withdrawn: Uint128,
    pub taken: Uint128,
    pub pending: Uint128,
    /// When the pending amount may be withdrawn; `None` when nothing is pending.
    pub notice_ends: Option<u64>,
    pub free: Uint128,
}

#[cw_serde]
pub struct LedgerResponse {
    pub service_id: String,
    pub positions: Vec<BondPosition>,
}
