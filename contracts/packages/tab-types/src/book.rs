//! `tab-book`: owners, agents, authorisations, metered deliveries, settlement,
//! delinquency, credit limits, prepay and disputes.
//!
//! A person is their DID. They register once from the main address that holds
//! their ME ID; that address (`main`) is how the book recognises them, together
//! with a live `Did` read. The book never identifies an owner by public key
//! and never uses `DidInfo.pubkey`: ME Pass wallets may use key types other
//! than Cosmos secp256k1. Agents are plain secp256k1 keys the owner registers.
//!
//! Where ME ID is read live: `register_owner`, `add_agent`,
//! `update_agent`, `unfreeze`, `authorise`, every item of `record_deliveries`
//! (once per person per execute), `refresh_limit`, and the `credit_limit` and
//! `headroom` queries. It is never read to settle, prepay, revoke, freeze,
//! set a guardian, dispute or release money: paying and getting money back
//! always work.
//!
//! Money moves only as native coins in `info.funds`; the book forwards them in
//! the same message, so its own balance in each denom equals the dispute
//! escrow in that denom plus money held for the vault after one of its hooks
//! failed (`retry_vault_hook` delivers it).

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Binary, HexBinary, Uint128};
use me_id::Tier;
use tab_limit::{CreditTerms, SettlementRecord};

/// Most items in one `record_deliveries`; each may read one ME ID and verify one signature.
pub const MAX_DELIVERIES_PER_BATCH: usize = 50;
/// Most items in one `settle_batch`.
pub const MAX_SETTLE_BATCH: usize = 20;
/// Most caps (denoms) per agent.
pub const MAX_AGENT_CAPS: usize = 8;
/// Most live delegate keys per agent.
pub const MAX_DELEGATES_PER_AGENT: usize = 8;
/// Most unrevoked agents per person; revoking one (expired or not) frees its
/// place. Bounds the agents `remove_counterparty` reads.
pub const MAX_LIVE_AGENTS: usize = 64;
/// Most services one person may have as counterparties in one denom
/// (authorised or settled with); a 33rd is refused at `authorise`.
pub const MAX_COUNTERPARTIES: usize = tab_limit::MAX_COUNTERPARTIES;
/// Settlement records kept per person and denom; the oldest is overwritten.
pub const HISTORY_RING: usize = tab_limit::MAX_HISTORY;
/// The least the vault pays a service in `set_financed`, as a share of the
/// face value it finances: 5000 (half). A vault can never take a settlement
/// for deliveries it paid the service less than this for.
pub const MIN_FINANCE_BPS: u16 = 5_000;
/// The share of each protocol fee that fills the cover pool when `migrate`
/// is not told otherwise: 5000 (half).
pub const DEFAULT_COVER_SHARE_BPS: u16 = 5_000;
/// How long a person who lost a dispute loses the dispute-cap exemption,
/// when `migrate` is not told otherwise: 2,592,000 (30 days), the mainnet
/// value. Testnet passes 600 (10 minutes).
pub const DEFAULT_LOST_DISPUTE_COOLDOWN_SECS: u64 = 2_592_000;
/// Longest `lost_dispute_cooldown_secs`: 365 days.
pub const MAX_LOST_DISPUTE_COOLDOWN_SECS: u64 = 365 * 86_400;

#[cw_serde]
pub struct InstantiateMsg {
    pub registry: String,
    pub bond: String,
    /// The curation multisig. Must equal the registry's curation when the
    /// book is instantiated; the book keeps no copy and reads curation live
    /// from the registry's `config` for every curation-only action (ruling a
    /// dispute, proposing or cancelling the vault).
    pub curation: String,
    /// Receives the protocol fee. Never a blocked module account or a Tab
    /// contract (this book, the registry, the bond or one the registry
    /// lists), refused at instantiation. If it can no longer be paid later
    /// (curation lists its address as a Tab contract, or the blocked list
    /// grows), no fee is taken and the whole share goes to the service:
    /// settling, prepaying and releasing escrow never fail on the treasury.
    pub treasury: String,
    /// Fee on the service's share of settled, released and prepaid volume: 50.
    /// Financed volume pays no fee here: the vault receives its face value.
    /// At most `book_terms::MAX_PROTOCOL_FEE_BPS` (500).
    pub protocol_fee_bps: u16,
    /// Share of each protocol fee that fills the cover pool of its denom
    /// instead of going to the treasury, 0 to 10000: 5000. Taken only in a
    /// denom with credit terms (no cover is ever paid in another one).
    pub cover_share_bps: u16,
    /// Oldest a claim may be when recorded, 1 to
    /// `book_terms::MAX_CLAIM_MAX_AGE_SECS` (3600): 300.
    pub claim_max_age_secs: u64,
    /// How long a service has to accept or contest a dispute: 24 h (120 s on testnet).
    pub response_window_secs: u64,
    /// How long an owner has to escalate a contested dispute: 24 h (120 s on testnet).
    pub escalation_window_secs: u64,
    /// How long curation has to rule on an escalated dispute: 72 h (300 s on testnet).
    pub ruling_window_secs: u64,
    /// Most of a person's unsettled delivery value in a denom (over all their
    /// tabs) that may be in dispute: 2000 (20%). A tab with no open dispute
    /// may always open one, whatever the cap.
    pub dispute_cap_bps: u16,
    /// Most open disputes per tab: 16.
    pub max_open_disputes: u32,
    /// For this long after a person loses a dispute (one upheld for the
    /// service by curation's ruling or by the owner's silence after a
    /// contest), a tab of theirs with no open dispute no longer opens one
    /// past the dispute cap; the cap itself applies as always. 1 to
    /// `MAX_LOST_DISPUTE_COOLDOWN_SECS`: 30 days (600 s on testnet).
    pub lost_dispute_cooldown_secs: u64,
    /// Tier-2 baseline and ceiling per denom. A denom without an entry gives no
    /// credit (prepaid only); tiers 0 and 1 never get credit.
    pub credit: Vec<DenomCredit>,
    /// Share of weighted history that becomes growth: 5000, at most 10000
    /// (checked at instantiation with `tab_limit::validate_params`). The bond cap
    /// (9500) and concentration cap (2500) are fixed in `tab-limit`.
    pub growth_factor_bps: u32,
    /// Age ramp length, a positive multiple of 30: 30 days (30 minutes on testnet).
    pub ramp_secs: u64,
    /// Shortest settlement window a delivery gets, whatever the service set:
    /// 6 h in production, 300 s on testnet. At least `min_dispute_window_secs`.
    pub min_settlement_window_secs: u64,
    /// Shortest dispute window a delivery gets: 6 h in production, 240 s on
    /// testnet. Above zero.
    pub min_dispute_window_secs: u64,
}

/// tab-book's migrate message. Every field is optional, so `{}` migrates
/// with nothing to set.
#[cw_serde]
#[derive(Default)]
pub struct MigrateMsg {
    /// A new treasury, checked as a terms change checks it (a valid address,
    /// not a blocked module account, not a Tab contract). Any migration may
    /// set it; the migration to 0.6.0 makes the curation multisig the
    /// treasury on both networks.
    pub treasury: Option<String>,
    /// Sets `cover_share_bps` (0 to 10000). Left out: `DEFAULT_COVER_SHARE_BPS`
    /// when migrating from before 0.6.0, unchanged otherwise.
    pub cover_share_bps: Option<u16>,
    /// Sets `lost_dispute_cooldown_secs` (1 to
    /// `MAX_LOST_DISPUTE_COOLDOWN_SECS`). Left out:
    /// `DEFAULT_LOST_DISPUTE_COOLDOWN_SECS` (the mainnet value) when
    /// migrating from before 0.6.0, unchanged otherwise; testnet passes 600.
    pub lost_dispute_cooldown_secs: Option<u64>,
}

/// Credit terms for tier 2 in one denom.
#[cw_serde]
pub struct DenomCredit {
    pub denom: String,
    pub tier_two: CreditTerms,
    /// Weighted on-time volume a counterparty needs to count toward the
    /// three-counterparty minimum; `None` means 10% of the tier-2 baseline.
    pub min_counterparty_contribution: Option<Uint128>,
    /// Least free Bond in this denom a service must hold when it is paid for
    /// the settlement to count as bonded (and so toward the limit at all):
    /// a quarter of the tier-2 ceiling in production. Above zero at
    /// instantiation; zero only in a book migrated from before 0.5.0, where
    /// it means one base unit, the earlier rule.
    #[serde(default)]
    pub min_bond: Uint128,
}

/// One per-denom spending cap the owner sets for an agent.
#[cw_serde]
pub struct AgentCap {
    pub denom: String,
    /// Most the agent may ever be charged in this denom, cumulative; a
    /// dispute that refunds one of its deliveries takes the refund off what
    /// it has spent (since tab-book 0.6.0), so it may spend that again.
    pub max_spend: Uint128,
}

/// In an agent's `services`, the one entry that means any service: `["*"]`.
pub const ANY_SERVICE: &str = "*";

/// One metered delivery, as the service's operator submits it.
#[cw_serde]
pub struct DeliveryItem {
    pub agent: String,
    pub service_id: String,
    pub denom: String,
    pub tool: String,
    /// At least 1.
    pub units: u64,
    /// The unit price the agent signed; must equal the registry price now.
    pub expected_unit_price: Uint128,
    /// When the agent signed (seconds).
    pub issued_at: u64,
    /// Strictly above the last nonce of this agent with this service.
    pub nonce: u64,
    /// The delegate key that signed, if not the agent's own key (33 bytes).
    pub delegate_pubkey: Option<Binary>,
    /// 64-byte compact secp256k1 signature over the claim digest (see `claim`).
    pub signature: Binary,
    /// The 32-byte request hash the agent signed (0.6.0; see `claim`): the
    /// signature is then over the v2 claim digest, and the book stores the
    /// hash with the delivery. Leave it out for a claim without one, and
    /// always toward a book before 0.6.0, which refuses the field.
    pub request_hash: Option<HexBinary>,
}

/// What to settle: deliveries `settled_seq + 1 ..= through_seq` of one tab.
#[cw_serde]
pub struct SettleItem {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub through_seq: u64,
}

#[cw_serde]
pub enum ExecuteMsg {
    // ------------------------------------------------------------- owners
    /// Registers the sender as the owner of their DID. Reads ME ID live: the
    /// sender must be an ME ID main address at tier 1 or 2. One owner record
    /// per DID. Takes no funds.
    RegisterOwner { guardian: Option<String> },
    /// Sets or clears the guardian, who may only freeze. Owner; no ME ID read.
    SetGuardian { guardian: Option<String> },
    /// Registers an agent key. Owner; reads ME ID live (tier 1 or 2). The book
    /// derives the address from the 33-byte compressed `pubkey` and refuses a
    /// mismatch with `agent`. An address is an agent of one DID only, ever.
    /// `expiry` must be in the future; up to 8 caps with distinct denoms;
    /// `label` is up to 64 characters of text. At most `MAX_LIVE_AGENTS`
    /// unrevoked agents per person: revoke one (an expired one too) first.
    AddAgent {
        agent: String,
        pubkey: Binary,
        caps: Vec<AgentCap>,
        expiry: u64,
        label: String,
        /// The agent key's 64-byte compact signature over
        /// `claim::add_agent_digest(chain id, book address, owner DID)`, so a
        /// key is added only with its holder's consent.
        signature: Binary,
        /// The services the agent may authorise (0.6.0): 1 to 32 distinct
        /// service ids, or `["*"]` (`ANY_SERVICE`) for any; left out, any.
        /// An empty list is refused, so it never widens an agent by mistake.
        /// `authorise` for a service outside the list is refused
        /// (`service_not_allowed`), and the book records nothing for one
        /// (`authorisation_missing`), so a stolen key bills only the listed
        /// services. Leave the field out when talking to a book before 0.6.0.
        services: Option<Vec<String>>,
    },
    /// Changes an unrevoked agent's caps, expiry, label or allowed services;
    /// `None` keeps a field (`services: ["*"]` clears the list). Owner; reads
    /// ME ID live. A cap below what was already spent just stops spending. A
    /// narrower list applies at once: a listed authorisation it leaves out
    /// records nothing more.
    UpdateAgent {
        agent: String,
        caps: Option<Vec<AgentCap>>,
        expiry: Option<u64>,
        label: Option<String>,
        services: Option<Vec<String>>,
    },
    /// Revokes an agent at once and for good; a new key is a new agent. Owner;
    /// no ME ID read. The book stores when (`revoked_at`): a call the agent's
    /// claim was issued for before that moment is still recorded while the
    /// claim is fresh (`claim_max_age_secs`), so a service never loses work it
    /// delivered; a later claim is refused (`agent_revoked`). So a revoked key
    /// can only add claims dated before its revocation, for up to the claim
    /// age after it.
    RevokeAgent { agent: String },
    /// Stops every agent of a person. `did: None` freezes the sender's own DID
    /// (owner); `Some(did)` lets that DID's guardian freeze it. No ME ID read.
    /// As with `revoke_agent`, claims issued before the freeze (`frozen_at`)
    /// are still recorded while fresh; later ones are refused (`owner_frozen`).
    Freeze { did: Option<String> },
    /// Lifts a freeze. Owner only (never the guardian); reads ME ID live.
    Unfreeze {},
    /// Removes a service from the owner's counterparties in `denom`, freeing a
    /// slot of the 32. Owner; no ME ID read. Refused while the person has an
    /// unsettled delivery or an open dispute with that service in `denom`,
    /// while a live (unrevoked, unexpired) agent of theirs holds an unexpired
    /// authorisation for it, within the claim age after any of their agents
    /// was revoked (its last claims may still be recorded), or while the
    /// history ring holds a settlement with
    /// it that can count toward the limit (curated, bonded, on time, after a
    /// delivery). An agent that authorises the service again adds it back; a
    /// service not in the list bills nothing (`authorisation_missing`).
    RemoveCounterparty { denom: String, service_id: String },

    // ------------------------------------------------------------- agents
    /// Lets `service_id` bill the sender (an agent) up to `max` in `denom`,
    /// cumulative, until `expiry`. Re-authorising replaces `max` and `expiry`
    /// and keeps what was spent. Reads the owner's ME ID live. Adds the service
    /// to the person's counterparties in `denom` (at most 32). Refused for a
    /// service the registry marks paused.
    Authorise {
        service_id: String,
        denom: String,
        max: Uint128,
        expiry: u64,
    },
    /// Ends the sender's authorisation for a service and denom. Agent; no ME ID read.
    RevokeAuthorisation { service_id: String, denom: String },
    /// Lets another key sign metering claims for the sender (an agent) until
    /// `expiry`. 33-byte compressed key; at most 8 live per agent.
    SetDelegate { pubkey: Binary, expiry: u64 },
    /// Ends a delegate. Agent; no ME ID read.
    RevokeDelegate { pubkey: Binary },

    // ------------------------------------------------------------- services
    /// Records up to 50 deliveries. The sender must be the operator of every
    /// item's service that exists, or the whole message fails; an item naming
    /// an unknown service is rejected with `service_unknown` instead. Each item
    /// is checked in `RejectCode` order; a failing item is skipped with a
    /// `tab_delivery_rejected` event and the rest still apply. Reads each
    /// person's ME ID live, once per execute. A read the chain answers with
    /// an error other than "not found", or with a record that cannot be read
    /// exactly, refuses that person's items (`owner_me_id_unreadable`, 24)
    /// and the rest still apply (0.6.0; before, it failed the whole message):
    /// nothing is charged and the nonces stay unused, so the gateway sends
    /// them again while their claims are fresh. A read that cannot run at all
    /// (a system error) still fails the whole message, so an outage never
    /// charges anyone and the gateway retries the batch. Takes no funds. Sets
    /// the response data to a `RecordDeliveriesResult`.
    RecordDeliveries { items: Vec<DeliveryItem> },

    // ------------------------------------------------------------- anyone
    /// Pays deliveries `settled_seq + 1 ..= through_seq` of one tab. Anyone may
    /// pay; no ME ID read. Takes exactly the `due` for that range in `denom`
    /// (no coin when nothing is due); any other amount is refused with
    /// `funds_mismatch` naming the due, so a payment raced by another settle
    /// fails instead of overpaying. Nothing becomes prepaid credit (the
    /// `to_prepaid` of the result and event is always 0). In one message: the
    /// financed part goes to the vault (`on_settlement`); of the rest, what
    /// the cover pool paid the service on this tab goes back to the pool
    /// first (no fee on it), then the protocol fee (the pool keeps
    /// `cover_share_bps` of it, the treasury the rest), and the remainder to
    /// the service's collection address. Sets the response data to a
    /// `SettleResult`.
    /// Refreshing the limit cache never makes a settlement fail: if
    /// `tab_limit::credit_limit` refuses its input, the old cache value is kept.
    Settle {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// Settles up to 20 tabs. Takes one coin per denom used, each exactly the
    /// sum of that denom's dues (no surplus in a batch). Otherwise as `settle`.
    /// The limit cache is refreshed once per person and denom in the batch, not
    /// once per item: a refresh reads up to 512 history records (about 364,000
    /// gas measured on testnet at 512).
    SettleBatch { items: Vec<SettleItem> },
    /// `settle`, for the sender's own tabs only: refused with `not_own_tab`
    /// unless `did` is the ME ID the sender registered as its owner (its main
    /// address). The message a settlement grant (authz) should allow, so a
    /// delegate spends the granter's budget on the granter's tabs and no one
    /// else's. Otherwise exactly as `settle`.
    SettleOwn {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// `settle_batch`, for the sender's own tabs only: refused with
    /// `not_own_tab` if any item's `did` is not the sender's own registered ME
    /// ID. Otherwise exactly as `settle_batch`.
    SettleBatchOwn { items: Vec<SettleItem> },
    /// Pays a service for a call outside credit (the 402 flow). Takes exactly
    /// one coin in a denom the service accepts, for a service that is not
    /// paused; forwards it minus the protocol
    /// fee to the collection address and emits `tab_prepaid` with `ref`, which
    /// the gateway checks for single use. Stays outside credit history. No ME
    /// ID read; nothing is stored.
    Prepay {
        service_id: String,
        #[serde(rename = "ref")]
        reference: String,
    },
    /// Marks a person delinquent because delivery `seq` is unsettled, `Open`
    /// and past its `settle_by`. Anyone. Zeroes the person's credit in every
    /// denom for every agent until that delivery is settled.
    MarkDelinquent {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// Recomputes the cached limit with a live ME ID read. Anyone.
    RefreshLimit { did: String, denom: String },

    // ------------------------------------------------------------- disputes
    /// Flags one delivery. The owner's main address only, with funds equal to
    /// the delivery's amount, held in escrow. A refund returns the escrow to
    /// the owner; a release pays it to the service. Allowed while the
    /// delivery is `Open`, unsettled and within its `dispute_by`; at most
    /// `max_open_disputes` may be open per tab, and the person's disputed
    /// value in the denom, this one included, may not exceed `dispute_cap_bps`
    /// of their unsettled charges in it over all their tabs. A tab with no
    /// open dispute may always open one, unless the person lost a dispute
    /// within the last `lost_dispute_cooldown_secs` (the owner's
    /// `lost_dispute_at`). No ME ID read.
    OpenDispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
        reason_hash: HexBinary,
    },
    /// The service (operator or owner) accepts: the escrow is refunded to the
    /// owner, the delivery becomes `Refunded`, and the service's lost-dispute
    /// count rises. Within the response window. Every refund (this, a ruling
    /// for the owner, a silent service) also lowers the spending of the agent
    /// that made the delivery by the refunded amount, never below zero.
    AcceptDispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// The service (operator or owner) contests, within the response window.
    ContestDispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
        reason_hash: HexBinary,
    },
    /// The owner escalates a contested dispute to curation, within the escalation window.
    EscalateDispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// Curation rules on an escalated dispute, within the ruling window:
    /// `for_owner` refunds the escrow, otherwise it is released to the service.
    RuleDispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
        for_owner: bool,
    },
    /// Applies a passed deadline. Anyone. A silent service means a refund; a
    /// silent owner after a contest means release to the service; a silent
    /// curation splits the escrow in half, an odd base unit to the payer and
    /// the other half released to the service as a normal release (the
    /// protocol fee on that half only). An escalated dispute on a financed
    /// delivery is refunded instead, as before 0.6.0: the vault books a
    /// refunded delivery as its loss and has no way to book half of one.
    ResolveExpired {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },

    // ------------------------------------------------------------- vault and admin
    /// Marks a tab's open, undisputed deliveries up to `through_seq` as
    /// financed, so their settlement pays the vault. The vault only, with
    /// exactly one coin in `denom` attached: what it pays the service for
    /// them, at least `MIN_FINANCE_BPS` of their face value (the open,
    /// undisputed, not prepaid value above the tab's settled and financed
    /// range). The book pays it to the service's collection address (its
    /// owner if that address cannot be paid) in the same message, so a
    /// delivery is never financed without the service being paid.
    SetFinanced {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// Proposes the vault address, or a new one in place of the vault.
    /// Curation only (read live from the registry); the vault must be a
    /// contract other than the current vault, and neither this book, the
    /// registry, the bond, a blocked module account nor a contract whose cw2
    /// name is another Tab contract's (tab-book, tab-registry, tab-bond,
    /// tab-rounds). It may already be in the registry's `tab_contracts`,
    /// where a vault belongs. A new proposal replaces a pending one. It takes
    /// effect only through `accept_vault`, after the longest of the registry's
    /// timelock, the registry's migrate delay and twice the bond's withdrawal
    /// notice plus one second, all read when proposed (the bond's own wait, or
    /// the timelock if longer).
    SetVault { vault: String },
    /// Makes the proposed vault the vault, in place of any earlier one.
    /// Anyone, once its `eta` has passed, and only while the registry still
    /// names the curation that proposed it. Money for deliveries an earlier
    /// vault financed goes to the new vault from then on.
    AcceptVault {},
    /// Withdraws a proposed vault before it is accepted. Curation only.
    CancelVault {},

    // ------------------------------------------------------------- cover pool
    /// Adds the attached coin to the cover pool of its denom, so the team (or
    /// anyone) can top it up. Exactly one coin, in a denom with credit terms.
    /// No ME ID read; nothing comes back out except through `claim_cover`.
    FundCover {},
    /// Pays a service from the cover pool for a tab its person has not paid.
    /// The service's operator or owner only, for a tab marked delinquent
    /// (`mark_delinquent`). It covers the tab's open deliveries the vault did
    /// not finance that are past their `settle_by` (and so past their
    /// `dispute_by`: none can still be disputed); a later claim covers more
    /// as more fall due. It pays the service's collection address (its owner
    /// if that cannot be paid) `min(that amount, the denom's tier-two
    /// baseline) - covered`, at most the pool, where `covered` is what the
    /// pool already paid on the tab and has not had back. Nothing changes for the person: they still owe the
    /// whole due and stay delinquent until they settle past the mark. When
    /// they settle, the covered part goes back to the pool first and only the
    /// rest to the service (no protocol fee on the covered part). A covered
    /// tab cannot be financed until the pool has it all back. No ME ID read.
    ClaimCover {
        did: String,
        service_id: String,
        denom: String,
    },
    /// Delivers money the book holds for the vault because a vault hook
    /// failed: sends the same hook again, with the money, to the vault in
    /// force now. Anyone. If the vault refuses again, nothing changes.
    RetryVaultHook { id: u64 },
    /// Sets every term at once, in the shape of the instantiate message: the
    /// registry only, which sends it when curation's `set_book_terms` change
    /// applies after the registry's timelock, with the book's current terms
    /// and the change's terms in their place. `registry`, `bond` and
    /// `curation` must be the book's own (curation read live). The terms are
    /// checked exactly as at instantiation, except that a denom the book
    /// stores with a `min_bond` of zero (a book migrated from before 0.5.0)
    /// may keep it; and together with the terms they replace: the response,
    /// escalation and ruling windows, each the longer of its old and new
    /// value, must add up to less than the registry's migrate delay, so a
    /// dispute open across the change is still out before a migration
    /// queued when it opened can land, and a second change of those windows
    /// waits until every dispute opened before the first may have run out;
    /// the treasury must not be a Tab contract. Otherwise the whole message fails and the change stays
    /// queued. Takes no funds, reads no ME ID. Emits `tab_book_terms_set`.
    SetTerms { terms: InstantiateMsg },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Fails if the DID has no owner record.
    #[returns(OwnerResponse)]
    Owner { did: String },
    /// Fails if the address is not a registered owner's main address.
    #[returns(OwnerResponse)]
    OwnerByAddress { address: String },
    /// Ordered by agent address.
    #[returns(AgentsResponse)]
    Agents {
        did: String,
        start_after: Option<String>,
        limit: Option<u32>,
    },
    /// Fails if the address is not an agent.
    #[returns(AgentResponse)]
    Agent { agent: String },
    /// Ordered by (service id, denom).
    #[returns(AuthorisationsResponse)]
    Authorisations {
        agent: String,
        start_after: Option<TabKey>,
        limit: Option<u32>,
    },
    #[returns(DelegatesResponse)]
    Delegates { agent: String },
    /// The last nonce used by `agent` with `service_id` (0 if none); the next must be higher.
    #[returns(NonceResponse)]
    Nonce { agent: String, service_id: String },
    /// Fails if the tab does not exist.
    #[returns(TabResponse)]
    Tab {
        did: String,
        service_id: String,
        denom: String,
    },
    /// Ordered by (service id, denom).
    #[returns(TabsResponse)]
    Tabs {
        did: String,
        start_after: Option<TabKey>,
        limit: Option<u32>,
    },
    /// Ordered by sequence number.
    #[returns(DeliveriesResponse)]
    Deliveries {
        did: String,
        service_id: String,
        denom: String,
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    /// What `settle` would charge for `through_seq` now.
    #[returns(DueResponse)]
    Due {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// A full recomputation with a live ME ID read; also shows the cache.
    #[returns(CreditLimitResponse)]
    CreditLimit { did: String, denom: String },
    /// Limit minus the person's open total in `denom`, as `record_deliveries` sees it.
    #[returns(HeadroomResponse)]
    Headroom { did: String, denom: String },
    /// Settlement records, oldest first, ordered by ring index.
    #[returns(HistoryResponse)]
    History {
        did: String,
        denom: String,
        start_after: Option<u32>,
        limit: Option<u32>,
    },
    /// Every dispute of a person, open or resolved, ordered by key.
    #[returns(DisputesResponse)]
    Disputes {
        did: String,
        start_after: Option<DisputeKey>,
        limit: Option<u32>,
    },
    /// Fails if there is no dispute on that delivery.
    #[returns(DisputeResponse)]
    Dispute {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// Dispute outcomes for one service (zero for a service never disputed).
    #[returns(ServiceStatsResponse)]
    ServiceStats { service_id: String },
    /// Money held for the vault after a vault hook failed, oldest first.
    #[returns(VaultHooksResponse)]
    VaultHooks {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    /// The cover pool in one denom (zero when it holds nothing).
    #[returns(CoverPoolResponse)]
    CoverPool { denom: String },
}

#[cw_serde]
pub struct CoverPoolResponse {
    pub denom: String,
    /// What the pool holds: fee shares, `fund_cover` and covered parts paid
    /// back, minus what `claim_cover` paid out.
    pub amount: Uint128,
}

/// Which vault hook a held payment belongs to.
#[cw_serde]
pub enum VaultHookSource {
    /// `on_settlement`; `seq` is the settlement's `through_seq`.
    Settlement,
    /// `on_dispute_release`; `seq` is the released delivery.
    DisputeRelease,
}

/// Money held for the vault: the hook it belongs to failed.
#[cw_serde]
pub struct VaultHookInfo {
    pub id: u64,
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub source: VaultHookSource,
    pub seq: u64,
    pub amount: Uint128,
    /// The vault it belongs to: the one that financed the deliveries.
    pub vault: Addr,
}

#[cw_serde]
pub struct VaultHooksResponse {
    pub hooks: Vec<VaultHookInfo>,
}

// ----------------------------------------------------------------- responses

#[cw_serde]
pub struct ConfigResponse {
    pub registry: Addr,
    pub bond: Addr,
    /// The registry's curation, read live.
    pub curation: Addr,
    pub treasury: Addr,
    pub vault: Option<Addr>,
    /// A proposed vault waiting for `accept_vault`.
    pub pending_vault: Option<PendingVault>,
    pub protocol_fee_bps: u16,
    pub cover_share_bps: u16,
    pub claim_max_age_secs: u64,
    pub response_window_secs: u64,
    pub escalation_window_secs: u64,
    pub ruling_window_secs: u64,
    pub dispute_cap_bps: u16,
    pub max_open_disputes: u32,
    pub lost_dispute_cooldown_secs: u64,
    pub credit: Vec<DenomCredit>,
    pub growth_factor_bps: u32,
    pub ramp_secs: u64,
    pub min_settlement_window_secs: u64,
    pub min_dispute_window_secs: u64,
}

/// A vault address curation proposed, and when it can be accepted.
#[cw_serde]
pub struct PendingVault {
    pub vault: Addr,
    pub eta: u64,
    /// The curation that proposed it; `accept_vault` is refused once the
    /// registry names another curation.
    pub proposed_by: Addr,
}

/// A person's owner record.
///
/// `main` is fixed at registration. If the person's ME ID later answers from
/// another main address (the ME ID was moved), that address cannot act as
/// owner and the old one no longer reads as this DID, so owner actions that
/// read ME ID are refused; agents keep working within their caps until they
/// expire, the guardian can still freeze, and anyone can still settle.
/// Moving an owner record needs a migration; there is no rebind message.
#[cw_serde]
pub struct Owner {
    pub did: String,
    /// The ME ID main address that registered; the only address that acts as owner.
    pub main: Addr,
    pub guardian: Option<Addr>,
    pub frozen: bool,
    pub registered_at: u64,
    /// Tabs currently marked delinquent; any above zero blocks every agent.
    pub delinquent_tabs: u32,
    /// When the person last lost a dispute (since tab-book 0.6.0): until
    /// `lost_dispute_cooldown_secs` after it, a tab of theirs with no open
    /// dispute no longer opens one past the dispute cap.
    pub lost_dispute_at: Option<u64>,
    /// When the owner was frozen (0.6.0); `None` while not frozen, or for a
    /// freeze from before 0.6.0. Claims issued before it are still recorded
    /// while fresh.
    pub frozen_at: Option<u64>,
}

#[cw_serde]
pub struct OwnerResponse {
    pub owner: Owner,
}

/// A cap with what has been charged against it.
#[cw_serde]
pub struct AgentCapInfo {
    pub denom: String,
    pub max_spend: Uint128,
    pub spent: Uint128,
}

#[cw_serde]
pub struct AgentInfo {
    pub address: Addr,
    pub did: String,
    /// 33-byte compressed secp256k1 key.
    pub pubkey: Binary,
    pub label: String,
    pub caps: Vec<AgentCapInfo>,
    pub expiry: u64,
    pub revoked: bool,
    pub added_at: u64,
    /// When it was revoked (0.6.0); `None` while live, or for an agent revoked
    /// before 0.6.0. Claims issued before it are still recorded while fresh.
    pub revoked_at: Option<u64>,
    /// The services it may authorise (0.6.0); `None` means any.
    pub services: Option<Vec<String>>,
}

#[cw_serde]
pub struct AgentsResponse {
    pub agents: Vec<AgentInfo>,
}

#[cw_serde]
pub struct AgentResponse {
    pub agent: AgentInfo,
}

/// A (service, denom) pair, used to page through tabs and authorisations.
#[cw_serde]
pub struct TabKey {
    pub service_id: String,
    pub denom: String,
}

#[cw_serde]
pub struct AuthorisationInfo {
    pub agent: Addr,
    pub service_id: String,
    pub denom: String,
    pub max: Uint128,
    pub spent: Uint128,
    pub expiry: u64,
}

#[cw_serde]
pub struct AuthorisationsResponse {
    pub authorisations: Vec<AuthorisationInfo>,
}

#[cw_serde]
pub struct DelegateInfo {
    pub pubkey: Binary,
    pub expiry: u64,
}

#[cw_serde]
pub struct DelegatesResponse {
    pub agent: Addr,
    pub delegates: Vec<DelegateInfo>,
}

#[cw_serde]
pub struct NonceResponse {
    pub agent: Addr,
    pub service_id: String,
    pub nonce: u64,
}

/// One tab: one person, one service, one denom.
#[cw_serde]
pub struct TabInfo {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    /// Highest delivery sequence number recorded (0 before the first).
    pub last_seq: u64,
    /// Every delivery up to here is settled.
    pub settled_seq: u64,
    /// Sum of unsettled `Open` deliveries.
    pub open: Uint128,
    /// Always 0 since tab-book 0.6.0, which keeps no prepaid credit (before,
    /// credit a settle surplus left on the tab).
    pub prepaid: Uint128,
    pub first_delivery_at: Option<u64>,
    /// The delivery a delinquency mark was set on; cleared by settling past it.
    pub delinquent_seq: Option<u64>,
    /// Deliveries up to here were financed by the vault (0 if none).
    pub financed_seq: u64,
    /// The vault that financed up to `financed_seq`; `None` for a tab never
    /// financed, or financed before tab-book 0.5.0 (by the vault in force).
    pub financed_by: Option<Addr>,
    /// What the cover pool paid the service on this tab (`claim_cover`) and
    /// has not had back yet; the next settlements repay it first.
    pub covered: Uint128,
}

#[cw_serde]
pub struct TabResponse {
    pub tab: TabInfo,
}

#[cw_serde]
pub struct TabsResponse {
    pub tabs: Vec<TabInfo>,
}

#[cw_serde]
pub enum DeliveryState {
    /// Normal; payable by `settle`.
    Open,
    /// Flagged by the owner; out of `due` and of the delinquency clock.
    Disputed,
    /// The service contested the dispute.
    Contested,
    /// The owner escalated to curation.
    Escalated,
    /// Resolved for the owner; the escrow went back to them.
    Refunded,
    /// Resolved for the service; the escrow went to the service (or the vault).
    Upheld,
    /// Escalated and never ruled on: half the escrow went back to the owner
    /// (with any odd base unit) and half to the service (since tab-book 0.6.0).
    Split,
}

#[cw_serde]
pub struct Delivery {
    pub seq: u64,
    pub agent: Addr,
    pub tool: String,
    pub units: u64,
    pub unit_price: Uint128,
    /// `units * unit_price`.
    pub amount: Uint128,
    /// Block time when recorded.
    pub at: u64,
    /// `at` plus the service's settlement window when recorded; after it the
    /// delivery may be marked delinquent.
    pub settle_by: u64,
    /// `at` plus the service's dispute window when recorded.
    pub dispute_by: u64,
    /// SHA-256 of the claim bytes the agent signed.
    pub claim_hash: HexBinary,
    /// The part of `amount` paid from prepaid credit at once: 0 for every
    /// delivery recorded since tab-book 0.6.0, which keeps no prepaid credit.
    pub from_prepaid: Uint128,
    /// Running total of `amount` over the tab, this delivery included.
    pub cum_total: Uint128,
    /// Running total of `from_prepaid` over the tab, this delivery included
    /// (unchanged since tab-book 0.6.0).
    pub cum_prepaid: Uint128,
    pub state: DeliveryState,
    /// Derived: `seq <= settled_seq`.
    pub settled: bool,
    /// The request hash the claim was bound to (0.6.0), if any.
    pub request_hash: Option<HexBinary>,
}

#[cw_serde]
pub struct DeliveriesResponse {
    pub deliveries: Vec<Delivery>,
}

#[cw_serde]
pub struct DueResponse {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    /// `settled_seq + 1`.
    pub from_seq: u64,
    pub through_seq: u64,
    /// Delivery value in the range.
    pub total: Uint128,
    /// Always 0 since tab-book 0.6.0 (before, the part paid from prepaid credit).
    pub prepaid: Uint128,
    /// Of which in dispute (escrowed separately).
    pub disputed: Uint128,
    /// `total - disputed`: what `settle` charges.
    pub due: Uint128,
    /// Of `due`, the part owed to the vault (financed deliveries).
    pub financed: Uint128,
}

/// The cached limit for a person and denom.
#[cw_serde]
pub struct LimitCache {
    pub tier: Tier,
    pub value: Uint128,
    pub computed_at: u64,
    /// Each counterparty whose growth the value counts, with the free Bond
    /// that growth relies on (`tab_limit::LimitDetail::bonds_used`).
    /// `record_deliveries` uses the cache only while each keeps at least that
    /// much free Bond, and recomputes otherwise. `None` in a cache written
    /// before 0.5.0, which is always recomputed.
    #[serde(default)]
    pub bonds_used: Option<Vec<(String, Uint128)>>,
    /// Computed counting service owners (0.6.0 on). `false` in a cache
    /// written before, which counted services and is always recomputed.
    #[serde(default)]
    pub by_owner: bool,
}

#[cw_serde]
pub struct CreditLimitResponse {
    pub did: String,
    pub denom: String,
    /// From the live ME ID read.
    pub tier: Tier,
    /// The full recomputation now, before the live bond cap and delinquency.
    pub computed: Uint128,
    /// `min(computed, tier ceiling, 95% of the counterparties' free Bond now)`,
    /// or zero while delinquent: what `record_deliveries` would use.
    pub effective: Uint128,
    pub delinquent: bool,
    pub cached: Option<LimitCache>,
}

#[cw_serde]
pub struct HeadroomResponse {
    pub did: String,
    pub denom: String,
    pub limit: Uint128,
    /// Open total over every service in this denom.
    pub open: Uint128,
    /// `limit - open`, never below zero.
    pub headroom: Uint128,
    pub delinquent: bool,
}

#[cw_serde]
pub struct HistoryEntry {
    /// Position in the 512-record ring.
    pub index: u32,
    pub record: SettlementRecord,
}

#[cw_serde]
pub struct HistoryResponse {
    pub records: Vec<HistoryEntry>,
}

/// A delivery within one person's disputes.
#[cw_serde]
pub struct DisputeKey {
    pub service_id: String,
    pub denom: String,
    pub seq: u64,
}

#[cw_serde]
pub enum DisputeStatus {
    /// Waiting for the service (response window).
    Open,
    /// Waiting for the owner to escalate (escalation window).
    Contested,
    /// Waiting for curation (ruling window).
    Escalated,
    /// Escrow returned to the owner.
    Refunded,
    /// Escrow released to the service (or the vault).
    Upheld,
    /// Escalated, and curation never ruled: half the escrow back to the
    /// owner (with any odd base unit), half released to the service (since
    /// tab-book 0.6.0).
    Split,
}

/// Who or what ended a dispute.
#[cw_serde]
pub enum DisputeResolver {
    /// The service accepted.
    Service,
    /// Curation ruled.
    Curation,
    /// A deadline passed (`resolve_expired`).
    Deadline,
}

#[cw_serde]
pub struct DisputeInfo {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub seq: u64,
    /// The escrowed amount: the delivery's amount (from tab-book 0.4.0 to
    /// 0.5.0, the part not paid from prepaid credit).
    pub amount: Uint128,
    /// The part of the delivery paid from prepaid credit: 0 for every dispute
    /// on chain, and for every dispute opened since tab-book 0.6.0.
    pub credit: Uint128,
    pub opened_at: u64,
    pub reason_hash: HexBinary,
    pub contest_hash: Option<HexBinary>,
    pub status: DisputeStatus,
    /// End of the current stage's window; meaningless once resolved.
    pub deadline: u64,
    pub resolved_by: Option<DisputeResolver>,
    pub resolved_at: Option<u64>,
    /// The delivery was financed, so a release pays the vault.
    pub financed: bool,
    /// The vault that financed it, which a release pays; `None` when not
    /// financed (or financed before 0.5.0, by the vault then in force).
    pub vault: Option<Addr>,
}

#[cw_serde]
pub struct DisputesResponse {
    pub disputes: Vec<DisputeInfo>,
}

#[cw_serde]
pub struct DisputeResponse {
    pub dispute: DisputeInfo,
}

#[cw_serde]
pub struct ServiceStatsResponse {
    pub service_id: String,
    /// Disputes refunded to owners (accepted, ruled for the owner, or expired in their favour).
    pub lost_disputes: u32,
    /// Disputes released to the service.
    pub upheld_disputes: u32,
    /// Disputes still open, contested or escalated.
    pub open_disputes: u32,
    /// Escalated disputes curation never ruled on, split in half (since tab-book 0.6.0).
    pub split_disputes: u32,
}

// ----------------------------------------------------------------- response data

/// Set as the response data of `record_deliveries`.
#[cw_serde]
pub struct RecordDeliveriesResult {
    pub recorded: Vec<RecordedDelivery>,
    pub rejected: Vec<RejectedDelivery>,
}

#[cw_serde]
pub struct RecordedDelivery {
    /// Position of the item in the message.
    pub index: u32,
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub seq: u64,
    pub amount: Uint128,
    /// Always 0 since tab-book 0.6.0, which keeps no prepaid credit.
    pub from_prepaid: Uint128,
}

#[cw_serde]
pub struct RejectedDelivery {
    pub index: u32,
    /// A `RejectCode` number.
    pub code: u16,
}

/// Set as the response data of `settle` and `settle_batch`.
#[cw_serde]
pub struct SettleResult {
    pub settlements: Vec<Settlement>,
}

/// Where one tab's payment went.
#[cw_serde]
pub struct Settlement {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub from_seq: u64,
    pub through_seq: u64,
    pub due: Uint128,
    /// To the service's collection address.
    pub to_service: Uint128,
    /// The protocol fee: to the treasury, less the cover pool's share of it.
    pub fee: Uint128,
    /// To the vault, for financed deliveries.
    pub to_vault: Uint128,
    /// Back to the cover pool: the part of the due it had paid the service
    /// (`claim_cover`). `due = to_service + fee + to_vault + to_cover`.
    pub to_cover: Uint128,
    /// Always 0 since tab-book 0.4.0 (settle takes exactly the due); before,
    /// a surplus kept as prepaid credit on the tab.
    pub to_prepaid: Uint128,
    /// Whether the oldest delivery paid was still inside its settlement window.
    pub on_time: bool,
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::{from_json, to_json_string};

    use super::*;

    #[test]
    fn prepay_uses_the_ref_field_name() {
        let msg = ExecuteMsg::Prepay {
            service_id: "tab.demo.a".into(),
            reference: "x402:abc".into(),
        };
        let text = to_json_string(&msg).unwrap();
        assert_eq!(
            text,
            r#"{"prepay":{"service_id":"tab.demo.a","ref":"x402:abc"}}"#
        );
        assert_eq!(from_json::<ExecuteMsg>(&text).unwrap(), msg);
    }

    #[test]
    fn freeze_variants() {
        assert_eq!(
            to_json_string(&ExecuteMsg::Freeze { did: None }).unwrap(),
            r#"{"freeze":{"did":null}}"#
        );
        let parsed: ExecuteMsg = from_json(r#"{"freeze":{}}"#).unwrap();
        assert_eq!(parsed, ExecuteMsg::Freeze { did: None });
    }

    #[test]
    fn delivery_item_round_trips() {
        let item = DeliveryItem {
            agent: "me1agent".into(),
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
            tool: "verify".into(),
            units: 3,
            expected_unit_price: Uint128::new(100_000),
            issued_at: 1_797_120_000,
            nonce: 7,
            delegate_pubkey: None,
            signature: Binary::from(vec![1u8; 64]),
            request_hash: None,
        };
        let msg = ExecuteMsg::RecordDeliveries { items: vec![item] };
        let text = to_json_string(&msg).unwrap();
        assert!(
            text.starts_with(r#"{"record_deliveries":{"items":[{"agent":"me1agent""#),
            "{text}"
        );
        assert_eq!(from_json::<ExecuteMsg>(&text).unwrap(), msg);
    }
}
