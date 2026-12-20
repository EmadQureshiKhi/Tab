//! `tab-registry`: services, their price list, collection addresses, windows,
//! tier and pause flag, with every change behind one timelocked queue.
//!
//! Who may do what:
//! - `register_service`: anyone whose main address holds an active ME ID at
//!   tier 1 or 2 (live read), so every service has a verified person behind it.
//!   That address becomes the service `owner`; `operator` may be a separate bot key.
//!   There is no owner rotation: a lost owner key leaves the service as it is
//!   (curation can still pause it or change its tier).
//! - `queue_change`: the service owner for price, collection, window and
//!   operator changes, with a fresh live read of the owner's ME ID (a lapsed
//!   or missing ID cannot queue); curation only for `set_tier`, `set_paused`
//!   and every config change, `migrate` and `set_book_terms` included.
//! - `apply_change`: anyone, from `eta` until `eta + APPLY_GRACE_SECS`; a change
//!   of curation's applies only while its proposer is still curation.
//! - `cancel_change`: the proposer or curation for the owner's changes; only
//!   the current curation for curation's changes.
//! - `prune_change`: anyone, once a change has expired.
//!
//! When a change applies, every earlier queued change of the same kind on the
//! same target (for `migrate`, the same contract) is dropped, so an old change
//! can never land after a newer one. `set_prices` is the exception: price
//! changes to different tools are independent, so none drops another, and the
//! seven-day apply window already stops an old one being held armed. Two price
//! changes to the same (tool, denom) never wait together: a `set_prices` is
//! refused while a queued, unexpired one for the service touches any of its
//! pairs, so the owner cancels the old one first.
//!
//! Every change waits the full timelock, `set_paused` and `set_curation`
//! included: there is no emergency path. The timelock itself never goes
//! below `min_timelock_secs`, a floor fixed at instantiation (or by the
//! migration to 0.3.0) that no change can lower, so every later change keeps
//! at least that much warning. A `migrate` waits at least
//! `migrate_delay_secs` as well, which is fixed at instantiation and which no
//! change can lower, so a migration (which runs with a contract's whole
//! balance) can never land before an exit started when it was queued has
//! finished. Each Tab contract keeps its own exits inside that delay: tab-bond
//! refuses a withdrawal notice of `migrate_delay_secs` or more, tab-book a sum
//! of dispute windows of `migrate_delay_secs` or more, and tab-rounds bounds
//! every round to `rounds::MAX_ROUND_SECS` from creation (see
//! `InstantiateMsg::migrate_delay_secs` for the values). An abandoned curation handover stays
//! queued until it expires; curation should cancel it rather than leave it.
//!
//! Upgrades: bump the crate version whenever stored state changes shape, and
//! backfill the new state in `migrate`, which refuses a lower version.
//!
//! No URL is stored on chain; endpoints live in the SDK configuration.
//! A denom is accepted by a service exactly when the service has a collection
//! address for it, so "accepted denoms" and "collections" are one list.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Binary, Uint128};

use crate::book_terms::BookTerms;

/// Most price entries in one `register_service` or `set_prices`.
pub const MAX_PRICES_PER_MESSAGE: usize = 64;
/// Most collection addresses (accepted denoms) per service.
pub const MAX_COLLECTIONS: usize = 8;
/// Most tools in one `billing` query.
pub const MAX_BILLING_TOOLS: usize = 20;
/// Longest timelock (30 days). Bounding it keeps every `eta` far from overflow
/// and stops one mistaken value from freezing every later change.
pub const MAX_TIMELOCK_SECS: u64 = 30 * 86_400;
/// Largest value `max_settlement_window_secs` may take (30 days), so a window
/// added to a block time never overflows.
pub const SETTLEMENT_WINDOW_CEILING_SECS: u64 = 30 * 86_400;
/// How long after its `eta` a change may still be applied (7 days). After
/// that it has expired: it can no longer apply and anyone may prune it, so a
/// change cannot be held armed and fired at will.
pub const APPLY_GRACE_SECS: u64 = 7 * 86_400;
/// Most changes queued at once for one target and kind (for `migrate`, one
/// contract), which bounds the work of superseding them.
pub const MAX_QUEUED_PER_KIND: usize = 16;
/// Most Tab contracts in the config (`set_tab_contracts`).
pub const MAX_TAB_CONTRACTS: usize = 16;
/// Largest `msg` of a queued `migrate`, in bytes.
pub const MAX_MIGRATE_MSG_BYTES: usize = 1_024;
/// Largest page `pending_changes` returns, whatever `limit` asks for.
pub const MAX_PENDING_CHANGES_PAGE: u32 = 20;
/// Longest `migrate_delay_secs` (120 days), so an `eta` never overflows.
pub const MAX_MIGRATE_DELAY_SECS: u64 = 120 * 86_400;

#[cw_serde]
pub struct InstantiateMsg {
    /// The curation multisig (cw3-fixed-multisig, 2 of 3); must be a contract.
    pub curation: String,
    /// Delay between queueing and applying a change: 48 h in production (1 h at
    /// mainnet launch), 120 s on testnet. From `min_timelock_secs` to
    /// `MAX_TIMELOCK_SECS`.
    pub timelock_secs: u64,
    /// Lowest timelock `set_timelock` may set, fixed here for good: no change
    /// lowers it, so even a curation that sets the timelock as low as it can
    /// still gives everyone this much warning of every later change. From 1
    /// to `timelock_secs`: 24 h on mainnet, 60 s on testnet.
    pub min_timelock_secs: u64,
    /// Longest settlement window a service may choose: 24 h in production.
    /// From 1 to `SETTLEMENT_WINDOW_CEILING_SECS`.
    pub max_settlement_window_secs: u64,
    /// The Tab contracts from genesis, validated as `set_tab_contracts` is
    /// except that an entry need not hold a contract yet: bond and book read
    /// the registry's config when they are instantiated, so the deploy lists
    /// their predicted instantiate2 addresses here. May be empty. Every entry
    /// guards collections from the first block.
    pub tab_contracts: Vec<String>,
    /// Least delay between queueing and applying a `migrate`, whatever the
    /// timelock: a `migrate` applies after `max(timelock_secs,
    /// migrate_delay_secs)`. Fixed here for good: no change lowers it, so a
    /// compromised curation cannot shorten it first. From 1 to
    /// `MAX_MIGRATE_DELAY_SECS`. Meant to exceed the longest exit a Tab
    /// contract allows, so everyone who starts leaving when a migration is
    /// queued is out before it lands. tab-bond and tab-book refuse a notice or
    /// dispute windows that do not fit under it; tab-rounds does not read it,
    /// so the deploy picks a value above its `MAX_ROUND_SECS` (28 days): 35
    /// days on mainnet. On testnet 1,800 s, above the 840 s
    /// Bond notice and the 540 s of dispute windows (a testnet round may
    /// outlast it).
    pub migrate_delay_secs: u64,
}

/// The registry's migrate message. Each field sets a value that is fixed for
/// good once set, so it is given exactly when migrating from a version that
/// had none, and must be `None` from then on:
/// - `migrate_delay_secs`: from 0.1.x (same rules as at instantiation);
/// - `min_timelock_secs`: from 0.1.x and 0.2.x, from 1 to the stored
///   timelock (a floor above the timelock in force is refused).
#[cw_serde]
#[derive(Default)]
pub struct MigrateMsg {
    pub migrate_delay_secs: Option<u64>,
    pub min_timelock_secs: Option<u64>,
}

/// Where a service is paid in one denom. Having one means the denom is accepted.
/// The address must be valid, must not be a module account the bank refuses
/// to pay (`accounts::is_blocked_module_account`), or every settlement in that
/// denom would fail, and must not be the registry or one of the Tab contracts
/// in the config.
#[cw_serde]
pub struct Collection {
    pub denom: String,
    pub address: String,
}

/// One price: `unit_price` base units of `denom` per unit of `tool`; above zero.
#[cw_serde]
pub struct Price {
    pub tool: String,
    pub denom: String,
    pub unit_price: Uint128,
}

/// A price to set, or to remove with `unit_price: None`.
#[cw_serde]
pub struct PriceUpdate {
    pub tool: String,
    pub denom: String,
    pub unit_price: Option<Uint128>,
}

#[cw_serde]
pub enum ServiceTier {
    /// Anyone who registers; settlements with it never grow credit.
    Permissionless,
    /// Set by curation; settlements with it can grow credit.
    Curated,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Registers a service. Validation: `service_id` matches `[a-z0-9._-]{3,64}`
    /// and is new; 1 to 8 collections with distinct valid denoms; 0 to 64 prices,
    /// each above zero for a known tool name (`[a-z0-9._-]{1,64}`) in an accepted
    /// denom; `0 < dispute_window_secs <= settlement_window_secs <= max_settlement_window_secs`
    /// (the dispute window never outlasts the settlement window, so settling on
    /// time never cuts off a dispute). Starts `Permissionless`. Takes no funds.
    RegisterService {
        service_id: String,
        operator: String,
        collections: Vec<Collection>,
        prices: Vec<Price>,
        settlement_window_secs: u64,
        dispute_window_secs: u64,
    },
    /// Queues a change, validated now with the same rules as registration and
    /// checked again when applied. Applies after the timelock in force when
    /// queued. An owner's change re-reads the owner's ME ID: it must still be
    /// active at tier 1 or 2 with the DID recorded at registration. At most
    /// `MAX_QUEUED_PER_KIND` changes wait per target and kind.
    QueueChange {
        target: ChangeTarget,
        change: Change,
    },
    /// Applies a queued change while `eta <= now <= eta + APPLY_GRACE_SECS`.
    /// Anyone may call it. A change of curation's applies only while its
    /// proposer is still the curation in the config. Applying drops every
    /// earlier queued change of the same kind on the same target, except for
    /// `set_prices`, which never drops another. A change that
    /// no longer passes validation fails here and stays queued until it is
    /// cancelled or expires.
    ApplyChange { change_id: u64 },
    /// Drops a queued change: the owner's by the proposer or the current
    /// curation; curation's by the current curation only.
    CancelChange { change_id: u64 },
    /// Drops a change whose apply window has passed. Anyone may call it.
    PruneChange { change_id: u64 },
}

/// What a change applies to.
#[cw_serde]
pub enum ChangeTarget {
    Service { service_id: String },
    Config {},
}

/// A queued change. Service changes are proposed by the service owner, except
/// `set_tier` and `set_paused`, which only curation proposes; config changes
/// only by curation.
#[cw_serde]
pub enum Change {
    /// Sets or removes prices (service target): 1 to 64 entries with distinct
    /// (tool, denom) pairs; a price that is set must be above zero, in a denom
    /// the service accepts both when queued and when applied; removing a price
    /// that does not exist is a no-op. Refused while a queued, unexpired
    /// `set_prices` for the service touches any of the same (tool, denom)
    /// pairs, so an older price can never land after a newer one; cancel the
    /// old change first. A price change never touches recorded deliveries;
    /// claims signed at the old price are refused once it applies
    /// (`price_changed_mid_call`).
    SetPrices { prices: Vec<PriceUpdate> },
    /// Replaces the collection list (service target). A denom that still has
    /// prices cannot be dropped (checked when queued and again when applied),
    /// so its prices go first, in an applied `set_prices`.
    SetCollections { collections: Vec<Collection> },
    /// New windows (service target), same rules as registration, against the
    /// maximum in force when queued and again when applied. Deliveries keep the
    /// windows in force when they were recorded.
    SetWindows {
        settlement_window_secs: u64,
        dispute_window_secs: u64,
    },
    /// New operator key (service target).
    SetOperator { operator: String },
    /// New tier (service target); curation only. `owner_did` must equal the
    /// service's recorded owner DID, when queued and when applied, so a tier
    /// meant for one person's service never lands on a service registered by
    /// someone else under the same id.
    SetTier {
        tier: ServiceTier,
        owner_did: String,
    },
    /// Pauses or resumes a service (service target); curation only. `billing`
    /// reports it and tab-book refuses new deliveries for a paused service;
    /// settlement and Bond withdrawals keep working. It waits the full
    /// timelock like every change: there is no emergency pause.
    SetPaused { paused: bool },
    /// New timelock (config target); curation only; from `min_timelock_secs`
    /// to `MAX_TIMELOCK_SECS`, checked when queued and again when applied (so
    /// a change queued before the floor existed cannot go under it). Changes
    /// already queued keep their `eta`.
    SetTimelock { timelock_secs: u64 },
    /// New maximum settlement window (config target); curation only; 1 to
    /// `SETTLEMENT_WINDOW_CEILING_SECS`. Services keep the windows they have;
    /// the new maximum binds registrations and window changes from then on.
    /// tab-bond's withdrawal notice is fixed at its instantiation, so curation
    /// never raises this maximum past what that notice covers.
    SetMaxSettlementWindow { max_settlement_window_secs: u64 },
    /// New curation address (config target); curation only; must be a
    /// contract. Changes queued by the previous curation can no longer apply,
    /// and only the new curation may cancel them. A handover that will not be
    /// used (two queued, or a successor abandoned) should be cancelled: until
    /// it expires anyone may apply it.
    SetCuration { curation: String },
    /// Replaces the list of Tab contracts (config target); curation only. Up to
    /// `MAX_TAB_CONTRACTS` distinct contract addresses (book, bond, rounds,
    /// vaults), not the registry itself; each must hold a contract already.
    /// Only these and the registry can be migrated through `migrate`, and none
    /// of them can be a collection address. Collections set before a contract
    /// is listed are not revisited. List a vault only after the book and the
    /// bond have accepted it.
    SetTabContracts { contracts: Vec<String> },
    /// Migrates a Tab contract (config target); curation only. `contract` is
    /// the registry itself or one in the config's list; `new_code_id` is above
    /// zero and names stored code (checked when queued); `msg` (the contract's
    /// `MigrateMsg` as JSON) is at most
    /// `MAX_MIGRATE_MSG_BYTES`. Applies after `max(timelock_secs,
    /// migrate_delay_secs)`, the delays in force when queued. When applied,
    /// the registry sends `WasmMsg::Migrate`, so it must be the wasm admin of
    /// each contract.
    Migrate {
        contract: String,
        new_code_id: u64,
        msg: Binary,
    },
    /// Changes tab-book's terms (config target); curation only; waits the
    /// timelock like every change. `book` is a listed Tab contract whose cw2
    /// name is `tab-book`, and `terms` sets at least one term, each meeting
    /// its own rule (`BookTerms::check`), checked when queued and again when
    /// applied. When applied, the registry reads the book's `config` and
    /// sends it `book::ExecuteMsg::SetTerms` with every term, the change's in
    /// place of the book's current ones; the book accepts it only from its
    /// registry, checks it as at instantiation and against the terms it
    /// replaces, and refuses it otherwise (failing the apply, so the change
    /// stays queued).
    /// Applying drops every earlier queued `set_book_terms` for the same
    /// book, even one setting other terms: queue every term a change needs
    /// in one change. Unaffected by `renounce_upgrades`: terms are not code.
    SetBookTerms { book: String, terms: BookTerms },
    /// Makes every Tab contract's code immutable, for good (config target);
    /// curation only; waits the timelock. The book's terms stay changeable
    /// through `set_book_terms`, and every other config change keeps
    /// working. When applied, the registry clears the wasm
    /// admin of every listed Tab contract and its own (it is the admin of
    /// each), so nothing can migrate any of them again, and from then on
    /// every `migrate` is refused, when queued and when applied (one queued
    /// earlier included). Refused once applied, and refused while a listed
    /// address holds no contract or has a wasm admin other than the registry,
    /// so it never leaves a contract that someone could still migrate. Exits
    /// need no migration, so they all keep working.
    RenounceUpgrades {},
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Fails if the service is unknown.
    #[returns(ServiceResponse)]
    Service { service_id: String },
    /// Ordered by service id. A malformed `start_after` fails.
    #[returns(ServicesResponse)]
    Services {
        start_after: Option<String>,
        limit: Option<u32>,
    },
    /// Never fails: `unit_price` is `None` when there is no such price or
    /// service, or the tool or denom is malformed.
    #[returns(PriceResponse)]
    Price {
        service_id: String,
        tool: String,
        denom: String,
    },
    /// Ordered by (tool, denom). Fails if the service is unknown or
    /// `start_after` is malformed.
    #[returns(PricesResponse)]
    Prices {
        service_id: String,
        start_after: Option<PriceKey>,
        limit: Option<u32>,
    },
    /// Everything tab-book needs to bill up to 20 tools in one denom, in one
    /// query. Never fails for an unknown service (`service` is then `None`) or
    /// a malformed denom (no collection, no prices). Fails only when more than
    /// 20 tools are asked for.
    #[returns(BillingResponse)]
    Billing {
        service_id: String,
        denom: String,
        tools: Vec<String>,
    },
    /// Fails if no such change is queued.
    #[returns(PendingChangeResponse)]
    PendingChange { change_id: u64 },
    /// Queued changes, ordered by id; `service_id: None` lists all, config
    /// changes included. At most `MAX_PENDING_CHANGES_PAGE` per page.
    #[returns(PendingChangesResponse)]
    PendingChanges {
        service_id: Option<String>,
        start_after: Option<u64>,
        limit: Option<u32>,
    },
}

#[cw_serde]
pub struct ConfigResponse {
    pub curation: Addr,
    pub timelock_secs: u64,
    /// Lowest timelock `set_timelock` may set; fixed for good.
    pub min_timelock_secs: u64,
    pub max_settlement_window_secs: u64,
    /// The Tab contracts the registry may migrate; the registry itself is
    /// always migratable and not listed.
    pub tab_contracts: Vec<Addr>,
    /// Least delay of a `migrate`, fixed at instantiation.
    pub migrate_delay_secs: u64,
    /// Set for good by `renounce_upgrades`: no Tab contract has a wasm admin
    /// and every `migrate` is refused.
    pub upgrades_renounced: bool,
}

/// A collection address in a response.
#[cw_serde]
pub struct CollectionInfo {
    pub denom: String,
    pub address: Addr,
}

#[cw_serde]
pub struct ServiceInfo {
    pub service_id: String,
    /// The main address that registered it; proposes service changes.
    pub owner: Addr,
    /// The owner's DID at registration.
    pub owner_did: String,
    /// Records deliveries and answers disputes.
    pub operator: Addr,
    pub collections: Vec<CollectionInfo>,
    pub settlement_window_secs: u64,
    pub dispute_window_secs: u64,
    pub tier: ServiceTier,
    /// Set by curation: no new deliveries while paused.
    pub paused: bool,
    pub registered_at: u64,
}

#[cw_serde]
pub struct ServiceResponse {
    pub service: ServiceInfo,
}

#[cw_serde]
pub struct ServicesResponse {
    pub services: Vec<ServiceInfo>,
}

#[cw_serde]
pub struct PriceKey {
    pub tool: String,
    pub denom: String,
}

#[cw_serde]
pub struct PriceResponse {
    pub service_id: String,
    pub tool: String,
    pub denom: String,
    /// `None` when there is no such price.
    pub unit_price: Option<Uint128>,
}

#[cw_serde]
pub struct PricesResponse {
    pub service_id: String,
    pub prices: Vec<Price>,
}

/// One tool's price in a billing answer.
#[cw_serde]
pub struct ToolPrice {
    pub tool: String,
    pub unit_price: Option<Uint128>,
}

#[cw_serde]
pub struct BillingResponse {
    /// `None` when the service is unknown.
    pub service: Option<ServiceInfo>,
    /// Where `denom` is paid; `None` when the service does not accept it.
    pub collection: Option<Addr>,
    /// Whether curation paused the service; `false` for an unknown service.
    pub paused: bool,
    /// One entry per requested tool, in request order.
    pub prices: Vec<ToolPrice>,
}

#[cw_serde]
pub struct PendingChange {
    pub id: u64,
    pub target: ChangeTarget,
    pub change: Change,
    pub proposer: Addr,
    pub queued_at: u64,
    /// Earliest time `apply_change` succeeds.
    pub eta: u64,
    /// Latest time `apply_change` succeeds (`eta + APPLY_GRACE_SECS`); after
    /// it anyone may prune the change.
    pub expires_at: u64,
}

#[cw_serde]
pub struct PendingChangeResponse {
    pub change: PendingChange,
}

#[cw_serde]
pub struct PendingChangesResponse {
    pub changes: Vec<PendingChange>,
}

impl Change {
    /// Stable snake_case name, used as the `kind` attribute of change events.
    pub fn kind(&self) -> &'static str {
        match self {
            Change::SetPrices { .. } => "set_prices",
            Change::SetCollections { .. } => "set_collections",
            Change::SetWindows { .. } => "set_windows",
            Change::SetOperator { .. } => "set_operator",
            Change::SetTier { .. } => "set_tier",
            Change::SetPaused { .. } => "set_paused",
            Change::SetTimelock { .. } => "set_timelock",
            Change::SetMaxSettlementWindow { .. } => "set_max_settlement_window",
            Change::SetCuration { .. } => "set_curation",
            Change::SetTabContracts { .. } => "set_tab_contracts",
            Change::Migrate { .. } => "migrate",
            Change::SetBookTerms { .. } => "set_book_terms",
            Change::RenounceUpgrades {} => "renounce_upgrades",
        }
    }

    /// Whether only curation may queue this change (and cancel it).
    pub fn curation_only(&self) -> bool {
        !matches!(
            self,
            Change::SetPrices { .. }
                | Change::SetCollections { .. }
                | Change::SetWindows { .. }
                | Change::SetOperator { .. }
        )
    }

    /// Whether this change applies to the config rather than to a service.
    pub fn targets_config(&self) -> bool {
        matches!(
            self,
            Change::SetTimelock { .. }
                | Change::SetMaxSettlementWindow { .. }
                | Change::SetCuration { .. }
                | Change::SetTabContracts { .. }
                | Change::Migrate { .. }
                | Change::SetBookTerms { .. }
                | Change::RenounceUpgrades {}
        )
    }

    /// Whether applying this change drops earlier queued changes with the same
    /// `supersede_key`; every kind but `set_prices`.
    pub fn supersedes(&self) -> bool {
        !matches!(self, Change::SetPrices { .. })
    }

    /// What a change supersedes on its target when it applies: changes with the
    /// same key. The kind, except `migrate` and `set_book_terms`, which are
    /// per contract. It also keys the cap of `MAX_QUEUED_PER_KIND`.
    pub fn supersede_key(&self) -> String {
        match self {
            Change::Migrate { contract, .. } => format!("migrate {contract}"),
            Change::SetBookTerms { book, .. } => format!("set_book_terms {book}"),
            other => other.kind().to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::to_json_string;

    use super::*;

    #[test]
    fn queue_change_json_shape() {
        let msg = ExecuteMsg::QueueChange {
            target: ChangeTarget::Service {
                service_id: "tab.demo.a".into(),
            },
            change: Change::SetTier {
                tier: ServiceTier::Curated,
                owner_did: "2612120000001".into(),
            },
        };
        assert_eq!(
            to_json_string(&msg).unwrap(),
            r#"{"queue_change":{"target":{"service":{"service_id":"tab.demo.a"}},"change":{"set_tier":{"tier":"curated","owner_did":"2612120000001"}}}}"#
        );
        let migrate = ExecuteMsg::QueueChange {
            target: ChangeTarget::Config {},
            change: Change::Migrate {
                contract: "me1bond".into(),
                new_code_id: 7,
                msg: Binary::from(b"{}".to_vec()),
            },
        };
        assert_eq!(
            to_json_string(&migrate).unwrap(),
            r#"{"queue_change":{"target":{"config":{}},"change":{"migrate":{"contract":"me1bond","new_code_id":7,"msg":"e30="}}}}"#
        );
        let config = ExecuteMsg::QueueChange {
            target: ChangeTarget::Config {},
            change: Change::SetTimelock {
                timelock_secs: 172_800,
            },
        };
        assert_eq!(
            to_json_string(&config).unwrap(),
            r#"{"queue_change":{"target":{"config":{}},"change":{"set_timelock":{"timelock_secs":172800}}}}"#
        );
    }

    #[test]
    fn change_kinds_and_roles() {
        let tier = Change::SetTier {
            tier: ServiceTier::Curated,
            owner_did: "1".into(),
        };
        assert!(tier.curation_only() && !tier.targets_config());
        let paused = Change::SetPaused { paused: true };
        assert!(paused.curation_only() && !paused.targets_config());
        assert_eq!(paused.kind(), "set_paused");
        for owner_change in [
            Change::SetPrices { prices: vec![] },
            Change::SetCollections {
                collections: vec![],
            },
            Change::SetWindows {
                settlement_window_secs: 1,
                dispute_window_secs: 1,
            },
            Change::SetOperator {
                operator: "me1op".into(),
            },
        ] {
            assert!(!owner_change.curation_only() && !owner_change.targets_config());
        }
        let timelock = Change::SetTimelock { timelock_secs: 1 };
        assert!(timelock.curation_only() && timelock.targets_config());
        assert_eq!(timelock.kind(), "set_timelock");
        let contracts = Change::SetTabContracts { contracts: vec![] };
        assert!(contracts.curation_only() && contracts.targets_config());
        assert_eq!(contracts.kind(), "set_tab_contracts");
    }

    #[test]
    fn migrations_supersede_per_contract_and_others_per_kind() {
        let migrate = |contract: &str| Change::Migrate {
            contract: contract.into(),
            new_code_id: 1,
            msg: Binary::default(),
        };
        assert!(migrate("me1bond").curation_only() && migrate("me1bond").targets_config());
        assert_eq!(migrate("me1bond").kind(), "migrate");
        assert_ne!(
            migrate("me1bond").supersede_key(),
            migrate("me1book").supersede_key()
        );
        assert_eq!(
            Change::SetPrices { prices: vec![] }.supersede_key(),
            "set_prices"
        );
        assert!(!Change::SetPrices { prices: vec![] }.supersedes());
        assert!(migrate("me1bond").supersedes());
        assert!(Change::SetPaused { paused: true }.supersedes());
    }

    #[test]
    fn book_terms_are_a_curation_config_change_per_book() {
        let terms = |book: &str| Change::SetBookTerms {
            book: book.into(),
            terms: BookTerms {
                protocol_fee_bps: Some(60),
                ..Default::default()
            },
        };
        let change = terms("me1book");
        assert!(change.curation_only() && change.targets_config() && change.supersedes());
        assert_eq!(change.kind(), "set_book_terms");
        assert_eq!(change.supersede_key(), "set_book_terms me1book");
        assert_ne!(change.supersede_key(), terms("me1other").supersede_key());
        let msg = ExecuteMsg::QueueChange {
            target: ChangeTarget::Config {},
            change: Change::SetBookTerms {
                book: "me1book".into(),
                terms: BookTerms {
                    ramp_secs: Some(60),
                    ..Default::default()
                },
            },
        };
        let text = to_json_string(&msg).unwrap();
        assert!(
            text.starts_with(r#"{"queue_change":{"target":{"config":{}},"change":{"set_book_terms":{"book":"me1book","terms":{"treasury":null,"#),
            "{text}"
        );
    }
}
