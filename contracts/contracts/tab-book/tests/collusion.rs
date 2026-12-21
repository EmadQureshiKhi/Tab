//! A collusion ring: a person and the services they control record fake
//! deliveries and settle them on time to grow a limit, then default. Each
//! bound of the credit design holds through the contract: counterparties are
//! service owners (never the person), the bond cap, three curated
//! counterparties each reaching `min_counterparty_contribution`, the 25%
//! concentration cap, the age ramp and the on-time filter. The contract's
//! limit always equals the pure `tab_limit::credit_limit` over its own
//! published history. Unless a test says otherwise each ring service has an
//! owner of its own (colluding with the person).

mod common;

use common::doubles::RegistryControl;
use common::*;
use cosmwasm_std::Uint128;
use tab_limit::{
    credit_limit, default_min_contribution, BondEntry, CreditTerms, LimitParams, SettlementRecord,
};
use tab_testing::{MEC, UMEC};
use tab_types::book::{ExecuteMsg, HistoryResponse, QueryMsg};
use tab_types::codes::RejectCode;
use tab_types::registry::ServiceTier;

const RING: [&str; 3] = ["ring.one", "ring.two", "ring.three"];
/// A high ceiling, so the ring's own bounds are what bind.
const HIGH_CEILING: u128 = 1_000 * MEC;

struct Ring {
    t: Book,
    a: Agent,
    bonds: Vec<(String, u128)>,
}

impl Ring {
    fn new(tiers: [ServiceTier; 3], bond: u128) -> Self {
        let mut t = Book::with(|m| m.credit[0].tier_two.ceiling = Uint128::new(HIGH_CEILING));
        let owner = t.owner_two();
        t.register(&owner);
        let a = agent(AGENT_SEED);
        t.add_agent(&owner, &a, 100_000 * MEC);
        let mut bonds = vec![];
        for (service, tier) in RING.iter().zip(tiers) {
            t.add_service(service, tier, bond);
            t.authorise(&a, service, 100_000 * MEC);
            bonds.push((service.to_string(), bond));
        }
        Ring { t, a, bonds }
    }

    /// Fake calls recorded, then settled by the ring itself, `delay` seconds later.
    fn round(&mut self, service: &str, calls: u64, delay: u64) {
        let seq = self.t.deliver_ok(&self.a, service, calls);
        self.t.advance(delay);
        let due = self.t.due(DID_TWO, service, seq).due.u128();
        let owner = self.t.owner_two();
        self.t.settle(&owner, DID_TWO, service, seq, due);
    }

    fn set_bond(&mut self, service: &str, amount: u128) {
        self.t.set_free(service, UMEC, amount);
        for (s, b) in self.bonds.iter_mut() {
            if s == service {
                *b = amount;
            }
        }
    }

    fn history(&self) -> Vec<SettlementRecord> {
        let page: HistoryResponse = self.t.query(&QueryMsg::History {
            did: DID_TWO.into(),
            denom: UMEC.into(),
            start_after: None,
            limit: Some(100),
        });
        page.records.into_iter().map(|e| e.record).collect()
    }

    /// The pure limit over the book's published history and the Bonds now.
    fn expected(&self) -> u128 {
        let bonds: Vec<BondEntry> = self
            .bonds
            .iter()
            .filter(|(_, amount)| *amount > 0)
            .map(|(service, amount)| BondEntry {
                service_id: service.clone(),
                denom: UMEC.into(),
                amount: Uint128::new(*amount),
            })
            .collect();
        let params = LimitParams {
            denom: UMEC.into(),
            person_did: DID_TWO.into(),
            terms: CreditTerms {
                baseline: Uint128::new(BASELINE),
                ceiling: Uint128::new(HIGH_CEILING),
            },
            growth_factor_bps: 5_000,
            ramp_secs: RAMP_SECS,
            evaluated_at: self.t.now(),
            min_counterparty_contribution: default_min_contribution(Uint128::new(BASELINE)),
        };
        credit_limit(&self.history(), &bonds, &params)
            .unwrap()
            .u128()
    }

    /// The limit after a refresh by anyone: the contract's computation.
    fn refreshed(&mut self) -> u128 {
        let keeper = self.t.chain.account("keeper");
        self.t.ok(
            &keeper,
            ExecuteMsg::RefreshLimit {
                did: DID_TWO.into(),
                denom: UMEC.into(),
            },
        );
        let limit = self.t.credit_limit(DID_TWO);
        assert_eq!(limit.cached.unwrap().value, limit.computed);
        let computed = limit.computed.u128();
        assert_eq!(computed, self.expected(), "contract and pure limit agree");
        computed
    }

    fn build(&mut self, volumes: [u64; 3], rounds: usize, delay: u64) {
        for _ in 0..rounds {
            for (service, calls) in RING.iter().zip(volumes) {
                if calls > 0 {
                    self.round(service, calls, delay);
                }
            }
        }
    }
}

const CURATED: [ServiceTier; 3] = [
    ServiceTier::Curated,
    ServiceTier::Curated,
    ServiceTier::Curated,
];

/// Three curated ring services run by one owner, bonded at five times the
/// minimum, with plenty of aged on-time history: one counterparty, so the
/// limit stays the baseline. Given three owners, the same history grows.
#[test]
fn ring_services_of_one_owner_never_grow_a_limit() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    for service in RING {
        ring.t
            .set_service_owner_did(service, ServiceTier::Curated, "ring owner");
    }
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    assert!(ring
        .history()
        .iter()
        .all(|r| r.owner_did.as_deref() == Some("ring owner") && r.curated && r.bonded));
    assert_eq!(ring.refreshed(), BASELINE);

    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    assert!(ring.refreshed() > BASELINE);
}

/// Services the person owns never count: settling with them grows nothing,
/// and two outside owners are still too few.
#[test]
fn the_persons_own_services_never_grow_their_limit() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.t
        .set_service_owner_did(RING[0], ServiceTier::Curated, DID_TWO);
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    assert_eq!(ring.history()[0].owner_did.as_deref(), Some(DID_TWO));
    assert_eq!(ring.refreshed(), BASELINE);
}

#[test]
fn two_ring_services_and_a_dust_third_never_grow_a_limit() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    // Two services, 100 calls each per round, five rounds: 0.5 MEC each.
    ring.build([100, 100, 0], 5, 5);
    ring.t.advance(RAMP_SECS);
    assert_eq!(ring.refreshed(), BASELINE);
    // A third with dust volume: below 10% of the baseline, so still nothing.
    ring.build([0, 0, 19], 1, 5);
    ring.t.advance(RAMP_SECS);
    assert_eq!(ring.refreshed(), BASELINE);
    // Once the third reaches the minimum contribution, growth starts.
    ring.build([0, 0, 1], 1, 5);
    ring.t.advance(RAMP_SECS);
    assert!(ring.refreshed() > BASELINE);
}

#[test]
fn the_concentration_cap_bounds_a_dominant_counterparty() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    // One dominant service, two at the minimum contribution.
    ring.build([150, 20, 20], 6, 5);
    ring.t.advance(RAMP_SECS);
    let limit = ring.refreshed();
    // Weighted buckets after the ramp: 90M, 12M, 12M; contributions at 50%.
    let contributions = [45_000_000u128, 6_000_000, 6_000_000];
    let uncapped = BASELINE + contributions.iter().sum::<u128>();
    assert!(limit < uncapped, "the cap binds: {limit} < {uncapped}");
    // No counterparty contributes more than a quarter of the limit.
    let counted: u128 = contributions.iter().map(|c| (*c).min(limit / 4)).sum();
    assert!(limit <= BASELINE + counted);
    // Closed form with one counterparty at the cap: 4 * (baseline + tail) / 3.
    assert_eq!(limit, 4 * (BASELINE + 12_000_000) / 3);
}

#[test]
fn the_age_ramp_weighs_fresh_history_at_a_quarter() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 2, 5);
    let fresh = ring.refreshed();
    ring.t.advance(RAMP_SECS / 2);
    let half = ring.refreshed();
    ring.t.advance(RAMP_SECS);
    let aged = ring.refreshed();
    assert!(
        BASELINE < fresh && fresh < half && half < aged,
        "{fresh} {half} {aged}"
    );
    // Each bucket is 20M of on-time volume: a quarter of it weighs in at first.
    assert_eq!(fresh, BASELINE + 3 * (20_000_000 / 4 / 2));
    assert_eq!(aged, BASELINE + 3 * (20_000_000 / 2));
}

#[test]
fn late_or_uncurated_settlements_grow_nothing() {
    // Late: every settlement after the settlement window.
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 3, SETTLEMENT_WINDOW + 1);
    ring.t.advance(RAMP_SECS);
    assert_eq!(ring.refreshed(), BASELINE);
    assert!(ring.history().iter().all(|r| !r.on_time));

    // Uncurated: a permissionless third leaves two qualifying counterparties.
    let mut ring = Ring::new(
        [
            ServiceTier::Curated,
            ServiceTier::Curated,
            ServiceTier::Permissionless,
        ],
        5 * MEC,
    );
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    assert_eq!(ring.refreshed(), BASELINE);
}

#[test]
fn the_bond_cap_bounds_the_ring_and_a_default_then_blocks_it() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    let grown = ring.refreshed();
    assert!(grown > BASELINE);
    // The services shrink their Bonds: 0.1 MEC each, 0.285 MEC of cap.
    for service in RING {
        ring.set_bond(service, 10_000_000);
    }
    let cap = 3 * 10_000_000 * 95 / 100;
    assert!(cap < grown);
    let limit = ring.refreshed();
    assert_eq!(limit, cap);
    // At delivery the live bond cap applies even before a refresh.
    for service in RING {
        ring.set_bond(service, 5_000_000);
    }
    let live_cap = 3 * 5_000_000 * 95 / 100;
    assert_eq!(ring.t.headroom(DID_TWO).limit.u128(), live_cap);

    // The ring draws everything it can and walks away.
    let calls = (live_cap / PRICE) as u64;
    assert_eq!(
        ring.t.deliver(&ring.a, RING[0], calls + 1),
        RejectCode::LimitExceeded.as_u16()
    );
    ring.t.deliver_ok(&ring.a, RING[0], calls);
    let exposure = ring.t.headroom(DID_TWO).open.u128();
    let bonds: u128 = ring.bonds.iter().map(|(_, b)| b).sum();
    assert!(
        exposure < bonds,
        "unpaid exposure {exposure} stays under the Bonds {bonds}"
    );
    ring.t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = ring.t.chain.account("keeper");
    let seq = ring.t.tab(DID_TWO, RING[0]).last_seq;
    ring.t.ok(
        &keeper,
        ExecuteMsg::MarkDelinquent {
            did: DID_TWO.into(),
            service_id: RING[0].into(),
            denom: UMEC.into(),
            seq,
        },
    );
    // Every agent of the person, old or new, is now refused everywhere.
    let owner = ring.t.owner_two();
    let fresh = agent("a fresh key for the same person");
    ring.t.add_agent(&owner, &fresh, MEC);
    ring.t.authorise(&fresh, RING[1], MEC);
    for (a, service) in [(&ring.a, RING[1]), (&fresh, RING[1]), (&ring.a, RING[2])] {
        let nonce = ring.t.next_nonce(a, service);
        let item = ring.t.item(a, service, 1, PRICE, nonce);
        let operator = ring.t.operators[service].clone();
        let (_, result) = ring.t.record_as(&operator, vec![item]);
        assert_eq!(
            result.rejected[0].code,
            RejectCode::PersonDelinquent.as_u16()
        );
    }
    ring.t.check_invariants();
}

/// A person and the services they control can take from the cover pool at
/// most what the person was allowed to owe: each service claims its tab's
/// overdue deliveries (at most the tier-two baseline per tab), the sum never
/// passes the person's open total, which the limit bounded, no Bond is taken,
/// and the person stays delinquent, every agent blocked, until they pay the
/// pool back. `claim_cover` pays only curated services, so the ring needs
/// curation's listing; with no history this is the baseline per ME ID.
#[test]
fn a_ring_takes_from_the_cover_pool_at_most_what_the_person_could_owe() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let team = t.chain.account("team");
    t.chain.fund(&team, 10 * MEC, UMEC);
    t.ok_with(&team, ExecuteMsg::FundCover {}, &umec(10 * MEC));
    // The whole limit (the baseline, with no history), split over two tabs.
    let half = (BASELINE / PRICE / 2) as u64;
    let seq_a = t.deliver_ok(&a, SERVICE, half);
    let seq_b = t.deliver_ok(&a, SERVICE_B, half);
    assert_eq!(t.headroom(DID_TWO).headroom.u128(), 0);
    assert_eq!(
        t.deliver(&a, SERVICE, 1),
        RejectCode::LimitExceeded.as_u16()
    );
    let open = t.headroom(DID_TWO).open.u128();
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    for (service, seq) in [(SERVICE, seq_a), (SERVICE_B, seq_b)] {
        t.ok(
            &keeper,
            ExecuteMsg::MarkDelinquent {
                did: DID_TWO.into(),
                service_id: service.into(),
                denom: UMEC.into(),
                seq,
            },
        );
        let operator = t.operators[service].clone();
        t.ok(
            &operator,
            ExecuteMsg::ClaimCover {
                did: DID_TWO.into(),
                service_id: service.into(),
                denom: UMEC.into(),
            },
        );
        assert!(t.tab(DID_TWO, service).covered.u128() <= BASELINE);
    }
    let taken = 10 * MEC - t.cover_pool(UMEC);
    assert_eq!(taken, open, "the pool paid exactly what the person owes");
    assert!(taken <= BASELINE);
    assert_eq!(
        t.deliver(&a, SERVICE, 1),
        RejectCode::PersonDelinquent.as_u16()
    );
    t.check_invariants();
}

// ------------------------------------------------------------------ records from before 0.6.0

/// Rewrites every stored history record as tab-book 0.5.0 stored it, with no
/// service owner.
fn strip_owners(t: &mut Book) {
    let book = t.book.clone();
    let mut storage = t.chain.app.contract_storage_mut(&book);
    let records: Vec<(u32, SettlementRecord)> = tab_book::state::HISTORY
        .prefix((DID_TWO, UMEC))
        .range(&*storage, None, None, cosmwasm_std::Order::Ascending)
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(!records.is_empty());
    for (index, record) in records {
        let json = String::from_utf8(cosmwasm_std::to_json_vec(&record).unwrap()).unwrap();
        let owner = record.owner_did.expect("written with an owner");
        let old = json.replace(&format!(",\"owner_did\":\"{owner}\""), "");
        assert_ne!(old, json, "the 0.6.0 field was there to remove");
        let key = tab_book::state::HISTORY.key((DID_TWO, UMEC, index));
        storage.set(&key, old.as_bytes());
    }
}

/// A record written before 0.6.0 names no owner: the book reads it from the
/// registry when it computes, so the old history counts under its owners.
#[test]
fn records_from_before_0_6_0_count_under_the_owner_the_registry_names() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    let grown = ring.refreshed();
    assert!(grown > BASELINE);
    strip_owners(&mut ring.t);
    assert!(ring.history().iter().all(|r| r.owner_did.is_none()));
    assert_eq!(ring.t.credit_limit(DID_TWO).computed.u128(), grown);
    // The owners come from the registry: two services of one owner leave two.
    ring.t
        .set_service_owner_did(RING[1], ServiceTier::Curated, &service_owner_did(RING[0]));
    assert_eq!(ring.t.credit_limit(DID_TWO).computed.u128(), BASELINE);
}

/// A recomputation inside an execute stores the owner it reads from the
/// registry on each record from before 0.6.0, so it reads it only once: after
/// a refresh, a settlement or a delivery that recomputes the limit, each such
/// record names its owner again, exactly as 0.6.0 writes it, and the full
/// computation then works with the registry's `billing` failing for every
/// service. A query stores nothing.
#[test]
fn a_recomputation_in_an_execute_stores_the_owners_of_records_from_before_0_6_0() {
    for path in ["refresh_limit", "settle", "record_deliveries", "query"] {
        let mut ring = Ring::new(CURATED, 5 * MEC);
        ring.build([100, 100, 100], 3, 5);
        ring.t.advance(RAMP_SECS);
        let grown = ring.refreshed();
        let written = ring.history();
        strip_owners(&mut ring.t);
        match path {
            "refresh_limit" => {
                let keeper = ring.t.chain.account("keeper");
                ring.t.ok(
                    &keeper,
                    ExecuteMsg::RefreshLimit {
                        did: DID_TWO.into(),
                        denom: UMEC.into(),
                    },
                );
                let cache = ring.t.credit_limit(DID_TWO).cached.unwrap();
                assert_eq!(cache.value.u128(), grown);
            }
            "settle" => ring.round(RING[1], 10, 5),
            "record_deliveries" => {
                // A cache computed by the earlier rule never holds, so the
                // next delivery recomputes the limit.
                let book = ring.t.book.clone();
                let mut storage = ring.t.chain.app.contract_storage_mut(&book);
                let mut cache = tab_book::state::LIMIT_CACHE
                    .load(&*storage, (DID_TWO, UMEC))
                    .unwrap();
                cache.by_owner = false;
                tab_book::state::LIMIT_CACHE
                    .save(&mut *storage, (DID_TWO, UMEC), &cache)
                    .unwrap();
                drop(storage);
                ring.t.deliver_ok(&ring.a, RING[1], 1);
                let cache = ring.t.credit_limit(DID_TWO).cached.unwrap();
                assert!(cache.by_owner, "the delivery recomputed the limit");
            }
            _ => assert_eq!(ring.t.credit_limit(DID_TWO).computed.u128(), grown),
        }
        let now = ring.history();
        if path == "query" {
            assert!(now.iter().all(|r| r.owner_did.is_none()), "a query stored");
            continue;
        }
        assert_eq!(now[..written.len()], written[..], "{path}");
        for service in RING {
            ring.t.control_registry(RegistryControl::FailBilling {
                service_id: service.into(),
                fail: true,
            });
        }
        assert_eq!(
            ring.t.credit_limit(DID_TWO).computed.u128(),
            ring.expected(),
            "{path}"
        );
    }
}

/// A cache written before 0.6.0 counted services, so it never holds: the
/// next delivery or headroom read recomputes it by owner.
#[test]
fn a_cache_from_before_0_6_0_is_recomputed() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.refreshed();
    let inflated = 3 * BASELINE;
    let mut cache = ring.t.credit_limit(DID_TWO).cached.unwrap();
    cache.value = Uint128::new(inflated);
    let book = ring.t.book.clone();
    for by_owner in [true, false] {
        cache.by_owner = by_owner;
        let mut storage = ring.t.chain.app.contract_storage_mut(&book);
        tab_book::state::LIMIT_CACHE
            .save(&mut *storage, (DID_TWO, UMEC), &cache)
            .unwrap();
        drop(storage);
        let expected = if by_owner { inflated } else { BASELINE };
        assert_eq!(ring.t.headroom(DID_TWO).limit.u128(), expected);
    }
    // A cache from 0.5.0 has no `by_owner` field at all, and reads as false.
    let json = String::from_utf8(cosmwasm_std::to_json_vec(&cache).unwrap()).unwrap();
    let old = json.replace(",\"by_owner\":false", "");
    assert_ne!(old, json);
    let mut storage = ring.t.chain.app.contract_storage_mut(&book);
    let key = tab_book::state::LIMIT_CACHE.key((DID_TWO, UMEC));
    storage.set(&key, old.as_bytes());
    drop(storage);
    assert!(!ring.t.credit_limit(DID_TWO).cached.unwrap().by_owner);
    assert_eq!(ring.t.headroom(DID_TWO).limit.u128(), BASELINE);
}

/// A registry read for an old record that fails never stops a settlement:
/// the old cache is kept.
#[test]
fn a_failing_registry_read_for_an_old_record_never_fails_settlement() {
    let mut ring = Ring::new(CURATED, 5 * MEC);
    ring.build([100, 100, 100], 3, 5);
    ring.t.advance(RAMP_SECS);
    let grown = ring.refreshed();
    strip_owners(&mut ring.t);
    ring.t.control_registry(RegistryControl::FailBilling {
        service_id: RING[0].into(),
        fail: true,
    });
    let cache = |t: &Book| {
        let storage = t.chain.app.contract_storage(&t.book);
        tab_book::state::LIMIT_CACHE
            .load(&*storage, (DID_TWO, UMEC))
            .unwrap()
    };
    let before = cache(&ring.t);
    // The full recomputation now fails: the registry cannot name the owner.
    assert!(ring
        .t
        .chain
        .app
        .wrap()
        .query_wasm_smart::<tab_types::book::CreditLimitResponse>(
            &ring.t.book,
            &QueryMsg::CreditLimit {
                did: DID_TWO.into(),
                denom: UMEC.into(),
            },
        )
        .is_err());
    // Settling with another ring service still works.
    let seq = ring.t.deliver_ok(&ring.a, RING[1], 10);
    let due = ring.t.due(DID_TWO, RING[1], seq).due.u128();
    let owner = ring.t.owner_two();
    let (res, _) = ring.t.settle(&owner, DID_TWO, RING[1], seq, due);
    assert!(res
        .events
        .iter()
        .all(|e| e.ty != format!("wasm-{}", tab_types::events::kind::LIMIT_REFRESHED)));
    assert_eq!(cache(&ring.t), before);
    assert_eq!(before.value.u128(), grown);
}
