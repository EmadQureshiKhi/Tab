//! `tab-bond`: service Bonds. A Bond only caps credit (95% of the free Bond
//! of a person's counterparties) and is never slashed, except that the vault
//! may `take` from the Bond of a service whose tab it financed and lost on.
//!
//! - `deposit`: anyone, for any registered service, in a denom it accepts.
//! - `request_withdraw`, `cancel_withdraw`, `withdraw`: the service owner
//!   (the registry's `owner` address). Withdrawals wait `notice_secs`, which
//!   must cover the longest settlement window plus the longest dispute response
//!   chain, so a Bond cannot disappear under an open tab.
//! - A request or withdrawal that would leave the free Bond below what the
//!   vaults require (`required_bond{service_id, denom}`, summed over the vault
//!   and every retiring vault, each answer capped at the Bond) is refused. A
//!   vault that does not answer never blocks an exit for good: a request
//!   counts it as zero, and a withdrawal waits at most one more notice, then
//!   counts it as zero; the other vaults' answers always count.
//! - A vault that answers holds at most the whole Bond, for as long as it
//!   answers. Curation frees Bonds from a broken or hostile one by replacing
//!   it and then proposing its removal from the retiring vaults
//!   (`propose_removal`): in force one notice later when a witness shows it
//!   does not answer as a vault must, else after the registry's migrate
//!   delay, whatever it answers. An empty retiring vault is released before
//!   every withdrawal request and withdrawal.
//! - `take`: the vault only, from the free Bond first and then from the amount
//!   pending withdrawal: as with unbonding, a requested withdrawal stays first
//!   loss until it is paid out.
//! - The vault is set, and may be replaced, in two steps: the registry's current curation
//!   proposes it and anyone accepts it from the longer of twice the notice
//!   plus one second and the registry's migrate delay after the proposal, so
//!   an owner who requests a withdrawal within one notice of the proposal can
//!   withdraw strictly before a vault can take, and a vault (which can take
//!   from Bonds) never arrives sooner than a code upgrade could.
//! - A requested withdrawal keeps counting toward the credit of the service's
//!   counterparties for `credit_grace_secs` after the request (the `credit`
//!   that `free` and `free_sum` answer), so a request never cuts every
//!   person's credit at once; the withdrawal itself still waits the notice.
//! - Curation is always the registry's current curation, read live; the bond
//!   keeps none of its own. None of this reads ME ID.
//!
//! Amounts per (service, denom): `free = staked - withdrawn - taken - pending`,
//! and `credit = free + pending` until `credit_grace_secs` after the latest
//! request, `free` after it.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Uint128};

/// Most services in one `free_sum` query (the most counterparties a limit uses).
pub const MAX_FREE_SUM_SERVICES: usize = 32;
/// Longest withdrawal notice (90 days), so a mistaken value cannot lock every
/// Bond for good.
pub const MAX_NOTICE_SECS: u64 = 90 * 86_400;
/// Most replaced vaults the bond keeps holding to their requirement.
pub const MAX_RETIRING: usize = 4;
/// The service id a vault candidate is asked about (`required_bond`) when it is
/// proposed and accepted. No service has it; the vault must answer anyway.
pub const VAULT_PROBE_SERVICE_ID: &str = "tab.bond.probe";
/// The denom of that probe.
pub const VAULT_PROBE_DENOM: &str = "umec";

#[cw_serde]
pub struct InstantiateMsg {
    pub registry: String,
    /// Withdrawal notice. At least the longest settlement window plus the
    /// response, escalation and ruling windows (24 h + 24 h + 24 h + 72 h in
    /// production); fixed for the life of the contract. Instantiation reads the
    /// registry's config and refuses a notice shorter than its
    /// `max_settlement_window_secs` or longer than `MAX_NOTICE_SECS`.
    pub notice_secs: u64,
    /// How long a requested withdrawal keeps counting toward credit after the
    /// request (`credit` in `free` and `free_sum`, what tab-book reads for a
    /// limit): 72 h on mainnet, the longest settlement window, so tabs open
    /// at the request can be settled before the counterparties' credit falls;
    /// 300 s on testnet. Below `notice_secs`, so the amount stops counting
    /// before it can be withdrawn; zero counts nothing pending. Fixed for the
    /// life of the contract.
    pub credit_grace_secs: u64,
}

/// The bond's migrate message. `credit_grace_secs` is fixed for good once
/// set: migrating from before 0.4.0 must give it (same rules as at
/// instantiation), and from 0.4.0 on it must be `None`.
#[cw_serde]
#[derive(Default)]
pub struct MigrateMsg {
    pub credit_grace_secs: Option<u64>,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Adds the one attached coin to the service's Bond. Anyone; the service
    /// must exist and accept the denom.
    Deposit { service_id: String },
    /// Moves `amount` from free to pending and (re)starts the notice period.
    /// A second request adds to the pending amount and restarts the clock,
    /// the notice and the credit grace both. The whole pending amount counts
    /// toward credit until `credit_grace_secs` after the request.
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
    /// Pays `amount` to `to` from the free Bond first, then from the amount
    /// pending withdrawal. The vault only, for a loss on a tab it financed.
    /// `to` must not be the bond itself or a module account the bank refuses
    /// to pay.
    Take {
        service_id: String,
        denom: String,
        amount: Uint128,
        to: String,
    },
    /// Proposes the vault, or a replacement for it (not the vault in force).
    /// The registry's current curation only. `vault` must be a contract whose
    /// admin is the registry (so curation can always migrate it) and that
    /// answers `required_bond` for `VAULT_PROBE_SERVICE_ID` in `VAULT_PROBE_DENOM`. Replaces an earlier
    /// proposal and restarts its delay: the longer of twice the notice plus
    /// one second and the registry's `migrate_delay_secs`, read now. A vault
    /// can take from Bonds, so it waits at least as long as a code upgrade
    /// would.
    ProposeVault { vault: String },
    /// Sets the proposed vault in place of any earlier one. Anyone, from
    /// `accept_after` (see `propose_vault`), while the registry's curation is
    /// still the one that proposed it and the vault still answers the probe.
    AcceptVault {},
    /// Drops the proposal. The registry's current curation only.
    CancelVault {},
    /// Stops holding replaced vaults to their requirement once their pool
    /// reports nothing advanced and nothing owed back. Anyone.
    ReleaseVaults {},
    /// Proposes to stop holding a retiring vault. When the witness shows it
    /// does not answer as a vault must (its `required_bond{service_id, denom}`
    /// fails, or is above that service's Bond in that denom, free plus
    /// pending, which a vault never requires; `VAULT_PROBE_SERVICE_ID` in
    /// `VAULT_PROBE_DENOM` has no Bond), the removal comes into force one
    /// notice later if it still does not; otherwise after the registry's
    /// `migrate_delay_secs`, whatever it answers. The registry's current
    /// curation only. Replaces an earlier proposal and restarts its delay.
    ProposeRemoval {
        vault: String,
        service_id: String,
        denom: String,
    },
    /// Records the proposed removal for good. Anyone, from `remove_after`,
    /// while the registry's curation is still the one that proposed it, the
    /// vault is still retiring and, for a witnessed removal, it still does not
    /// answer as a vault must on the witness. The same conditions already
    /// stop the bond holding services to it and letting it take before this
    /// call.
    RemoveVault {},
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// The free Bond and what counts toward credit; zero for an unknown
    /// service, or an unknown or malformed denom.
    #[returns(FreeResponse)]
    Free { service_id: String, denom: String },
    /// Free Bonds of up to 32 services in one denom, what of each counts
    /// toward credit, and the sum of the free Bonds. Fails for more than 32
    /// ids or an id listed twice, so a Bond is never counted twice.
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
    /// Set (or replaced) by `accept_vault`; `None` until then.
    pub vault: Option<Addr>,
    /// A vault proposed and not yet accepted.
    pub proposed_vault: Option<VaultProposal>,
    pub notice_secs: u64,
    /// How long a requested withdrawal keeps counting toward credit.
    pub credit_grace_secs: u64,
    /// Replaced vaults still held to their requirement and allowed to take,
    /// until `release_vaults` finds them empty or `remove_vault` removes them.
    pub retiring: Vec<Addr>,
    /// A retiring vault curation proposed to remove.
    pub proposed_removal: Option<VaultRemoval>,
}

#[cw_serde]
pub struct VaultRemoval {
    pub vault: Addr,
    /// The service and denom the proposal names as its witness.
    pub service_id: String,
    pub denom: String,
    /// Whether the vault did not answer as a vault must on the witness: then
    /// the delay is one notice and the vault must still not answer so at
    /// removal; otherwise the delay is the registry's migrate delay.
    pub witnessed: bool,
    /// The registry curation that proposed it; it must still be curation at removal.
    pub proposed_by: Addr,
    /// Earliest time `remove_vault` succeeds: one notice after the proposal.
    pub remove_after: u64,
}

#[cw_serde]
pub struct VaultProposal {
    pub vault: Addr,
    /// The registry curation that proposed it; it must still be curation at accept.
    pub proposed_by: Addr,
    /// Earliest time `accept_vault` succeeds.
    pub accept_after: u64,
}

#[cw_serde]
pub struct FreeResponse {
    pub service_id: String,
    pub denom: String,
    pub free: Uint128,
    /// What counts toward credit: `free`, plus the amount pending withdrawal
    /// until `credit_grace_secs` after its request. What tab-book reads.
    pub credit: Uint128,
}

#[cw_serde]
pub struct FreeEntry {
    pub service_id: String,
    pub free: Uint128,
    /// What counts toward credit, as in `FreeResponse`.
    pub credit: Uint128,
}

#[cw_serde]
pub struct FreeSumResponse {
    pub denom: String,
    /// One entry per requested service, in request order.
    pub entries: Vec<FreeEntry>,
    /// The sum of the entries' `free`.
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
    /// When the pending amount stops counting toward credit, before
    /// `notice_ends`; `None` when nothing is pending.
    pub credit_ends: Option<u64>,
    pub free: Uint128,
}

#[cw_serde]
pub struct LedgerResponse {
    pub service_id: String,
    pub positions: Vec<BondPosition>,
}
