//! A collusion ring: one person and services whose owners agree with them,
//! settling with each other to manufacture credit. Credit counts service
//! owners, so services run by the same hands count once (the first test), and
//! the rest of the ring has an owner of its own per service, each with a
//! verified ME ID. Every bound holds on the deployed contracts, and at every
//! point the book's limit equals what `tab_limit::credit_limit` computes from
//! the published history and Bonds.

use tab_testing::{MEC, UMEC};
use tab_tests_integration::*;

const PRICE: u128 = 1_000_000;
const TOOL: &str = "ring.call";

struct Ring {
    world: World,
    agent: Agent,
    services: Vec<String>,
}

/// The colluding person (owner A, level 2) with one agent, and `n` ring
/// services, each run by a colluding owner of its own (`ring_owner(i)`),
/// each bonded with `bond`, curated or not.
fn ring(n: usize, bond: u128, curated: bool) -> Ring {
    ring_owned_by(n, bond, curated, ring_owner)
}

/// The ME ID of the colluding owner of ring service `i`.
fn ring_owner(i: usize) -> String {
    format!("26121300002{i:02}")
}

/// `ring`, with ring service `i` owned by `owner_of(i)`.
fn ring_owned_by(n: usize, bond: u128, curated: bool, owner_of: fn(usize) -> String) -> Ring {
    let mut world = World::deploy();
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("ring agent");
    world.add_agent(&owner, DID_A, &a, 1_000 * MEC);
    let services: Vec<String> = (1..=n).map(|i| format!("ring.service-{i}")).collect();
    for (i, service_id) in services.iter().enumerate() {
        world.register_service_owned_by(&owner_of(i + 1), service_id, TOOL, PRICE, bond);
        if curated {
            world.make_curated(service_id);
        }
        world.authorise(&a, service_id, 1_000 * MEC);
    }
    Ring {
        world,
        agent: a,
        services,
    }
}

impl Ring {
    /// `units` calls with `service`, then an on-time settlement five seconds later.
    fn settle_on_time(&mut self, service: usize, units: u64) {
        let service_id = self.services[service].clone();
        self.world.deliver_ok(&self.agent, &service_id, units);
        self.world.advance(5);
        let owner = self.world.chain.people.level_two.clone();
        let result = self.world.settle_all(&owner, DID_A, &service_id);
        assert!(result.settlements[0].on_time);
    }

    fn limit(&self) -> u128 {
        self.world.checked_limit(DID_A)
    }

    /// Lets every record reach full weight (30 ramp steps).
    fn age_fully(&mut self) {
        self.world.advance(RAMP_SECS);
    }
}

/// Four curated services under one owner, bonded at the minimum, with every
/// settlement on time and fully aged: one counterparty, so no growth at all.
/// The same history with three owners grows.
#[test]
fn four_services_of_one_owner_grow_nothing_and_three_owners_do() {
    let mut ring = ring_owned_by(4, MIN_BOND, true, |_| "2612130000299".to_string());
    for _ in 0..3 {
        for service in 0..4 {
            ring.settle_on_time(service, 10);
        }
    }
    ring.age_fully();
    let history = ring.world.history(DID_A);
    assert!(history.iter().all(|r| r.curated && r.bonded && r.on_time));
    assert!(history
        .iter()
        .all(|r| r.owner_did.as_deref() == Some("2612130000299")));
    assert_eq!(ring.limit(), BASELINE, "one owner is one counterparty");

    // Three real owners: the first two services share one, the others have their own.
    let mut ring = ring_owned_by(4, MIN_BOND, true, |i| ring_owner(i.max(2)));
    for _ in 0..3 {
        for service in 0..4 {
            ring.settle_on_time(service, 10);
        }
    }
    ring.age_fully();
    assert!(ring.limit() > BASELINE, "three owners grow the limit");
}

/// Services the person owns never count, however many they run.
#[test]
fn the_persons_own_services_never_grow_their_credit() {
    let mut ring = ring_owned_by(4, MIN_BOND, true, |_| DID_A.to_string());
    for _ in 0..3 {
        for service in 0..4 {
            ring.settle_on_time(service, 10);
        }
    }
    ring.age_fully();
    assert_eq!(ring.limit(), BASELINE);
}

#[test]
fn a_two_party_ring_with_a_dust_third_never_grows() {
    let mut ring = ring(3, 10 * MEC, true);
    for _ in 0..4 {
        ring.settle_on_time(0, 10);
        ring.settle_on_time(1, 10);
    }
    // The third counterparty only ever sees dust: 1,000,000 weighs at most
    // 1,000,000, below the 2,000,000 each of three must reach.
    ring.settle_on_time(2, 1);
    assert_eq!(ring.limit(), BASELINE);
    ring.age_fully();
    assert_eq!(
        ring.limit(),
        BASELINE,
        "two real counterparties are not enough"
    );
    // Once the third reaches the minimum, growth starts.
    ring.settle_on_time(2, 1);
    ring.age_fully();
    assert!(ring.limit() > BASELINE);
}

#[test]
fn permissionless_services_never_grow_credit() {
    let mut ring = ring(3, 10 * MEC, false);
    for _ in 0..3 {
        for service in 0..3 {
            ring.settle_on_time(service, 6);
        }
    }
    ring.age_fully();
    assert_eq!(ring.limit(), BASELINE);
    assert!(ring.world.history(DID_A).iter().all(|r| !r.curated));
}

#[test]
fn late_settlements_never_count() {
    let mut ring = ring(3, 10 * MEC, true);
    let owner = ring.world.chain.people.level_two.clone();
    for service in 0..3 {
        let service_id = ring.services[service].clone();
        ring.world.deliver_ok(&ring.agent, &service_id, 6);
        ring.world.advance(SETTLEMENT_WINDOW + 1);
        let result = ring.world.settle_all(&owner, DID_A, &service_id);
        assert!(!result.settlements[0].on_time);
    }
    ring.age_fully();
    assert_eq!(ring.limit(), BASELINE);
}

#[test]
fn the_bond_cap_binds_below_the_baseline_and_above_it() {
    // Three Bonds of 0.06 MEC: 95% of 0.18 MEC is below the 0.2 MEC baseline,
    // and each is below the minimum Bond, so nothing settled now counts.
    let mut ring = ring(3, 6_000_000, true);
    let cap = 18_000_000 * 95 / 100;
    assert_eq!(ring.limit(), cap);
    assert_eq!(ring.world.headroom(DID_A).limit.u128(), cap);
    assert_eq!(
        ring.world
            .deliver(&ring.agent, &ring.services[0].clone(), 18),
        20
    );
    for service in 0..3 {
        ring.settle_on_time(service, 8);
    }
    ring.age_fully();
    assert_eq!(
        ring.limit(),
        cap,
        "history cannot lift a limit past the Bonds"
    );
    assert!(
        ring.world.history(DID_A).iter().all(|r| !r.bonded),
        "settled under the minimum Bond, so never bonded"
    );
    // More Bond lifts the cap to the baseline, but the history settled under
    // the minimum Bond never counts; history settled now does.
    for service in ring.services.clone() {
        let owner = ring.world.services[&service].owner.clone();
        ring.world.chain.fund(&owner, 10 * MEC, UMEC);
        ring.world.deposit_bond(&owner, &service, 10 * MEC);
    }
    assert_eq!(ring.limit(), BASELINE);
    for service in 0..3 {
        ring.settle_on_time(service, 8);
    }
    ring.age_fully();
    assert_eq!(ring.limit(), BASELINE + 12_000_000);
    // A withdrawal request keeps counting toward credit for the bond's credit
    // grace, then its amount leaves the limit.
    let bond = ring.world.bond.clone();
    for service in ring.services.clone() {
        let owner = ring.world.services[&service].owner.clone();
        ring.world.ok(
            &owner,
            &bond,
            &tab_types::bond::ExecuteMsg::RequestWithdraw {
                service_id: service,
                denom: "umec".into(),
                amount: cosmwasm_std::Uint128::new(10 * MEC),
            },
            &[],
        );
    }
    assert_eq!(ring.limit(), BASELINE + 12_000_000);
    ring.world.advance(CREDIT_GRACE - 1);
    assert_eq!(ring.limit(), BASELINE + 12_000_000);
    ring.world.advance(1);
    assert_eq!(ring.limit(), cap);
}

#[test]
fn one_dominant_counterparty_is_capped_at_a_quarter() {
    let mut ring = ring(3, 100 * MEC, true);
    // 20,000,000 with the first, 2,000,000 with each of the others.
    ring.settle_on_time(0, 10);
    ring.settle_on_time(0, 10);
    ring.settle_on_time(1, 2);
    ring.settle_on_time(2, 2);
    ring.age_fully();
    // Contributions at full weight: 10,000,000 and 1,000,000 twice.
    // Uncapped: 20,000,000 + 12,000,000. The first is capped at a quarter of
    // the limit: L = 4 * (20,000,000 + 2,000,000) / 3.
    let capped = 4 * (BASELINE + 2_000_000) / 3;
    assert!(capped < BASELINE + 12_000_000);
    assert_eq!(ring.limit(), capped);
}

#[test]
fn fresh_history_counts_a_quarter_and_ramps_to_full_weight() {
    let mut ring = ring(3, 100 * MEC, true);
    for service in 0..3 {
        ring.settle_on_time(service, 8);
    }
    // Contributions in growth are half the weighted volume.
    let growth = |weight_bps: u128| 3 * (8_000_000 * weight_bps / 10_000) / 2;
    assert_eq!(ring.limit(), BASELINE + growth(2_500));
    ring.world.advance(15 * RAMP_STEP);
    assert_eq!(ring.limit(), BASELINE + growth(6_250));
    ring.world.advance(15 * RAMP_STEP);
    assert_eq!(ring.limit(), BASELINE + growth(10_000));
}

#[test]
fn the_ceiling_binds_however_much_the_ring_settles() {
    let mut ring = ring(8, 100 * MEC, true);
    let owner = ring.world.chain.people.level_two.clone();
    let mut last = ring.limit();
    let mut cycles = 0;
    while last < CEILING {
        cycles += 1;
        assert!(cycles <= 40, "the limit stopped growing at {last}");
        let headroom = ring.world.headroom(DID_A).headroom.u128();
        let units = (headroom / PRICE / 8) as u64;
        for service in ring.services.clone() {
            ring.world.deliver_ok(&ring.agent, &service, units);
        }
        // One more call does not fit: the limit is binding.
        let extra = ring.world.headroom(DID_A).headroom.u128();
        assert!(extra < 8 * PRICE);
        ring.world.advance(5);
        for service in ring.services.clone() {
            ring.world.settle_all(&owner, DID_A, &service);
        }
        ring.age_fully();
        ring.world.refresh_limit(DID_A);
        let limit = ring.limit();
        assert!(limit >= last, "a settlement never lowers the limit");
        assert!(limit <= CEILING);
        assert_eq!(ring.world.headroom(DID_A).limit.u128(), limit);
        last = limit;
    }
    assert_eq!(last, CEILING);
    // More history changes nothing.
    ring.settle_on_time(0, 50);
    ring.age_fully();
    assert_eq!(ring.limit(), CEILING);
}

/// Washes trades with every ring service, as many units as the headroom
/// allows, settling each on time five seconds later.
fn wash_trade(ring: &mut Ring, cycles: usize) {
    let owner = ring.world.chain.people.level_two.clone();
    let n = ring.services.len() as u128;
    for _ in 0..cycles {
        let headroom = ring.world.headroom(DID_A).headroom.u128();
        let units = (headroom / PRICE / n) as u64;
        if units == 0 {
            break;
        }
        for service in ring.services.clone() {
            ring.world.deliver_ok(&ring.agent, &service, units);
        }
        ring.world.advance(5);
        for service in ring.services.clone() {
            ring.world.settle_all(&owner, DID_A, &service);
        }
    }
}

/// The ring's person also authorises one large honest service, whose Bond
/// joins the Bond cap, which sums every counterparty's free Bond.
fn with_honest_service(ring: &mut Ring) {
    ring.world
        .register_service("honest.large", TOOL, PRICE, 100 * MEC);
    ring.world.make_curated("honest.large");
    ring.world
        .authorise(&ring.agent, "honest.large", 1_000 * MEC);
}

#[test]
fn a_ring_with_dust_bonds_never_grows_on_an_honest_services_bond() {
    // Four curated ring services with one base unit of Bond each, beside one
    // large honest service: a record counts as bonded only when its service
    // holds the minimum Bond, and each counterparty adds at most its own Bond.
    let mut ring = ring(4, 1, true);
    with_honest_service(&mut ring);
    assert_eq!(ring.limit(), BASELINE, "the baseline, on the honest Bond");

    wash_trade(&mut ring, 12);
    ring.age_fully();
    assert!(ring.world.history(DID_A).iter().all(|r| !r.bonded));
    assert_eq!(ring.limit(), BASELINE, "dust Bonds vouch for nothing");
    // All the ring can spend at the honest service is the baseline.
    assert_eq!(ring.world.headroom(DID_A).headroom.u128(), BASELINE);
    ring.world
        .deliver_ok(&ring.agent, "honest.large", (BASELINE / PRICE) as u64);
    assert_eq!(ring.world.deliver(&ring.agent, "honest.large", 1), 20);
}

#[test]
fn a_ring_grows_at_most_by_its_own_bonds_and_loses_it_when_they_leave() {
    // Four ring services each at exactly the minimum Bond: their records count
    // as bonded, and the limit grows on them.
    let mut ring = ring(4, MIN_BOND, true);
    with_honest_service(&mut ring);
    wash_trade(&mut ring, 12);
    let grown = ring.limit();
    assert!(grown > 2 * BASELINE, "grew to {grown}");
    assert!(grown <= CEILING, "grew to {grown}");
    assert!(
        ring.world.history(DID_A).iter().all(|r| r.bonded),
        "settled at the minimum Bond, so bonded"
    );
    // Cache the grown limit, then the ring asks for all but one base unit of
    // each Bond back: the Bond still counts during the bond's credit grace,
    // and when the grace ends the growth falls with it.
    ring.world.refresh_limit(DID_A);
    let bond = ring.world.bond.clone();
    for service in ring.services.clone() {
        let owner = ring.world.services[&service].owner.clone();
        ring.world.ok(
            &owner,
            &bond,
            &tab_types::bond::ExecuteMsg::RequestWithdraw {
                service_id: service,
                denom: "umec".into(),
                amount: cosmwasm_std::Uint128::new(MIN_BOND - 1),
            },
            &[],
        );
    }
    assert_eq!(ring.limit(), grown);
    assert_eq!(ring.world.headroom(DID_A).limit.u128(), grown);
    ring.world.advance(CREDIT_GRACE);
    // With no refresh, the cached limit no longer holds: metering and the
    // headroom query recompute it, and each ring service now adds one unit.
    assert_eq!(ring.limit(), BASELINE + 4);
    assert_eq!(ring.world.headroom(DID_A).limit.u128(), BASELINE + 4);
    let spend = ((BASELINE + 4) / PRICE) as u64;
    ring.world.deliver_ok(&ring.agent, "honest.large", spend);
    assert_eq!(
        ring.world.deliver(&ring.agent, "honest.large", 1),
        20,
        "the honest service's Bond lends the ring nothing"
    );
}
