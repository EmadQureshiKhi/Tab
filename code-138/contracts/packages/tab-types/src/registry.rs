//! `tab-registry`: services, their price list, collection addresses, windows
//! and tier, with every change behind one timelocked queue.
//!
//! Who may do what:
//! - `register_service`: anyone whose main address holds an active ME ID at
//!   tier 1 or 2 (live read), so every service has a verified person behind it.
//!   That address becomes the service `owner`; `operator` may be a separate bot key.
//! - `queue_change`: the service owner for service changes; curation only for
//!   `set_tier` and every config change.
//! - `apply_change`: anyone, once `eta` has passed.
//! - `cancel_change`: the proposer or curation.
//!
//! No URL is stored on chain; endpoints live in the SDK configuration.
//! A denom is accepted by a service exactly when the service has a collection
//! address for it, so "accepted denoms" and "collections" are one list.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Uint128};

/// Most price entries in one `register_service` or `set_prices`.
pub const MAX_PRICES_PER_MESSAGE: usize = 64;
/// Most collection addresses (accepted denoms) per service.
pub const MAX_COLLECTIONS: usize = 8;
/// Most tools in one `billing` query.
pub const MAX_BILLING_TOOLS: usize = 20;

#[cw_serde]
pub struct InstantiateMsg {
    /// The curation multisig (cw3-fixed-multisig, 2 of 3).
    pub curation: String,
    /// Delay between queueing and applying a change: 48 h in production (1 h at
    /// mainnet launch), 120 s on testnet and in the film.
    pub timelock_secs: u64,
    /// Longest settlement window a service may choose: 24 h in production.
    pub max_settlement_window_secs: u64,
}

/// Where a service is paid in one denom. Having one means the denom is accepted.
/// The address must be valid and must not be a module account the bank
/// refuses to pay (`accounts::is_blocked_module_account`), or every settlement
/// in that denom would fail.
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
    /// checked again when applied. Applies after the timelock in force when queued.
    QueueChange {
        target: ChangeTarget,
        change: Change,
    },
    /// Applies a queued change whose `eta` has passed. Anyone may call it.
    ApplyChange { change_id: u64 },
    /// Drops a queued change. The proposer or curation only.
    CancelChange { change_id: u64 },
}

/// What a change applies to.
#[cw_serde]
pub enum ChangeTarget {
    Service { service_id: String },
    Config {},
}

/// A queued change. Service changes are proposed by the service owner, except
/// `set_tier`, which only curation proposes; config changes only by curation.
#[cw_serde]
pub enum Change {
    /// Sets or removes prices (service target). A price change never touches
    /// recorded deliveries; claims signed at the old price are refused once it
    /// applies (`price_changed_mid_call`).
    SetPrices { prices: Vec<PriceUpdate> },
    /// Replaces the collection list (service target). A denom that still has
    /// prices cannot be dropped.
    SetCollections { collections: Vec<Collection> },
    /// New windows (service target), same rules as registration. Deliveries keep
    /// the windows in force when they were recorded.
    SetWindows {
        settlement_window_secs: u64,
        dispute_window_secs: u64,
    },
    /// New operator key (service target).
    SetOperator { operator: String },
    /// New tier (service target); curation only.
    SetTier { tier: ServiceTier },
    /// New timelock (config target); curation only. Changes already queued keep their `eta`.
    SetTimelock { timelock_secs: u64 },
    /// New maximum settlement window (config target); curation only.
    SetMaxSettlementWindow { max_settlement_window_secs: u64 },
    /// New curation address (config target); curation only.
    SetCuration { curation: String },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Fails if the service is unknown.
    #[returns(ServiceResponse)]
    Service { service_id: String },
    /// Ordered by service id.
    #[returns(ServicesResponse)]
    Services {
        start_after: Option<String>,
        limit: Option<u32>,
    },
    #[returns(PriceResponse)]
    Price {
        service_id: String,
        tool: String,
        denom: String,
    },
    /// Ordered by (tool, denom).
    #[returns(PricesResponse)]
    Prices {
        service_id: String,
        start_after: Option<PriceKey>,
        limit: Option<u32>,
    },
    /// Everything tab-book needs to bill up to 20 tools in one denom, in one
    /// query. Never fails for an unknown service: `service` is then `None`.
    #[returns(BillingResponse)]
    Billing {
        service_id: String,
        denom: String,
        tools: Vec<String>,
    },
    /// Fails if no such change is queued.
    #[returns(PendingChangeResponse)]
    PendingChange { change_id: u64 },
    /// Queued changes, ordered by id; `service_id: None` lists all, config changes included.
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
    pub max_settlement_window_secs: u64,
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
            Change::SetTimelock { .. } => "set_timelock",
            Change::SetMaxSettlementWindow { .. } => "set_max_settlement_window",
            Change::SetCuration { .. } => "set_curation",
        }
    }

    /// Whether only curation may queue this change.
    pub fn curation_only(&self) -> bool {
        matches!(
            self,
            Change::SetTier { .. }
                | Change::SetTimelock { .. }
                | Change::SetMaxSettlementWindow { .. }
                | Change::SetCuration { .. }
        )
    }

    /// Whether this change applies to the config rather than to a service.
    pub fn targets_config(&self) -> bool {
        matches!(
            self,
            Change::SetTimelock { .. }
                | Change::SetMaxSettlementWindow { .. }
                | Change::SetCuration { .. }
        )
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
            },
        };
        assert_eq!(
            to_json_string(&msg).unwrap(),
            r#"{"queue_change":{"target":{"service":{"service_id":"tab.demo.a"}},"change":{"set_tier":{"tier":"curated"}}}}"#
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
        };
        assert!(tier.curation_only() && !tier.targets_config());
        let prices = Change::SetPrices { prices: vec![] };
        assert!(!prices.curation_only() && !prices.targets_config());
        let timelock = Change::SetTimelock { timelock_secs: 1 };
        assert!(timelock.curation_only() && timelock.targets_config());
        assert_eq!(timelock.kind(), "set_timelock");
    }
}
