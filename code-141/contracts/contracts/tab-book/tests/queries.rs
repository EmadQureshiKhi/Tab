//! Every query in the interface, its pagination and its failures.

mod common;

use common::*;
use cosmwasm_std::Uint128;
use me_id::Tier;
use tab_testing::{DidRecord, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, UMEC};
use tab_types::book::{
    AgentsResponse, AuthorisationsResponse, CreditLimitResponse, DelegatesResponse,
    HistoryResponse, NonceResponse, OwnerResponse, QueryMsg, ServiceStatsResponse, TabKey,
    TabsResponse,
};
use tab_types::registry::ServiceTier;

#[test]
fn owner_and_owner_by_address() {
    let mut t = Book::new();
    let owner = t.owner_two();
    assert!(t
        .query_err(&QueryMsg::Owner {
            did: DID_TWO.into()
        })
        .contains("no owner is registered for DID"));
    t.register(&owner);
    let by_address: OwnerResponse = t.query(&QueryMsg::OwnerByAddress {
        address: owner.to_string(),
    });
    assert_eq!(by_address.owner, t.owner(DID_TWO));
    assert_eq!(by_address.owner.did, DID_TWO);
    let stranger = t.chain.account("stranger");
    assert!(t
        .query_err(&QueryMsg::OwnerByAddress {
            address: stranger.to_string()
        })
        .contains("not a registered owner"));
    assert!(!t
        .query_err(&QueryMsg::OwnerByAddress {
            address: "me1invalid".into()
        })
        .is_empty());
}

#[test]
fn agents_page_by_address_and_show_spending() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let b = agent("agent b");
    let c = agent("agent c");
    t.add_agent(&owner, &b, MEC);
    t.add_agent(&owner, &c, MEC);
    t.deliver_ok(&a, SERVICE, 4);
    let mut expected = [a.addr.clone(), b.addr.clone(), c.addr.clone()];
    expected.sort();

    let page: AgentsResponse = t.query(&QueryMsg::Agents {
        did: DID_TWO.into(),
        start_after: None,
        limit: Some(2),
    });
    let first: Vec<_> = page.agents.iter().map(|x| x.address.clone()).collect();
    assert_eq!(first, expected[..2]);
    let page: AgentsResponse = t.query(&QueryMsg::Agents {
        did: DID_TWO.into(),
        start_after: Some(first[1].to_string()),
        limit: Some(2),
    });
    assert_eq!(page.agents.len(), 1);
    assert_eq!(page.agents[0].address, expected[2]);

    let info = t.agent_info(&a.addr);
    assert_eq!(info.caps[0].spent.u128(), 4 * PRICE);
    assert_eq!(info.label, "research bot");
    // Another person's list is separate; an unknown agent fails.
    let none: AgentsResponse = t.query(&QueryMsg::Agents {
        did: DID_TWO_B.into(),
        start_after: None,
        limit: None,
    });
    assert!(none.agents.is_empty());
    let ghost = agent("ghost");
    assert!(t
        .query_err(&QueryMsg::Agent {
            agent: ghost.addr.to_string()
        })
        .contains("is not an agent"));
}

#[test]
fn authorisations_delegates_and_nonces() {
    let (mut t, a) = Book::ready();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.add_service("tab.demo.c", ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, 7);
    t.authorise(&a, "tab.demo.c", 8);
    let page: AuthorisationsResponse = t.query(&QueryMsg::Authorisations {
        agent: a.addr.to_string(),
        start_after: None,
        limit: Some(2),
    });
    let ids: Vec<_> = page
        .authorisations
        .iter()
        .map(|x| x.service_id.as_str())
        .collect();
    assert_eq!(ids, vec![SERVICE, SERVICE_B]);
    let page: AuthorisationsResponse = t.query(&QueryMsg::Authorisations {
        agent: a.addr.to_string(),
        start_after: Some(TabKey {
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
        }),
        limit: None,
    });
    assert_eq!(page.authorisations.len(), 1);
    assert_eq!(page.authorisations[0].service_id, "tab.demo.c");
    assert_eq!(page.authorisations[0].max.u128(), 8);
    assert_eq!(page.authorisations[0].agent, a.addr);

    let empty: DelegatesResponse = t.query(&QueryMsg::Delegates {
        agent: a.addr.to_string(),
    });
    assert_eq!(empty.agent, a.addr);
    assert!(empty.delegates.is_empty());

    let nonce: NonceResponse = t.query(&QueryMsg::Nonce {
        agent: a.addr.to_string(),
        service_id: SERVICE.into(),
    });
    assert_eq!(nonce.nonce, 0);
    t.deliver_ok(&a, SERVICE, 1);
    let nonce: NonceResponse = t.query(&QueryMsg::Nonce {
        agent: a.addr.to_string(),
        service_id: SERVICE.into(),
    });
    assert_eq!(nonce.nonce, 1);
}

#[test]
fn tabs_and_deliveries_page_in_order() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.authorise(&a, SERVICE_B, MEC);
    for _ in 0..5 {
        t.deliver_ok(&a, SERVICE, 1);
    }
    t.deliver_ok(&a, SERVICE_B, 2);
    t.settle(&owner, DID_TWO, SERVICE, 2, 2 * PRICE);

    let tabs: TabsResponse = t.query(&QueryMsg::Tabs {
        did: DID_TWO.into(),
        start_after: None,
        limit: Some(1),
    });
    assert_eq!(tabs.tabs.len(), 1);
    assert_eq!(tabs.tabs[0].service_id, SERVICE);
    let rest: TabsResponse = t.query(&QueryMsg::Tabs {
        did: DID_TWO.into(),
        start_after: Some(TabKey {
            service_id: SERVICE.into(),
            denom: UMEC.into(),
        }),
        limit: None,
    });
    assert_eq!(rest.tabs.len(), 1);
    assert_eq!(rest.tabs[0].service_id, SERVICE_B);
    assert_eq!(rest.tabs[0].open.u128(), 2 * PRICE);

    let tab = t.tab(DID_TWO, SERVICE);
    assert_eq!(tab.did, DID_TWO);
    assert_eq!((tab.last_seq, tab.settled_seq, tab.financed_seq), (5, 2, 0));
    assert_eq!(tab.delinquent_seq, None);

    let page: tab_types::book::DeliveriesResponse = t.query(&QueryMsg::Deliveries {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: UMEC.into(),
        start_after: Some(1),
        limit: Some(2),
    });
    let seqs: Vec<(u64, bool)> = page.deliveries.iter().map(|d| (d.seq, d.settled)).collect();
    assert_eq!(seqs, vec![(2, true), (3, false)]);
    assert!(t
        .query_err(&QueryMsg::Deliveries {
            did: DID_TWO.into(),
            service_id: "tab.none".into(),
            denom: UMEC.into(),
            start_after: None,
            limit: None
        })
        .contains("no tab"));
}

#[test]
fn due_matches_what_settle_charges() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    for units in [1, 2, 3] {
        t.deliver_ok(&a, SERVICE, units);
    }
    let due = t.due(DID_TWO, SERVICE, 2);
    assert_eq!((due.from_seq, due.through_seq), (1, 2));
    assert_eq!(
        (due.total.u128(), due.prepaid.u128(), due.disputed.u128()),
        (3 * PRICE, 0, 0)
    );
    assert_eq!((due.due.u128(), due.financed.u128()), (3 * PRICE, 0));
    let (_, result) = t.settle(&owner, DID_TWO, SERVICE, 2, due.due.u128());
    assert_eq!(result.settlements[0].due, due.due);
    for bad in [2, 4] {
        assert!(t
            .query_err(&QueryMsg::Due {
                did: DID_TWO.into(),
                service_id: SERVICE.into(),
                denom: UMEC.into(),
                through_seq: bad
            })
            .contains("through_seq"));
    }
}

#[test]
fn credit_limit_is_a_full_recomputation_with_a_live_read() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let before: CreditLimitResponse = t.credit_limit(DID_TWO);
    assert_eq!(before.tier, Tier::Credit);
    assert_eq!(before.computed.u128(), BASELINE);
    assert_eq!(before.effective.u128(), BASELINE);
    assert!(!before.delinquent);
    assert!(before.cached.is_none());
    t.deliver_ok(&a, SERVICE, 1);
    let after = t.credit_limit(DID_TWO);
    let cached = after.cached.unwrap();
    assert_eq!((cached.tier, cached.value.u128()), (Tier::Credit, BASELINE));
    // The live bond cap applies on top of the computation.
    t.set_free(SERVICE, UMEC, 1_000);
    let capped = t.credit_limit(DID_TWO);
    assert_eq!(capped.computed.u128(), 950);
    assert_eq!(capped.effective.u128(), 950);
    // The tier comes from the live read.
    t.chain.dids.set_level(&owner, 1);
    let one_ = t.credit_limit(DID_TWO);
    assert_eq!(
        (one_.tier, one_.computed.u128(), one_.effective.u128()),
        (Tier::Verified, 0, 0)
    );
    t.chain.dids.not_found(&owner);
    assert_eq!(t.credit_limit(DID_TWO).tier, Tier::Refused);
    t.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    assert!(t
        .query_err(&QueryMsg::CreditLimit {
            did: DID_TWO.into(),
            denom: UMEC.into()
        })
        .contains("ME ID query failed"));
    assert!(t
        .query_err(&QueryMsg::CreditLimit {
            did: "404".into(),
            denom: UMEC.into()
        })
        .contains("no owner"));
    // A denom without credit terms gives nothing.
    t.chain
        .dids
        .found(&owner, DidRecord::active(DID_TWO, 2, HOME_REGION));
    let other: CreditLimitResponse = t.query(&QueryMsg::CreditLimit {
        did: DID_TWO.into(),
        denom: "uusdt".into(),
    });
    assert_eq!((other.computed.u128(), other.effective.u128()), (0, 0));
}

#[test]
fn headroom_is_what_the_next_delivery_sees() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 50);
    let h = t.headroom(DID_TWO);
    assert_eq!(h.limit.u128(), BASELINE);
    assert_eq!(h.open.u128(), 50 * PRICE);
    assert_eq!(h.headroom.u128(), BASELINE - 50 * PRICE);
    assert!(!h.delinquent);
    // The next delivery of exactly the headroom fits; one more call does not.
    let calls = (h.headroom.u128() / PRICE) as u64;
    assert_eq!(t.deliver(&a, SERVICE, calls + 1), 20);
    assert_eq!(t.deliver(&a, SERVICE, calls), 0);
    assert_eq!(t.headroom(DID_TWO).headroom, Uint128::zero());
    // A level-one person has no headroom, whatever is cached.
    t.chain.dids.set_level(&owner, 1);
    assert_eq!(t.headroom(DID_TWO).limit, Uint128::zero());
    // An unregistered person fails.
    assert!(t
        .query_err(&QueryMsg::Headroom {
            did: DID_TWO_B.into(),
            denom: UMEC.into()
        })
        .contains("no owner"));
}

#[test]
fn history_and_service_stats() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    let empty: HistoryResponse = t.history(DID_TWO);
    assert!(empty.records.is_empty());
    for n in 1..=3 {
        t.deliver_ok(&a, SERVICE, 1);
        t.settle(&owner, DID_TWO, SERVICE, n, PRICE);
    }
    let page: HistoryResponse = t.query(&QueryMsg::History {
        did: DID_TWO.into(),
        denom: UMEC.into(),
        start_after: Some(0),
        limit: Some(1),
    });
    assert_eq!(page.records.len(), 1);
    assert_eq!(page.records[0].index, 1);
    let stats: ServiceStatsResponse = t.query(&QueryMsg::ServiceStats {
        service_id: "tab.never".into(),
    });
    assert_eq!(
        (
            stats.lost_disputes,
            stats.upheld_disputes,
            stats.open_disputes
        ),
        (0, 0, 0)
    );
}
