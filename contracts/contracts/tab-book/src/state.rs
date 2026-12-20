//! Storage. Keys are short because every byte of a key costs gas on each write.
//!
//! A person is their DID string. A tab is one (DID, service, denom); its
//! deliveries are keyed by a numeric tab id so their keys stay short.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Binary, Empty, HexBinary, Uint128};
use cw_storage_plus::{Item, Map};
use tab_limit::SettlementRecord;
use tab_types::book::{
    AgentCap, DeliveryState, DenomCredit, DisputeResolver, DisputeStatus, LimitCache, PendingVault,
    VaultHookSource,
};

#[cw_serde]
pub struct Config {
    pub registry: Addr,
    pub bond: Addr,
    // No curation here: it is read live from the registry for every
    // curation-only action, so a curation change there applies here at once.
    pub treasury: Addr,
    pub vault: Option<Addr>,
    pub protocol_fee_bps: u16,
    /// Share of each protocol fee kept in the cover pool (0.6.0; `migrate`
    /// sets it, so the zero an older config reads as is never used).
    #[serde(default)]
    pub cover_share_bps: u16,
    pub claim_max_age_secs: u64,
    pub response_window_secs: u64,
    pub escalation_window_secs: u64,
    pub ruling_window_secs: u64,
    pub dispute_cap_bps: u16,
    pub max_open_disputes: u32,
    /// How long a lost dispute takes away the dispute-cap exemption (0.6.0;
    /// `migrate` sets it, so the zero an older config reads as is never used).
    #[serde(default)]
    pub lost_dispute_cooldown_secs: u64,
    pub credit: Vec<DenomCredit>,
    pub growth_factor_bps: u32,
    pub ramp_secs: u64,
    pub min_settlement_window_secs: u64,
    pub min_dispute_window_secs: u64,
}

/// One person, registered from the main address of their ME ID.
#[cw_serde]
pub struct OwnerRecord {
    pub main: Addr,
    pub guardian: Option<Addr>,
    pub frozen: bool,
    pub registered_at: u64,
    /// Tabs currently marked delinquent; above zero blocks every agent.
    pub delinquent_tabs: u32,
    /// When the person last lost a dispute (0.6.0; absent before).
    #[serde(default)]
    pub lost_dispute_at: Option<u64>,
    /// When the owner was frozen (0.6.0): claims issued before it are still
    /// recorded while fresh. Absent while not frozen, and for a freeze from
    /// before 0.6.0, which refuses every claim.
    #[serde(default)]
    pub frozen_at: Option<u64>,
    /// When one of the owner's agents was last revoked (0.6.0):
    /// `remove_counterparty` waits the claim age after it.
    #[serde(default)]
    pub last_revoked_at: Option<u64>,
}

#[cw_serde]
pub struct AgentRecord {
    pub did: String,
    /// 33-byte compressed secp256k1 key.
    pub pubkey: Binary,
    pub label: String,
    pub caps: Vec<AgentCap>,
    pub expiry: u64,
    pub revoked: bool,
    pub added_at: u64,
    /// When the agent was revoked (0.6.0): claims issued before it are still
    /// recorded while fresh. Absent for an agent revoked before 0.6.0, whose
    /// claims are all refused.
    #[serde(default)]
    pub revoked_at: Option<u64>,
    /// The services it may authorise (0.6.0); `None` (and every agent added
    /// before) means any.
    #[serde(default)]
    pub services: Option<Vec<String>>,
}

#[cw_serde]
pub struct AuthRecord {
    pub max: Uint128,
    pub spent: Uint128,
    pub expiry: u64,
}

#[cw_serde]
pub struct TabRecord {
    /// Short numeric id used in delivery keys.
    pub id: u64,
    pub last_seq: u64,
    pub settled_seq: u64,
    /// Sum of `amount - from_prepaid` over unsettled `Open` deliveries.
    pub open: Uint128,
    pub prepaid: Uint128,
    pub first_delivery_at: Option<u64>,
    pub delinquent_seq: Option<u64>,
    pub financed_seq: u64,
    /// Running totals at `last_seq`.
    pub cum_total: Uint128,
    pub cum_prepaid: Uint128,
    /// Running totals at `settled_seq`.
    pub settled_cum_total: Uint128,
    pub settled_cum_prepaid: Uint128,
    /// Value of every dispute (any status) on an unsettled delivery: the
    /// numerator of the dispute cap.
    pub disputed: Uint128,
    /// Sequence numbers of disputes still open, contested or escalated.
    pub open_disputes: Vec<u64>,
    /// The vault that financed up to `financed_seq` (0.5.0): settlements of
    /// that range pay it even after curation replaces the vault. Absent in
    /// tabs stored before, whose financing (if any) was the vault in force.
    #[serde(default)]
    pub financed_by: Option<Addr>,
    /// What the cover pool paid the service on this tab and has not had back
    /// (0.6.0; absent, so zero, before).
    #[serde(default)]
    pub covered: Uint128,
}

impl TabRecord {
    pub fn new(id: u64) -> Self {
        TabRecord {
            id,
            last_seq: 0,
            settled_seq: 0,
            open: Uint128::zero(),
            prepaid: Uint128::zero(),
            first_delivery_at: None,
            delinquent_seq: None,
            financed_seq: 0,
            cum_total: Uint128::zero(),
            cum_prepaid: Uint128::zero(),
            settled_cum_total: Uint128::zero(),
            settled_cum_prepaid: Uint128::zero(),
            disputed: Uint128::zero(),
            open_disputes: vec![],
            financed_by: None,
            covered: Uint128::zero(),
        }
    }
}

#[cw_serde]
pub struct DeliveryRecord {
    pub agent: Addr,
    pub tool: String,
    pub units: u64,
    pub unit_price: Uint128,
    pub amount: Uint128,
    pub at: u64,
    pub settle_by: u64,
    pub dispute_by: u64,
    pub claim_hash: HexBinary,
    pub from_prepaid: Uint128,
    pub cum_total: Uint128,
    pub cum_prepaid: Uint128,
    pub state: DeliveryState,
    /// The request hash the claim was bound to (0.6.0); absent before.
    #[serde(default)]
    pub request_hash: Option<HexBinary>,
}

#[cw_serde]
pub struct DisputeRecord {
    /// Escrowed: the part of the delivery not paid from prepaid credit.
    pub amount: Uint128,
    /// The part paid from prepaid credit, returned to the tab's credit on a
    /// refund. Absent (zero) in disputes stored before 0.4.0, which never had
    /// a credit part.
    #[serde(default)]
    pub credit: Uint128,
    pub opened_at: u64,
    pub reason_hash: HexBinary,
    pub contest_hash: Option<HexBinary>,
    pub status: DisputeStatus,
    pub deadline: u64,
    pub resolved_by: Option<DisputeResolver>,
    pub resolved_at: Option<u64>,
    pub financed: bool,
    /// The vault that financed the delivery (0.5.0): a release pays it and a
    /// refund is reported to it. Absent before, meaning the vault in force.
    #[serde(default)]
    pub vault: Option<Addr>,
}

/// A person's totals in one denom over all their tabs, for the dispute cap.
#[cw_serde]
#[derive(Default)]
pub struct PersonDisputes {
    /// Value of every unsettled delivery, prepaid and disputed ones included.
    pub unsettled: Uint128,
    /// Value of every dispute (any status) on an unsettled delivery.
    pub disputed: Uint128,
}

#[cw_serde]
#[derive(Default)]
pub struct ServiceStats {
    pub lost: u32,
    pub upheld: u32,
    pub open: u32,
    /// Escalated disputes curation never ruled on, split in half (0.6.0).
    #[serde(default)]
    pub split: u32,
}

pub const CONFIG: Item<Config> = Item::new("cfg");
/// A vault address curation proposed, waiting for `accept_vault`.
pub const PENDING_VAULT: Item<PendingVault> = Item::new("pvlt");
pub const NEXT_TAB_ID: Item<u64> = Item::new("ntab");

/// DID -> owner.
pub const OWNERS: Map<&str, OwnerRecord> = Map::new("own");
/// Main address -> DID.
pub const OWNER_BY_ADDR: Map<&Addr, String> = Map::new("oba");

/// Agent address -> agent.
pub const AGENTS: Map<&Addr, AgentRecord> = Map::new("agt");
/// (DID, agent) index for listing a person's agents.
pub const AGENTS_BY_DID: Map<(&str, &Addr), Empty> = Map::new("agd");
/// (DID, agent) for each unrevoked agent, at most `MAX_LIVE_AGENTS` per DID
/// (0.4.0 on; `migrate` fills it from older state).
pub const LIVE_AGENTS: Map<(&str, &Addr), Empty> = Map::new("lag");
/// (agent, denom) -> amount charged against the cap.
pub const AGENT_SPENT: Map<(&Addr, &str), Uint128> = Map::new("asp");
/// (agent, 33-byte delegate key) -> expiry.
pub const DELEGATES: Map<(&Addr, &[u8]), u64> = Map::new("dlg");
/// (agent, service) -> last nonce.
pub const NONCES: Map<(&Addr, &str), u64> = Map::new("non");
/// (agent, service, denom) -> authorisation.
pub const AUTHS: Map<(&Addr, &str, &str), AuthRecord> = Map::new("aut");

/// (DID, service, denom) -> tab.
pub const TABS: Map<(&str, &str, &str), TabRecord> = Map::new("tab");
/// (tab id, seq) -> delivery.
pub const DELIVERIES: Map<(u64, u64), DeliveryRecord> = Map::new("dlv");
/// (DID, denom) -> sum of `open` over the person's tabs in that denom.
pub const PERSON_OPEN: Map<(&str, &str), Uint128> = Map::new("pop");

/// (DID, denom) -> unsettled and disputed value over the person's tabs.
pub const PERSON_DISPUTES: Map<(&str, &str), PersonDisputes> = Map::new("pds");

/// (DID, denom, ring index) -> settlement record; the latest 512.
pub const HISTORY: Map<(&str, &str, u32), SettlementRecord> = Map::new("his");
/// (DID, denom) -> records ever written; the next goes to `count % 512`.
pub const HISTORY_COUNT: Map<(&str, &str), u64> = Map::new("hcn");
/// (DID, denom) -> services authorised or settled with, at most 32.
pub const COUNTERPARTIES: Map<(&str, &str), Vec<String>> = Map::new("cpt");
/// (DID, denom) -> cached limit.
pub const LIMIT_CACHE: Map<(&str, &str), LimitCache> = Map::new("lim");

/// (DID, service, (denom, seq)) -> dispute. The pair is last in the key on
/// purpose: cw-storage-plus 1.2 can only read a tuple back out of a key in the
/// last position, so a key with a nested pair in the middle could be written
/// but not iterated.
pub const DISPUTES: Map<(&str, &str, (&str, u64)), DisputeRecord> = Map::new("dsp");
/// Denom -> escrowed dispute funds; with `HELD_FOR_VAULT` and `COVER_POOL`,
/// the book's bank balance in that denom.
pub const ESCROW: Map<&str, Uint128> = Map::new("esc");
/// Service -> dispute outcomes.
pub const SERVICE_STATS: Map<&str, ServiceStats> = Map::new("sst");
/// Denom -> the cover pool (0.6.0). The book's bank balance in a denom is
/// `ESCROW` plus `HELD_FOR_VAULT` plus this.
pub const COVER_POOL: Map<&str, Uint128> = Map::new("cvp");

/// A vault hook sent with money. Saved before the hook goes out as a
/// sub-message; removed when the vault accepts it, kept (the money held for
/// the vault) when it fails. So outside a transaction every record is held.
#[cw_serde]
pub struct VaultHookRecord {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub source: VaultHookSource,
    pub seq: u64,
    pub amount: Uint128,
    /// The vault the money belongs to: the one that financed it.
    pub vault: Addr,
    /// Set only when the hook failed (in `reply`): only held money can be
    /// sent again, never a hook still in flight.
    pub held: bool,
}

/// Hook id -> vault hook in flight, or held after it failed (0.5.0).
pub const VAULT_HOOKS: Map<u64, VaultHookRecord> = Map::new("vhk");
/// The next hook id.
pub const NEXT_VAULT_HOOK: Item<u64> = Item::new("nvhk");
/// Denom -> money held for the vault; the book's bank balance in a denom is
/// `ESCROW` plus this plus `COVER_POOL`.
pub const HELD_FOR_VAULT: Map<&str, Uint128> = Map::new("hfv");
