use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, Empty, Uint128};
use cw_storage_plus::{Item, Map};
use tab_types::registry::{ChangeTarget, CollectionInfo, PendingChange, ServiceInfo, ServiceTier};

#[cw_serde]
pub struct Config {
    pub curation: Addr,
    pub timelock_secs: u64,
    pub max_settlement_window_secs: u64,
    /// Tab contracts the registry may migrate (the registry itself is implicit).
    pub tab_contracts: Vec<Addr>,
    /// Least delay of a `migrate` change, fixed at instantiation (0.2.0 on).
    pub migrate_delay_secs: u64,
    /// Set for good by `renounce_upgrades` (0.2.0 on).
    pub upgrades_renounced: bool,
    /// Lowest timelock `set_timelock` may set, fixed at instantiation or by
    /// the migration to 0.3.0 (0.3.0 on).
    pub min_timelock_secs: u64,
}

/// The config as 0.2.x stored it, read once by `migrate`.
#[cw_serde]
pub struct ConfigV2 {
    pub curation: Addr,
    pub timelock_secs: u64,
    pub max_settlement_window_secs: u64,
    pub tab_contracts: Vec<Addr>,
    pub migrate_delay_secs: u64,
    pub upgrades_renounced: bool,
}

/// The config as 0.1.x stored it, read once by `migrate`.
#[cw_serde]
pub struct ConfigV1 {
    pub curation: Addr,
    pub timelock_secs: u64,
    pub max_settlement_window_secs: u64,
    pub tab_contracts: Vec<Addr>,
}

#[cw_serde]
pub struct Service {
    pub owner: Addr,
    pub owner_did: String,
    pub operator: Addr,
    /// Sorted by denom, denoms distinct.
    pub collections: Vec<CollectionInfo>,
    pub settlement_window_secs: u64,
    pub dispute_window_secs: u64,
    pub tier: ServiceTier,
    pub paused: bool,
    pub registered_at: u64,
}

impl Service {
    pub fn info(&self, service_id: &str) -> ServiceInfo {
        ServiceInfo {
            service_id: service_id.to_string(),
            owner: self.owner.clone(),
            owner_did: self.owner_did.clone(),
            operator: self.operator.clone(),
            collections: self.collections.clone(),
            settlement_window_secs: self.settlement_window_secs,
            dispute_window_secs: self.dispute_window_secs,
            tier: self.tier.clone(),
            paused: self.paused,
            registered_at: self.registered_at,
        }
    }

    /// Where `denom` is paid, if the service accepts it.
    pub fn collection(&self, denom: &str) -> Option<&Addr> {
        self.collections
            .iter()
            .find(|c| c.denom == denom)
            .map(|c| &c.address)
    }
}

pub const CONFIG: Item<Config> = Item::new("config");
/// Service id to service.
pub const SERVICES: Map<&str, Service> = Map::new("services");
/// (service id, [`price_key`]) to unit price; only prices above zero are stored.
pub const PRICES: Map<(&str, &str), Uint128> = Map::new("prices");

/// `"<tool> <denom>"`. A tool never contains a space, so the first space splits
/// the key again, and a space sorts below every character a tool may hold, so
/// one service's prices iterate in (tool, denom) order. (A three-part storage
/// key would iterate by tool length first.)
pub fn price_key(tool: &str, denom: &str) -> String {
    format!("{tool} {denom}")
}

/// The (tool, denom) of a [`price_key`].
pub fn split_price_key(key: &str) -> Option<(&str, &str)> {
    key.split_once(' ')
}

/// (service id, denom) to the number of stored prices in that denom, so a
/// collection change can tell whether a dropped denom still has prices without
/// scanning the price list. Absent means zero.
pub const PRICE_COUNTS: Map<(&str, &str), u32> = Map::new("price_counts");
/// Change id to queued change.
pub const PENDING: Map<u64, PendingChange> = Map::new("pending");
/// (service id, change id) for every queued service change, to list one
/// service's queue in id order.
pub const PENDING_BY_SERVICE: Map<(&str, u64), Empty> = Map::new("pending_by_service");
/// (target key, supersede key, change id) for every queued change, to find the
/// earlier changes a change supersedes and to cap how many wait per kind.
pub const PENDING_BY_KIND: Map<(&str, &str, u64), Empty> = Map::new("pending_by_kind");
/// The last change id handed out; ids start at 1.
pub const LAST_CHANGE_ID: Item<u64> = Item::new("last_change_id");

/// The target key of the config in [`PENDING_BY_KIND`]. `#` cannot appear in a
/// service id, so no service shares it (a service may be called `config`).
pub const CONFIG_TARGET_KEY: &str = "#config";

/// The key of a target in [`PENDING_BY_KIND`].
pub fn target_key(target: &ChangeTarget) -> &str {
    match target {
        ChangeTarget::Service { service_id } => service_id,
        ChangeTarget::Config {} => CONFIG_TARGET_KEY,
    }
}
