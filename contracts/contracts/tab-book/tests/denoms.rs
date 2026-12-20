//! One person, one service, two denoms (MEC and USDT): separate tabs,
//! limits, escrow and disputes per denom, one batch paying both, and a
//! default in one denom blocking deliveries in the other.

mod common;

use common::doubles::RegistryControl;
use common::*;
use cosmwasm_std::{coin, HexBinary, Uint128};
use tab_limit::CreditTerms;
use tab_testing::{MEC, UMEC};
use tab_types::book::{AgentCap, DenomCredit, DueResponse, ExecuteMsg, QueryMsg, SettleItem};
use tab_types::codes::RejectCode;
use tab_types::registry::CollectionInfo;

/// USDT price of one call: 0.001 USDT (6 decimals).
const USDT_PRICE: u128 = 1_000;
const USDT_BASELINE: u128 = 500_000;

fn two_denoms() -> (Book, Agent) {
    let mut t = Book::with(|m| {
        m.credit.push(DenomCredit {
            denom: UUSDT.into(),
            tier_two: CreditTerms {
                baseline: Uint128::new(USDT_BASELINE),
                ceiling: Uint128::new(20_000_000),
            },
            min_counterparty_contribution: None,
            min_bond: Uint128::new(5_000_000),
        })
    });
    let collection = t.collection.clone();
    t.control_registry(RegistryControl::SetCollections {
        service_id: SERVICE.into(),
        collections: vec![
            CollectionInfo {
                denom: UMEC.into(),
                address: collection.clone(),
            },
            CollectionInfo {
                denom: UUSDT.into(),
                address: collection,
            },
        ],
    });
    t.set_price(SERVICE, TOOL, UUSDT, Some(USDT_PRICE));
    t.set_free(SERVICE, UUSDT, 100_000_000);
    let owner = t.owner_two();
    t.register(&owner);
    t.chain.fund(&owner, 1_000_000_000, UUSDT);
    let a = agent(AGENT_SEED);
    let expiry = t.now() + YEAR;
    t.ok(
        &owner,
        ExecuteMsg::AddAgent {
            signature: consent(&a.key, DID_TWO),
            agent: a.addr.to_string(),
            pubkey: a.pubkey.clone(),
            caps: vec![
                AgentCap {
                    denom: UMEC.into(),
                    max_spend: Uint128::new(100 * MEC),
                },
                AgentCap {
                    denom: UUSDT.into(),
                    max_spend: Uint128::new(100_000_000),
                },
            ],
            expiry,
            label: String::new(),
            services: None,
        },
    );
    for denom in DENOMS {
        t.ok(
            &a.addr,
            ExecuteMsg::Authorise {
                service_id: SERVICE.into(),
                denom: denom.into(),
                max: Uint128::new(100 * MEC),
                expiry,
            },
        );
    }
    (t, a)
}

/// Records one call in `denom`; nonces are per agent and service, across denoms.
fn deliver_in(t: &mut Book, a: &Agent, denom: &str) -> u16 {
    let nonce = t.next_nonce(a, SERVICE);
    let price = if denom == UUSDT { USDT_PRICE } else { PRICE };
    let item = t.item_in(a, SERVICE, denom, 1, price, nonce);
    let (_, result) = t.record(vec![item]);
    result.rejected.first().map(|r| r.code).unwrap_or(0)
}

fn due_in(t: &Book, denom: &str, through_seq: u64) -> DueResponse {
    t.query(&QueryMsg::Due {
        did: DID_TWO.into(),
        service_id: SERVICE.into(),
        denom: denom.into(),
        through_seq,
    })
}

fn open_in(t: &mut Book, denom: &str, seq: u64, amount: u128) {
    let owner = t.owner_two();
    t.ok_with(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: denom.into(),
            seq,
            reason_hash: HexBinary::from([5u8; 32]),
        },
        &[coin(amount, denom)],
    );
}

#[test]
fn tabs_in_two_denoms_keep_their_own_due_escrow_and_disputes() {
    let (mut t, a) = two_denoms();
    for _ in 0..5 {
        assert_eq!(deliver_in(&mut t, &a, UMEC), 0);
        assert_eq!(deliver_in(&mut t, &a, UUSDT), 0);
    }
    t.check_invariants();
    // A dispute in each denom, on different sequence numbers.
    open_in(&mut t, UMEC, 2, PRICE);
    open_in(&mut t, UUSDT, 3, USDT_PRICE);
    assert_eq!(t.escrow(UMEC), PRICE);
    assert_eq!(t.escrow(UUSDT), USDT_PRICE);
    t.check_invariants();
    // Each tab's due sees only its own dispute.
    let mec = due_in(&t, UMEC, 2);
    assert_eq!((mec.disputed.u128(), mec.due.u128()), (PRICE, PRICE));
    let usdt = due_in(&t, UUSDT, 2);
    assert_eq!((usdt.disputed.u128(), usdt.due.u128()), (0, 2 * USDT_PRICE));
    let usdt = due_in(&t, UUSDT, 5);
    assert_eq!(
        (usdt.disputed.u128(), usdt.due.u128()),
        (USDT_PRICE, 4 * USDT_PRICE)
    );

    // One batch pays both, one coin per denom.
    let keeper = t.chain.account("keeper");
    t.chain.fund(&keeper, MEC, UMEC);
    t.chain.fund(&keeper, MEC, UUSDT);
    let items: Vec<SettleItem> = DENOMS
        .iter()
        .map(|denom| SettleItem {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: denom.to_string(),
            through_seq: 5,
        })
        .collect();
    let collection = t.collection.clone();
    let before = t.chain.balance(&collection, UUSDT);
    let res = t.ok_with(
        &keeper,
        ExecuteMsg::SettleBatch { items },
        &[coin(4 * PRICE, UMEC), coin(4 * USDT_PRICE, UUSDT)],
    );
    // One limit refresh per denom.
    assert_eq!(events_of(&res, "tab_limit_refreshed").len(), 2);
    let fee = 4 * USDT_PRICE * u128::from(FEE_BPS) / 10_000;
    assert_eq!(
        t.chain.balance(&collection, UUSDT) - before,
        4 * USDT_PRICE - fee
    );
    // The disputes resolve in their own denoms.
    let operator = t.operator.clone();
    t.ok(
        &operator,
        ExecuteMsg::AcceptDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 2,
        },
    );
    t.ok(
        &operator,
        ExecuteMsg::ContestDispute {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UUSDT.into(),
            seq: 3,
            reason_hash: HexBinary::from([6u8; 32]),
        },
    );
    t.advance(ESCALATION_WINDOW + 1);
    t.ok(
        &keeper,
        ExecuteMsg::ResolveExpired {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UUSDT.into(),
            seq: 3,
        },
    );
    assert_eq!((t.escrow(UMEC), t.escrow(UUSDT)), (0, 0));
    t.check_invariants();
}

#[test]
fn limits_are_per_denom_and_a_default_in_one_blocks_the_other() {
    let (mut t, a) = two_denoms();
    // The USDT baseline is 500 calls; MEC's is 200.
    let usdt: tab_types::book::HeadroomResponse = t.query(&QueryMsg::Headroom {
        did: DID_TWO.into(),
        denom: UUSDT.into(),
    });
    assert_eq!(usdt.limit.u128(), USDT_BASELINE);
    assert_eq!(t.headroom(DID_TWO).limit.u128(), BASELINE);

    assert_eq!(deliver_in(&mut t, &a, UMEC), 0);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(
        &keeper,
        ExecuteMsg::MarkDelinquent {
            did: DID_TWO.into(),
            service_id: SERVICE.into(),
            denom: UMEC.into(),
            seq: 1,
        },
    );
    assert_eq!(
        deliver_in(&mut t, &a, UUSDT),
        RejectCode::PersonDelinquent.as_u16()
    );
    let usdt: tab_types::book::HeadroomResponse = t.query(&QueryMsg::Headroom {
        did: DID_TWO.into(),
        denom: UUSDT.into(),
    });
    assert!(usdt.delinquent);
    assert_eq!(usdt.limit, Uint128::zero());
    // Paying the MEC tab clears the person in every denom.
    let owner = t.owner_two();
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    assert_eq!(deliver_in(&mut t, &a, UUSDT), 0);
    t.check_invariants();
}
