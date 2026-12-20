//! `tab-vault` (one instance per denom): lenders fund instant payouts of
//! metered, agent-signed deliveries, and the service's Bond takes the first loss.
//!
//! Money in and out:
//! - Lenders `deposit` the vault's denom and receive shares, a cw20 token on
//!   the vault's own address (transfers and allowances work as in any cw20;
//!   there is no mint, burn or minter message). `request_redeem` moves shares
//!   into the redemption queue, which is filled from idle cash at once and
//!   then, pro rata within each batch, as settlements return cash; `withdraw`
//!   pays out what was filled. Redemptions never read ME ID and need nobody's
//!   cooperation: any cash that reaches the vault fills the queue before it
//!   can be advanced again.
//! - A curated service's owner or operator calls `advance` on a person's tab:
//!   the vault buys the open, undisputed, not prepaid deliveries above the
//!   tab's settled and financed range up to `through_seq` (their face value),
//!   marks them financed on tab-book (`set_financed`) and pays the service at
//!   once `advance_bps` of face minus `discount_bps` of face. The rest of face
//!   is holdback, owed to the service when the person pays.
//! - When the person settles, tab-book sends the financed part to the vault
//!   (`on_settlement`); a financed delivery a dispute releases to the service
//!   arrives through `on_dispute_release`. The vault keeps its cash back plus
//!   the discount (less `treasury_share_bps` of the discount, paid to the
//!   treasury), and the holdback becomes payable to the service (`pay_service`).
//! - A loss (an owner winning a dispute on a financed delivery, recorded by
//!   anyone with `recover_dispute`, or `write_down` by anyone once an unpaid
//!   financed delivery is `write_down_windows` settlement windows old)
//!   is netted first against holdback the vault still owes that service on its
//!   other financed deliveries, then taken from its Bond (tab-bond `take`), and
//!   only the rest lowers the share price. Each such realised loss snapshots
//!   every lender's shares, and money that comes in later for that tab is
//!   claimed by those lenders (`claim_recovery`), not by later ones.
//!
//! Caps checked at `advance`: a service's advanced cash still unpaid plus what
//! it owes the vault stays within `bond_cover_bps` of its free Bond (9500, so
//! strictly below it); one person's advanced cash stays within `did_cap_bps`
//! of the vault's assets (500); cash already promised to the redemption queue
//! is never advanced.
//!
//! Accounting: assets are internal counters (idle cash, advanced cash at cost,
//! and holdback netted against losses), never the bank balance, so coins sent
//! to the vault by a plain bank send change no share price. Income is booked
//! only when a settlement realises it and losses only when they are realised,
//! so the share price rises only by realised income and falls only by
//! realised losses. The first deposit locks `DEAD_SHARES` of its shares on
//! the vault's own address for good, which blocks the first-depositor
//! inflation attack while every share stays fully backed (so the last lender
//! can always be filled). Every rounding
//! goes against the caller: shares and cash out round down, cash paid to a
//! service rounds down, the Bond a service must keep rounds up.
//!
//! Parameters change only through the registry's curation, after the
//! registry's timelock: `propose_params`, then `apply_params` by anyone.
//!
//! Hooks tab-book and tab-bond use (exact shapes, also in [`VaultExecuteMsg`]
//! and [`VaultQueryMsg`]): `on_settlement` and `on_dispute_release` with funds,
//! from tab-book only; `required_bond`, which tab-bond asks before a Bond
//! withdrawal. In the other direction the vault calls tab-book's
//! `set_financed` and tab-bond's `take`, which accept only the vault.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Binary, Decimal, Timestamp, Uint128};

/// Shares of the first deposit locked on the vault's own address for good,
/// so the share price can never be pushed so high that a later deposit
/// rounds to nothing (assets are internal counters, so a bank send cannot
/// move the price either). The first deposit must be above this; its lender
/// gives up these 1000 base units.
pub const DEAD_SHARES: u128 = 1_000;
/// A proposed parameter change applies only within this long after its `eta`
/// (7 days); after that it has expired and curation proposes again.
pub const PARAMS_APPLY_GRACE_SECS: u64 = 7 * 86_400;
/// Most queue batches one cash arrival fills inside a tab-book hook; the rest
/// waits for `process_queue`, which anyone may call.
pub const HOOK_FILL_BATCHES: u32 = 8;
/// Most queue batches one `process_queue`, `deposit` or `request_redeem` fills
/// when no limit is given.
pub const DEFAULT_FILL_BATCHES: u32 = 30;
/// Largest `limit` for `process_queue` and `withdraw`.
pub const MAX_FILL_BATCHES: u32 = 100;
/// Most entries one `withdraw` or `claim_recovery` reads when no limit is given.
pub const DEFAULT_ENTRY_LIMIT: u32 = 30;
/// Largest `bond_cover_bps`: 10000, so a service's Bond always covers every
/// loss on what the vault advanced it and lenders never take a loss a
/// foreseeable write-down could let some of them leave ahead of.
pub const MAX_BOND_COVER_BPS: u16 = 10_000;
/// Longest `min_hold_secs` (30 days).
pub const MAX_MIN_HOLD_SECS: u64 = 30 * 86_400;
/// Largest `write_down_windows`.
pub const MAX_WRITE_DOWN_WINDOWS: u32 = 30;

/// Rates and caps. Production: 8000, 150, 9500, 500, 1000, 3, 21600 (one
/// settlement window); testnet the same with `min_hold_secs` 300.
#[cw_serde]
pub struct VaultParams {
    /// Share of face advanced: 8000 (80%). From 1 to 10000.
    pub advance_bps: u16,
    /// Discount on face, taken out of the advance: 150 (1.5%). At most
    /// `advance_bps - 5000`, since tab-book refuses financing that pays a
    /// service less than half of face (`book::MIN_FINANCE_BPS`).
    pub discount_bps: u16,
    /// Most of a service's free Bond its advanced cash plus what it owes the
    /// vault may reach: 9500 (95%). From 1 to `MAX_BOND_COVER_BPS` (10000).
    pub bond_cover_bps: u16,
    /// Most of the vault's assets one person's advanced cash may reach: 500 (5%). From 1 to 10000.
    pub did_cap_bps: u16,
    /// Share of the realised discount paid to the treasury: 1000 (10%). At most 10000.
    pub treasury_share_bps: u16,
    /// Settlement windows after a financed delivery was recorded before its
    /// tab may be written down: 3. From 1 to `MAX_WRITE_DOWN_WINDOWS`.
    pub write_down_windows: u32,
    /// How long shares must be held after a deposit (or after they are
    /// received) before they can be queued for redemption, so a deposit
    /// cannot ride one advance or one settlement in and out: at least one
    /// settlement window in production. At most `MAX_MIN_HOLD_SECS`.
    pub min_hold_secs: u64,
}

#[cw_serde]
pub struct InstantiateMsg {
    pub registry: String,
    pub book: String,
    pub bond: String,
    /// Receives `treasury_share_bps` of each realised discount.
    pub treasury: String,
    /// The one denom this vault lends: `umec` on testnet; `umec` or `uusdt` on mainnet.
    pub denom: String,
    /// Share token name, 3 to 50 characters, such as `Tab Vault MEC`.
    pub share_name: String,
    /// Share token symbol, 3 to 12 letters or `-`, such as `tvMEC`.
    pub share_symbol: String,
    /// Share token decimals, at most 18; the denom's (8 for `umec`).
    pub share_decimals: u8,
    pub params: VaultParams,
}

/// An expiry for a share allowance, as cw20 writes it.
#[cw_serde]
pub enum ShareExpiry {
    /// Expires at this block height.
    AtHeight(u64),
    /// Expires at this block time.
    AtTime(Timestamp),
    /// Never expires.
    Never {},
}

#[cw_serde]
pub enum ExecuteMsg {
    // ------------------------------------------------------------ lenders
    /// Lends the one attached coin of the vault's denom for shares, at the
    /// realised share price, rounded down. Refused if it would mint no share,
    /// and while the vault's assets are all lost. The first deposit must be
    /// above `DEAD_SHARES`, which it locks for good.
    Deposit {},
    /// Refused for shares still held: shares a deposit minted, and shares
    /// received that were still held by their sender, stay held until
    /// `min_hold_secs` after that deposit; the sender's other shares never are.
    /// Moves `shares` from the sender's balance into the redemption queue
    /// (the open batch). The queue is filled from idle cash at once, and the
    /// sender's filled cash is paid in the same message; the rest is filled
    /// pro rata within the batch as cash returns. Queued shares stay exposed
    /// to the vault's results until they are filled, at the share price of
    /// the moment they are filled.
    RequestRedeem { shares: Uint128 },
    /// Pays the sender the cash filled for their queued shares so far.
    Withdraw { limit: Option<u32> },
    /// Fills the queue from idle cash, oldest batch first. Anyone.
    ProcessQueue { limit: Option<u32> },
    /// Pays the sender's share of what came back for a realised loss to the
    /// lenders of that moment, in proportion to the shares they held then
    /// (queued ones included).
    ClaimRecovery { write_down_id: u64 },

    // ------------------------------------------------------------ services
    /// Finances a person's tab with a curated service through `through_seq`:
    /// the open, undisputed, not prepaid deliveries above the tab's settled and
    /// financed range. Sender: the service's owner or operator. Pays the
    /// service at once; refused for a paused or permissionless service, a
    /// delinquent or frozen person, a tab already written down, and beyond
    /// any cap.
    Advance {
        service_id: String,
        did: String,
        denom: String,
        through_seq: u64,
    },
    /// Pays a service the holdback and late recoveries the vault owes it, to
    /// its collection address for the vault's denom (its owner if that
    /// address cannot be paid). Anyone.
    PayService { service_id: String },

    // ------------------------------------------------------------ losses
    /// Records that the owner won a dispute on financed delivery `seq`: its
    /// cash is netted against the service's holdback, then taken from its
    /// Bond, and only the rest is a realised loss. Anyone, once per delivery.
    RecoverDispute {
        did: String,
        service_id: String,
        seq: u64,
    },
    /// Writes down a person's financed tab with a service once one of its
    /// unpaid financed deliveries, `seq`, is overdue: still owed in cash (open,
    /// not paid entirely from credit), financed by this vault, past its
    /// `settle_by` and `write_down_windows` of its settlement windows old (the
    /// same rule tab-book's `mark_delinquent` reads, on one delivery the caller
    /// names, so a write-down never depends on how many deliveries come
    /// before it). The same waterfall as `recover_dispute`, over all the cash
    /// still out on that tab. Money that comes in for the tab later goes first
    /// to the lenders who bore any realised loss, then to the service. Anyone.
    WriteDown {
        did: String,
        service_id: String,
        seq: u64,
    },

    // ------------------------------------------------------------ tab-book hooks
    /// A person settled deliveries the vault financed, up to `through_seq`.
    /// tab-book only, with the financed amount attached. Never fails for
    /// anything tab-book sends.
    OnSettlement {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// A dispute on financed delivery `seq` ended for the service; its escrow
    /// is attached. tab-book only. Never fails for anything tab-book sends.
    OnDisputeRelease {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// The owner won the dispute on financed delivery `seq`: the vault books
    /// the loss at once, as `recover_dispute` would. tab-book only, no funds;
    /// if it fails, `recover_dispute` still records the loss later.
    OnDisputeRefund {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },

    // ------------------------------------------------------------ parameters
    /// Proposes new parameters. The registry's current curation only; they
    /// apply after the registry's timelock in force now. Replaces an earlier proposal.
    ProposeParams { params: VaultParams },
    /// Applies the proposed parameters. Anyone, from `eta` until `eta` plus
    /// `PARAMS_APPLY_GRACE_SECS`, while the proposing curation is still curation.
    ApplyParams {},
    /// Drops the proposal. The registry's current curation only.
    CancelParams {},

    // ------------------------------------------------------------ shares (cw20)
    /// Moves shares to another address (never the vault itself).
    Transfer { recipient: String, amount: Uint128 },
    /// Moves shares to a contract and calls its cw20 `receive` hook with `msg`.
    Send {
        contract: String,
        amount: Uint128,
        msg: Binary,
    },
    IncreaseAllowance {
        spender: String,
        amount: Uint128,
        expires: Option<ShareExpiry>,
    },
    DecreaseAllowance {
        spender: String,
        amount: Uint128,
        expires: Option<ShareExpiry>,
    },
    /// Moves an owner's shares within the sender's allowance.
    TransferFrom {
        owner: String,
        recipient: String,
        amount: Uint128,
    },
    /// Sends an owner's shares to a contract within the sender's allowance.
    SendFrom {
        owner: String,
        contract: String,
        amount: Uint128,
        msg: Binary,
    },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Pool totals and the realised share price.
    #[returns(PoolResponse)]
    Pool {},
    /// The Bond a service must keep free in `denom`: zero for another denom or
    /// a service the vault has no exposure to, and never more than the
    /// service's Bond (free plus pending, read from tab-bond), so a vault
    /// whose cover was tightened holds the whole Bond, never more. Never fails
    /// (uncapped when tab-bond cannot be read).
    #[returns(RequiredBondResponse)]
    RequiredBond { service_id: String, denom: String },
    /// The vault's exposure to one service (zero for an unknown one).
    #[returns(ServiceExposureResponse)]
    Service { service_id: String },
    /// One person's advanced cash still out.
    #[returns(DidExposureResponse)]
    Did { did: String },
    /// One financed tab; fails if the vault holds none for it.
    #[returns(PositionResponse)]
    Position { did: String, service_id: String },
    /// Financed tabs, ordered by (DID, service).
    #[returns(PositionsResponse)]
    Positions {
        start_after: Option<PositionKey>,
        limit: Option<u32>,
    },
    /// A lender's shares, queued shares and cash ready to withdraw.
    #[returns(LenderResponse)]
    Lender { address: String },
    /// Redemption batches, oldest first.
    #[returns(BatchesResponse)]
    Batches {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    /// Realised losses that lowered the share price, oldest first.
    #[returns(WriteDownsResponse)]
    WriteDowns {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    /// What `address` may still claim from write-down `write_down_id`.
    #[returns(RecoveryResponse)]
    Recovery { write_down_id: u64, address: String },
    /// Realised share price points, oldest first: one per block in which
    /// income or a loss was realised. No projection is ever made.
    #[returns(PriceHistoryResponse)]
    PriceHistory {
        start_after: Option<u64>,
        limit: Option<u32>,
    },

    // ------------------------------------------------------------ shares (cw20)
    #[returns(BalanceResponse)]
    Balance { address: String },
    #[returns(TokenInfoResponse)]
    TokenInfo {},
    #[returns(AllowanceResponse)]
    Allowance { owner: String, spender: String },
    #[returns(AllAllowancesResponse)]
    AllAllowances {
        owner: String,
        start_after: Option<String>,
        limit: Option<u32>,
    },
    #[returns(AllAccountsResponse)]
    AllAccounts {
        start_after: Option<String>,
        limit: Option<u32>,
    },
}

// ----------------------------------------------------------------- responses

/// Parameters proposed by curation and when they can apply.
#[cw_serde]
pub struct PendingParams {
    pub params: VaultParams,
    pub eta: u64,
    /// The curation that proposed them; `apply_params` is refused once the
    /// registry names another curation.
    pub proposed_by: Addr,
}

#[cw_serde]
pub struct ConfigResponse {
    pub registry: Addr,
    pub book: Addr,
    pub bond: Addr,
    pub treasury: Addr,
    pub denom: String,
    pub params: VaultParams,
    pub pending_params: Option<PendingParams>,
}

#[cw_serde]
pub struct PoolResponse {
    pub denom: String,
    /// Cash free to fill redemptions or to advance.
    pub idle: Uint128,
    /// Cash paid to services for financed deliveries not yet paid back, at cost.
    pub advanced: Uint128,
    /// Holdback netted against losses: owed back to the vault out of
    /// services' future holdback.
    pub clawback: Uint128,
    /// `idle + advanced + clawback`: what the shares are worth.
    pub total_assets: Uint128,
    /// Shares in balances plus shares waiting in the queue.
    pub total_shares: Uint128,
    /// Of `total_shares`, those waiting in the queue.
    pub queued_shares: Uint128,
    /// Cash filled for queued shares and not yet withdrawn (not an asset).
    pub queue_cash: Uint128,
    /// Cash recovered for lenders of past losses and not yet claimed (not an asset).
    pub recovery_cash: Uint128,
    /// Holdback and late recoveries owed to services (not an asset).
    pub payable: Uint128,
    /// Discount income kept by lenders so far.
    pub income: Uint128,
    /// Losses that lowered the share price so far.
    pub losses: Uint128,
    /// `total_assets / total_shares` (one before the first deposit): the
    /// realised value of one share in base units.
    pub share_price: Decimal,
}

#[cw_serde]
pub struct RequiredBondResponse {
    pub service_id: String,
    pub denom: String,
    pub required: Uint128,
}

#[cw_serde]
pub struct ServiceExposureResponse {
    pub service_id: String,
    /// Advanced cash still out on the service's financed tabs.
    pub advanced: Uint128,
    /// Holdback owed to the service once its financed tabs are paid.
    pub holdback: Uint128,
    /// Holdback the vault keeps back for losses already covered.
    pub clawback: Uint128,
    /// Owed to the service now; `pay_service` pays it.
    pub payable: Uint128,
    /// What `required_bond` answers in the vault's denom.
    pub required_bond: Uint128,
}

#[cw_serde]
pub struct DidExposureResponse {
    pub did: String,
    pub advanced: Uint128,
}

#[cw_serde]
pub struct PositionKey {
    pub did: String,
    pub service_id: String,
}

/// A tab the vault financed.
#[cw_serde]
pub struct PositionInfo {
    pub did: String,
    pub service_id: String,
    /// Face value still to come in: from settlements, dispute releases, or
    /// lost through disputes the owner won.
    pub face: Uint128,
    /// Cash paid to the service still out, at cost.
    pub principal: Uint128,
    /// Discount still to be realised.
    pub discount: Uint128,
    /// Holdback still owed to the service.
    pub holdback: Uint128,
    /// Highest delivery financed.
    pub through_seq: u64,
    pub first_advanced_at: u64,
    pub last_advanced_at: u64,
    /// Set once the tab was written down; everything that comes in after
    /// goes to its lenders' recovery first and then to the service.
    pub written_down: Option<WrittenDown>,
}

#[cw_serde]
pub struct WrittenDown {
    pub at: u64,
    /// The realised loss record, when the loss went beyond holdback and Bond.
    pub write_down_id: Option<u64>,
    /// Still owed to that loss's lenders out of later money for this tab.
    pub owed_to_lenders: Uint128,
}

#[cw_serde]
pub struct PositionResponse {
    pub position: PositionInfo,
}

#[cw_serde]
pub struct PositionsResponse {
    pub positions: Vec<PositionInfo>,
}

/// A lender's place in one redemption batch.
#[cw_serde]
pub struct QueueEntryInfo {
    pub batch: u64,
    /// Shares the lender put into the batch.
    pub shares: Uint128,
    /// Of those, still waiting to be filled.
    pub queued: Uint128,
    /// Filled cash already withdrawn.
    pub withdrawn: Uint128,
    /// Filled cash ready to withdraw.
    pub claimable: Uint128,
}

#[cw_serde]
pub struct LenderResponse {
    pub address: Addr,
    /// Shares in the lender's balance.
    pub shares: Uint128,
    /// Shares waiting in the queue.
    pub queued: Uint128,
    /// Cash ready for `withdraw`.
    pub claimable: Uint128,
    /// `shares + queued` at the realised share price, rounded down.
    pub value: Uint128,
    /// Batches the lender has not fully withdrawn, oldest first (at most 30).
    pub entries: Vec<QueueEntryInfo>,
}

/// One redemption batch. Requests join the open batch until cash first
/// reaches it; from then its members are fixed and every fill is shared pro
/// rata by the shares each put in.
#[cw_serde]
pub struct BatchInfo {
    pub id: u64,
    pub shares: Uint128,
    pub filled: Uint128,
    pub cash: Uint128,
    pub open: bool,
}

#[cw_serde]
pub struct BatchesResponse {
    /// The oldest batch not fully filled.
    pub head: u64,
    /// The batch new requests join.
    pub open_batch: u64,
    pub batches: Vec<BatchInfo>,
}

/// What a write-down or a lost dispute did.
#[cw_serde]
pub enum LossCause {
    /// The owner won a dispute on a financed delivery.
    Dispute,
    /// The tab stayed unpaid for `write_down_windows` settlement windows.
    WriteDown,
}

/// A realised loss that lowered the share price, with the shares of that moment.
#[cw_serde]
pub struct WriteDownInfo {
    pub id: u64,
    pub did: String,
    pub service_id: String,
    pub cause: LossCause,
    pub at: u64,
    /// The part of the loss neither holdback nor Bond covered.
    pub loss: Uint128,
    /// Every share at that moment, queued ones included.
    pub shares: Uint128,
    /// Money that came in later for the tab and went to these lenders.
    pub recovered: Uint128,
    /// Of `recovered`, claimed so far.
    pub claimed: Uint128,
}

#[cw_serde]
pub struct WriteDownsResponse {
    pub write_downs: Vec<WriteDownInfo>,
}

#[cw_serde]
pub struct RecoveryResponse {
    pub write_down_id: u64,
    pub address: Addr,
    /// The address's shares at the write-down, queued ones included.
    pub shares: Uint128,
    /// Its share of what was recovered so far.
    pub entitled: Uint128,
    pub claimed: Uint128,
}

/// The realised share price at one block.
#[cw_serde]
pub struct PricePoint {
    pub index: u64,
    pub at: u64,
    pub height: u64,
    pub total_assets: Uint128,
    pub total_shares: Uint128,
    pub share_price: Decimal,
}

#[cw_serde]
pub struct PriceHistoryResponse {
    pub points: Vec<PricePoint>,
}

#[cw_serde]
pub struct BalanceResponse {
    pub balance: Uint128,
}

#[cw_serde]
pub struct TokenInfoResponse {
    pub name: String,
    pub symbol: String,
    pub decimals: u8,
    pub total_supply: Uint128,
}

#[cw_serde]
pub struct AllowanceResponse {
    pub allowance: Uint128,
    pub expires: ShareExpiry,
}

#[cw_serde]
pub struct AllowanceInfo {
    pub spender: String,
    pub allowance: Uint128,
    pub expires: ShareExpiry,
}

#[cw_serde]
pub struct AllAllowancesResponse {
    pub allowances: Vec<AllowanceInfo>,
}

#[cw_serde]
pub struct AllAccountsResponse {
    pub accounts: Vec<String>,
}

// ----------------------------------------------------------------- hooks

/// The variants of the vault's [`ExecuteMsg`] that tab-book sends. The JSON
/// of each is identical to the matching [`ExecuteMsg`] variant.
///
/// - tab-book calls `on_settlement` with the financed part of a settlement as
///   funds, in the same message as the settlement, and `on_dispute_release`
///   with the escrow of a financed delivery a dispute released to the service.
/// - In the other direction the vault calls tab-book's `set_financed` and
///   tab-bond's `take`, which accept only the vault's address.
#[cw_serde]
pub enum VaultExecuteMsg {
    /// A person settled deliveries the vault financed, up to `through_seq`
    /// (never beyond the tab's `financed_seq`). Sent by tab-book only, with the
    /// financed amount attached in `denom`.
    OnSettlement {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// A dispute on financed delivery `seq` ended for the service; its escrow,
    /// the cash part of the delivery, is attached in `denom`. Sent by tab-book only.
    OnDisputeRelease {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// The owner won the dispute on financed delivery `seq`; no funds. Sent
    /// by tab-book only.
    OnDisputeRefund {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
}

/// The variant of the vault's [`QueryMsg`] that tab-bond sends; same JSON.
#[cw_serde]
#[derive(QueryResponses)]
pub enum VaultQueryMsg {
    /// The Bond a service must keep free in `denom` while the vault has
    /// exposure to it; zero when none, and never more than the whole Bond.
    #[returns(RequiredBondResponse)]
    RequiredBond { service_id: String, denom: String },
}

// ----------------------------------------------------------------- validation

/// Why parameters are refused, or `None` when they are valid.
pub fn params_problem(p: &VaultParams) -> Option<&'static str> {
    if p.advance_bps == 0 || p.advance_bps > 10_000 {
        return Some("advance_bps must be from 1 to 10000");
    }
    if p.discount_bps >= p.advance_bps {
        return Some("discount_bps must be below advance_bps");
    }
    if p.advance_bps - p.discount_bps < crate::book::MIN_FINANCE_BPS {
        return Some("advance_bps minus discount_bps must be at least 5000: tab-book refuses financing that pays a service less than half of face");
    }
    if p.bond_cover_bps == 0 || p.bond_cover_bps > MAX_BOND_COVER_BPS {
        return Some("bond_cover_bps must be from 1 to 10000");
    }
    if p.min_hold_secs > MAX_MIN_HOLD_SECS {
        return Some("min_hold_secs must be at most 30 days");
    }
    if p.did_cap_bps == 0 || p.did_cap_bps > 10_000 {
        return Some("did_cap_bps must be from 1 to 10000");
    }
    if p.treasury_share_bps > 10_000 {
        return Some("treasury_share_bps must be at most 10000");
    }
    if p.write_down_windows == 0 || p.write_down_windows > MAX_WRITE_DOWN_WINDOWS {
        return Some("write_down_windows must be from 1 to 30");
    }
    None
}

/// The share token's name: 3 to 50 characters.
pub fn is_valid_share_name(name: &str) -> bool {
    (3..=50).contains(&name.len())
}

/// The share token's symbol: 3 to 12 ASCII letters or `-`.
pub fn is_valid_share_symbol(symbol: &str) -> bool {
    (3..=12).contains(&symbol.len()) && symbol.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-')
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::to_json_string;

    use super::*;

    pub fn defaults() -> VaultParams {
        VaultParams {
            advance_bps: 8_000,
            discount_bps: 150,
            bond_cover_bps: 9_500,
            did_cap_bps: 500,
            treasury_share_bps: 1_000,
            write_down_windows: 3,
            min_hold_secs: 300,
        }
    }

    #[test]
    fn hook_json_shapes() {
        let msg = VaultExecuteMsg::OnSettlement {
            did: "2612120000001".into(),
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
            through_seq: 9,
        };
        assert_eq!(
            to_json_string(&msg).unwrap(),
            r#"{"on_settlement":{"did":"2612120000001","service_id":"tab.demo.a","denom":"umec","through_seq":9}}"#
        );
        let release = VaultExecuteMsg::OnDisputeRelease {
            did: "2612120000001".into(),
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
            seq: 4,
        };
        assert_eq!(
            to_json_string(&release).unwrap(),
            r#"{"on_dispute_release":{"did":"2612120000001","service_id":"tab.demo.a","denom":"umec","seq":4}}"#
        );
        let query = VaultQueryMsg::RequiredBond {
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
        };
        assert_eq!(
            to_json_string(&query).unwrap(),
            r#"{"required_bond":{"service_id":"tab.demo.a","denom":"umec"}}"#
        );
    }

    #[test]
    fn the_full_interface_carries_the_hooks_with_the_same_json() {
        let hook = to_json_string(&VaultExecuteMsg::OnSettlement {
            did: "d".into(),
            service_id: "s.s".into(),
            denom: "umec".into(),
            through_seq: 3,
        })
        .unwrap();
        let full = to_json_string(&ExecuteMsg::OnSettlement {
            did: "d".into(),
            service_id: "s.s".into(),
            denom: "umec".into(),
            through_seq: 3,
        })
        .unwrap();
        assert_eq!(hook, full);
        let hook = to_json_string(&VaultExecuteMsg::OnDisputeRelease {
            did: "d".into(),
            service_id: "s.s".into(),
            denom: "umec".into(),
            seq: 3,
        })
        .unwrap();
        let full = to_json_string(&ExecuteMsg::OnDisputeRelease {
            did: "d".into(),
            service_id: "s.s".into(),
            denom: "umec".into(),
            seq: 3,
        })
        .unwrap();
        assert_eq!(hook, full);
        let hook = to_json_string(&VaultQueryMsg::RequiredBond {
            service_id: "s.s".into(),
            denom: "umec".into(),
        })
        .unwrap();
        let full = to_json_string(&QueryMsg::RequiredBond {
            service_id: "s.s".into(),
            denom: "umec".into(),
        })
        .unwrap();
        assert_eq!(hook, full);
    }

    #[test]
    fn share_messages_match_the_cw20_json() {
        assert_eq!(
            to_json_string(&ExecuteMsg::Transfer {
                recipient: "me1x".into(),
                amount: Uint128::new(5)
            })
            .unwrap(),
            r#"{"transfer":{"recipient":"me1x","amount":"5"}}"#
        );
        assert_eq!(
            to_json_string(&ShareExpiry::AtHeight(7)).unwrap(),
            r#"{"at_height":7}"#
        );
        assert_eq!(
            to_json_string(&ShareExpiry::Never {}).unwrap(),
            r#"{"never":{}}"#
        );
        assert_eq!(
            to_json_string(&QueryMsg::Balance {
                address: "me1x".into()
            })
            .unwrap(),
            r#"{"balance":{"address":"me1x"}}"#
        );
        assert_eq!(
            to_json_string(&QueryMsg::TokenInfo {}).unwrap(),
            r#"{"token_info":{}}"#
        );
    }

    #[test]
    fn params_validation() {
        assert_eq!(params_problem(&defaults()), None);
        let bad = [
            VaultParams {
                advance_bps: 0,
                ..defaults()
            },
            VaultParams {
                advance_bps: 10_001,
                ..defaults()
            },
            VaultParams {
                advance_bps: 5_000,
                discount_bps: 1,
                ..defaults()
            },
            VaultParams {
                discount_bps: 8_000,
                ..defaults()
            },
            VaultParams {
                bond_cover_bps: 0,
                ..defaults()
            },
            VaultParams {
                bond_cover_bps: 10_001,
                ..defaults()
            },
            VaultParams {
                min_hold_secs: MAX_MIN_HOLD_SECS + 1,
                ..defaults()
            },
            VaultParams {
                did_cap_bps: 0,
                ..defaults()
            },
            VaultParams {
                did_cap_bps: 10_001,
                ..defaults()
            },
            VaultParams {
                treasury_share_bps: 10_001,
                ..defaults()
            },
            VaultParams {
                write_down_windows: 0,
                ..defaults()
            },
            VaultParams {
                write_down_windows: 31,
                ..defaults()
            },
        ];
        for p in bad {
            assert!(params_problem(&p).is_some(), "{p:?}");
        }
    }

    #[test]
    fn share_token_names() {
        assert!(is_valid_share_name("Tab Vault MEC"));
        assert!(!is_valid_share_name("ab"));
        assert!(is_valid_share_symbol("tvMEC"));
        assert!(is_valid_share_symbol("tv-MEC"));
        assert!(!is_valid_share_symbol("tv1"));
        assert!(!is_valid_share_symbol("ab"));
        assert!(!is_valid_share_symbol("abcdefghijklm"));
    }
}
