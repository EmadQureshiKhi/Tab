//! Synthetic input for the credit-limit gas test.
//!
//! Every record passes every filter and the records cycle through 32
//! services, each with an owner of its own (32 counterparties), which is the
//! most expensive shape the computation accepts: each record scans the
//! service list and lands in a bucket.

use cosmwasm_std::Uint128;
use tab_limit::{
    BondEntry, CreditTerms, LimitParams, SettlementRecord, DEFAULT_RAMP_SECS, MAX_COUNTERPARTIES,
};

/// Denom of the synthetic history.
pub const BENCH_DENOM: &str = "umec";

fn service(i: usize) -> String {
    format!("bench.svc.{:02}", i % MAX_COUNTERPARTIES)
}

/// `count` settlement records ending before `now`, ages spread over 40 days.
pub fn history(count: u32, now: u64) -> Vec<SettlementRecord> {
    (0..count as usize)
        .map(|i| {
            let settled_at = now.saturating_sub((i as u64 % 40) * 86_400 + 3_600);
            SettlementRecord {
                service_id: service(i),
                owner_did: Some(format!("owner of {}", service(i))),
                denom: BENCH_DENOM.to_string(),
                amount: Uint128::new(1_000_000 + 7_919 * i as u128),
                settled_at,
                first_delivery_at: settled_at.saturating_sub(60).max(1),
                curated: true,
                bonded: true,
                on_time: true,
            }
        })
        .collect()
}

/// One deep Bond per counterparty.
pub fn bonds() -> Vec<BondEntry> {
    (0..MAX_COUNTERPARTIES)
        .map(|i| BondEntry {
            service_id: service(i),
            denom: BENCH_DENOM.to_string(),
            amount: Uint128::new(1_000_000_000_000),
        })
        .collect()
}

/// Testnet tier-2 terms (0.2 MEC baseline, 2 MEC ceiling) with the production
/// ramp and the default minimum contribution (10% of the baseline).
pub fn params(now: u64) -> LimitParams {
    LimitParams {
        denom: BENCH_DENOM.to_string(),
        person_did: "bench person".to_string(),
        terms: CreditTerms {
            baseline: Uint128::new(20_000_000),
            ceiling: Uint128::new(200_000_000),
        },
        growth_factor_bps: 5_000,
        ramp_secs: DEFAULT_RAMP_SECS,
        evaluated_at: now,
        min_counterparty_contribution: Uint128::new(2_000_000),
    }
}
