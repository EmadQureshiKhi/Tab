//! Gas sanity for `claim_cover` on a tab with very many unsettled deliveries.
//!
//! The multi-test harness has no gas meter, so these tests call the contract's
//! entry point directly over a counting store whose iterator counts each
//! delivery as the contract reads it (as wasmd charges each step), and a
//! querier that answers the registry. The work of a claim must not grow with
//! the tab: it reads at most `MAX_COVER_READS` deliveries, and fewer once it
//! has found enough to pay the most it can. The figures are turned into an
//! estimate with the Cosmos SDK's KV gas table, as tab-rounds' `tests/gas.rs`
//! does; this is an estimate, not a measurement.

use std::cell::Cell;
use std::marker::PhantomData;

use cosmwasm_std::testing::{mock_env, mock_info, MockQuerier, MockStorage};
use cosmwasm_std::{
    Addr, Binary, ContractResult, CosmosMsg, Env, HexBinary, Order, OwnedDeps, Record, Storage,
    SystemResult, Timestamp, Uint128, WasmQuery,
};
use tab_book::contract::execute;
use tab_book::cover::MAX_COVER_READS;
use tab_book::state::{Config, DeliveryRecord, TabRecord, CONFIG, COVER_POOL, DELIVERIES, TABS};
use tab_limit::CreditTerms;
use tab_testing::{MeApi, UMEC};
use tab_types::book::{DeliveryState, DenomCredit, ExecuteMsg};
use tab_types::MeMsg;

// ------------------------------------------------------------------ counting store

#[derive(Default)]
struct CountingStorage {
    inner: MockStorage,
    reads: Cell<u64>,
    read_bytes: Cell<u64>,
    iterated: Cell<u64>,
    writes: u64,
    write_bytes: u64,
}

#[derive(Debug, PartialEq)]
struct Work {
    reads: u64,
    read_bytes: u64,
    iterated: u64,
    writes: u64,
    write_bytes: u64,
}

impl Storage for CountingStorage {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        let value = self.inner.get(key);
        self.reads.set(self.reads.get() + 1);
        let bytes = key.len() + value.as_ref().map_or(0, Vec::len);
        self.read_bytes.set(self.read_bytes.get() + bytes as u64);
        value
    }

    /// Counts each record only when the contract takes it, as wasmd charges
    /// each `next`: a loop that stops early pays only for what it read.
    fn range<'a>(
        &'a self,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        order: Order,
    ) -> Box<dyn Iterator<Item = Record> + 'a> {
        Box::new(self.inner.range(start, end, order).inspect(|(k, v)| {
            self.iterated.set(self.iterated.get() + 1);
            let bytes = (k.len() + v.len()) as u64;
            self.read_bytes.set(self.read_bytes.get() + bytes);
        }))
    }

    fn set(&mut self, key: &[u8], value: &[u8]) {
        self.writes += 1;
        self.write_bytes += (key.len() + value.len()) as u64;
        self.inner.set(key, value);
    }

    fn remove(&mut self, key: &[u8]) {
        self.inner.remove(key);
    }
}

// ------------------------------------------------------------------ a delinquent tab

const DID: &str = "2612120000001";
const SERVICE: &str = "tab.demo.a";
const BASELINE: u128 = 20_000_000;
const POOL: u128 = 100_000_000;
const WINDOW: u64 = 300;
const START: u64 = 1_797_120_000;

type Deps = OwnedDeps<CountingStorage, MeApi, MockQuerier>;

struct Bench {
    deps: Deps,
    env: Env,
    operator: Addr,
}

impl Bench {
    /// A tab of `count` deliveries of `amount` each, all overdue, marked
    /// delinquent, with a cover pool of `POOL`; the registry answers the
    /// service as curated and owned by someone else.
    fn new(count: u64, amount: u128) -> Self {
        let api = MeApi::new();
        let registry = api.long_address("registry");
        let operator = api.account("operator");
        let billing = format!(
            r#"{{"service":{{"service_id":"{SERVICE}","owner":"{}","owner_did":"2612129999999","operator":"{operator}","collections":[],"settlement_window_secs":{WINDOW},"dispute_window_secs":240,"tier":"curated","paused":false,"registered_at":1}},"collection":"{}","prices":[],"paused":false}}"#,
            api.account("service owner"),
            api.account("collection"),
        );
        let registry_config = format!(
            r#"{{"curation":"{}","timelock_secs":120,"max_settlement_window_secs":300,"tab_contracts":[],"migrate_delay_secs":1800,"upgrades_renounced":false}}"#,
            api.long_address("curation"),
        );
        let mut querier = MockQuerier::default();
        let answering = registry.to_string();
        querier.update_wasm(move |query| match query {
            WasmQuery::Smart { contract_addr, msg } if *contract_addr == answering => {
                let text = String::from_utf8(msg.to_vec()).unwrap();
                let answer = if text.starts_with(r#"{"billing""#) {
                    &billing
                } else if text.starts_with(r#"{"config""#) {
                    &registry_config
                } else {
                    panic!("unexpected registry query {text}")
                };
                SystemResult::Ok(ContractResult::Ok(Binary::from(answer.as_bytes())))
            }
            other => panic!("unexpected query {other:?}"),
        });
        let mut deps = OwnedDeps {
            storage: CountingStorage::default(),
            api,
            querier,
            custom_query_type: PhantomData,
        };
        let api = &deps.api;
        let config = Config {
            registry,
            bond: api.long_address("bond"),
            treasury: api.account("treasury"),
            vault: None,
            protocol_fee_bps: 50,
            cover_share_bps: 5_000,
            claim_max_age_secs: 300,
            response_window_secs: 120,
            escalation_window_secs: 120,
            ruling_window_secs: 300,
            dispute_cap_bps: 2_000,
            max_open_disputes: 16,
            lost_dispute_cooldown_secs: 600,
            credit: vec![DenomCredit {
                denom: UMEC.into(),
                tier_two: CreditTerms {
                    baseline: Uint128::new(BASELINE),
                    ceiling: Uint128::new(10 * BASELINE),
                },
                min_counterparty_contribution: None,
                min_bond: Uint128::new(1),
            }],
            growth_factor_bps: 5_000,
            ramp_secs: 1_800,
            min_settlement_window_secs: WINDOW,
            min_dispute_window_secs: 240,
        };
        let agent = api.account("agent");
        let storage = &mut deps.storage;
        CONFIG.save(storage, &config).unwrap();
        COVER_POOL.save(storage, UMEC, &Uint128::new(POOL)).unwrap();
        let mut tab = TabRecord::new(1);
        let mut cum = Uint128::zero();
        for seq in 1..=count {
            cum += Uint128::new(amount);
            let at = START + seq / 50;
            let delivery = DeliveryRecord {
                agent: agent.clone(),
                tool: "verify".into(),
                units: 1,
                unit_price: Uint128::new(amount),
                amount: Uint128::new(amount),
                at,
                settle_by: at + WINDOW,
                dispute_by: at + 240,
                claim_hash: HexBinary::from([0xab; 32]),
                from_prepaid: Uint128::zero(),
                cum_total: cum,
                cum_prepaid: Uint128::zero(),
                state: DeliveryState::Open,
                request_hash: Some(HexBinary::from([0xcd; 32])),
            };
            DELIVERIES.save(storage, (1, seq), &delivery).unwrap();
        }
        tab.last_seq = count;
        tab.open = cum;
        tab.cum_total = cum;
        tab.first_delivery_at = Some(START);
        tab.delinquent_seq = Some(1);
        TABS.save(storage, (DID, SERVICE, UMEC), &tab).unwrap();
        let mut env = mock_env();
        env.block.time = Timestamp::from_seconds(START + count / 50 + 10 * WINDOW);
        env.contract.address = deps.api.long_address("tab-book");
        Bench {
            deps,
            env,
            operator,
        }
    }

    /// Claims cover; returns the amount paid and the work it took.
    fn claim(&mut self) -> (u128, Work) {
        let s = &mut self.deps.storage;
        s.reads.set(0);
        s.read_bytes.set(0);
        s.iterated.set(0);
        s.writes = 0;
        s.write_bytes = 0;
        let response = execute(
            self.deps.as_mut(),
            self.env.clone(),
            mock_info(self.operator.as_str(), &[]),
            ExecuteMsg::ClaimCover {
                did: DID.into(),
                service_id: SERVICE.into(),
                denom: UMEC.into(),
            },
        )
        .unwrap();
        let paid = response
            .messages
            .iter()
            .map(|sub| match &sub.msg {
                CosmosMsg::Custom(MeMsg::MultiSend { output, .. }) => output
                    .iter()
                    .map(|o| o.amount.iter().map(|c| c.amount.u128()).sum::<u128>())
                    .sum::<u128>(),
                other => panic!("claim_cover sends only multi_send, got {other:?}"),
            })
            .sum();
        let s = &self.deps.storage;
        let work = Work {
            reads: s.reads.get(),
            read_bytes: s.read_bytes.get(),
            iterated: s.iterated.get(),
            writes: s.writes,
            write_bytes: s.write_bytes,
        };
        (paid, work)
    }
}

// ------------------------------------------------------------------ the estimate

/// Cosmos SDK `KVGasConfig` defaults, which wasmd applies to contract storage
/// (a flat read cost is counted for each delivery read too, which overstates it).
const READ_FLAT: u64 = 1_000;
const READ_PER_BYTE: u64 = 3;
const WRITE_FLAT: u64 = 2_000;
const WRITE_PER_BYTE: u64 = 30;
const ITER_NEXT_FLAT: u64 = 30;
/// Bytes wasmd puts before every contract key (a prefix byte and the 32-byte address).
const KEY_PREFIX: u64 = 33;
/// An execute that does nothing, measured on testnet (tab-rounds' `tests/gas.rs`).
const BASE_EXECUTE: u64 = 166_012;
/// One `multi_send` output, measured on testnet.
const PER_OUTPUT: u64 = 28_500;
/// A deliberately high bound for one registry query (a wasm call of its own).
const PER_QUERY: u64 = 100_000;
/// A deliberately high bound for parsing one stored delivery (about 500
/// bytes of JSON) inside the contract, at about 1,000 wasm operations per SDK
/// gas on wasmd 0.43.
const PER_PARSE: u64 = 500;

fn estimate(work: &Work) -> u64 {
    let reads = work.reads + work.iterated;
    BASE_EXECUTE
        + reads * READ_FLAT
        + (work.read_bytes + reads * KEY_PREFIX) * READ_PER_BYTE
        + work.iterated * (ITER_NEXT_FLAT + PER_PARSE)
        + work.writes * WRITE_FLAT
        + (work.write_bytes + work.writes * KEY_PREFIX) * WRITE_PER_BYTE
        + 2 * PER_QUERY
        + PER_OUTPUT
}

/// Mainnet's block gas limit (`max_gas` in the consensus params, read
/// 2026-12-21); testnet has none.
const MAINNET_BLOCK_GAS: u64 = 300_000_000;

// ------------------------------------------------------------------ tests

/// On a tab of tiny deliveries that never add up to the baseline, a claim
/// reads `MAX_COVER_READS` of them and no more, however long the tab, and
/// pays what those cover; its cost stays far under a block.
#[test]
fn a_claim_on_a_tab_of_many_tiny_deliveries_reads_a_bounded_number() {
    let mut small = Bench::new(MAX_COVER_READS as u64 + 500, 1);
    let mut large = Bench::new(20_000, 1);
    let (paid_small, work_small) = small.claim();
    let (paid_large, work_large) = large.claim();
    assert_eq!(work_large.iterated, MAX_COVER_READS as u64);
    // The same reads and writes; only the digits of the tab's own totals differ.
    assert_eq!(
        (work_small.reads, work_small.iterated, work_small.writes),
        (work_large.reads, work_large.iterated, work_large.writes),
        "the work grew with the tab"
    );
    assert!(work_large.read_bytes - work_small.read_bytes < 16);
    assert!(work_large.write_bytes - work_small.write_bytes < 16);
    assert_eq!(paid_small, MAX_COVER_READS as u128);
    assert_eq!(paid_large, MAX_COVER_READS as u128);
    let gas = estimate(&work_large);
    println!(
        "claim_cover over {} deliveries: {work_large:?}, estimate {gas} gas",
        MAX_COVER_READS
    );
    assert!(gas < 5_000_000, "estimate {gas}");
    assert!(gas < MAINNET_BLOCK_GAS / 50);
}

/// A claim stops reading once it has found enough to pay the most it can
/// (here the baseline, 200 deliveries of 100,000), and pays exactly what
/// reading every delivery would.
#[test]
fn a_claim_stops_reading_once_it_can_pay_the_most() {
    let mut bench = Bench::new(20_000, 100_000);
    let (paid, work) = bench.claim();
    assert_eq!(paid, BASELINE);
    assert_eq!(work.iterated, (BASELINE / 100_000) as u64);
    println!(
        "claim_cover reaching the baseline: {work:?}, estimate {} gas",
        estimate(&work)
    );
    // Covered up to the baseline: a second claim reads no delivery and pays nothing.
    bench.deps.storage.iterated.set(0);
    let again = execute(
        bench.deps.as_mut(),
        bench.env.clone(),
        mock_info(bench.operator.as_str(), &[]),
        ExecuteMsg::ClaimCover {
            did: DID.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        },
    );
    assert_eq!(
        again.unwrap_err(),
        tab_book::ContractError::NothingToCover {}
    );
    assert_eq!(bench.deps.storage.iterated.get(), 0);
}
