//! Storage used only by the storage gas test.

use cw_storage_plus::{Item, Map};
use tab_limit::SettlementRecord;

/// Synthetic settlement history, by ring index, as tab-book keeps it.
pub const BENCH_HISTORY: Map<u32, SettlementRecord> = Map::new("bench_history");
/// How many records `BENCH_HISTORY` holds.
pub const BENCH_LEN: Item<u32> = Item::new("bench_len");
