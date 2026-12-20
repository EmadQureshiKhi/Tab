//! The whole end-to-end path on the deployed contracts, in the order a person
//! meets it, with every invariant checked after every step.

use cosmwasm_std::{coins, Addr, HexBinary, Uint128};
use tab_testing::{HOME_REGION, MEC, OTHER_REGION, UMEC};
use tab_tests_integration::*;
use tab_types::book::{DeliveryState, DisputeStatus, ExecuteMsg, SettleItem};
use tab_types::events::{key, kind};
use tab_types::rounds::{self, LineInput, LineState, RoundResponse, RoundStatus};

const BOND: u128 = MEC;
const AGENT_CAP: u128 = 10 * MEC;

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

/// The rejected item's code in a record response, checked against its one
/// `tab_delivery_rejected` event, or 0 when nothing was rejected.
fn reject_code(world: &mut World, a: &Agent, service_id: &str, units: u64) -> u16 {
    let item = world.item(a, service_id, units);
    let (res, result) = world.record(service_id, vec![item]);
    match result.rejected.first() {
        Some(r) => {
            let event = one(&res, kind::DELIVERY_REJECTED);
            assert_eq!(attr(event, key::CODE), r.code.to_string());
            r.code
        }
        None => 0,
    }
}

#[test]
fn the_end_to_end_path() {
    let mut world = World::deploy();
    world.register_demo_services(BOND);
    let anyone = world.account("keeper");
    world.chain.fund(&anyone, 10 * MEC, UMEC);

    // ---------------------------------------------------------- register
    // A wallet with no ME ID is refused; the level-2 owner registers.
    let no_id = world.chain.people.no_id.clone();
    let err = world.book_err(&no_id, ExecuteMsg::RegisterOwner { guardian: None }, &[]);
    assert!(
        matches!(err, tab_book::ContractError::NoMeId { .. }),
        "{err:?}"
    );
    let owner = world.chain.people.level_two.clone();
    let res = world.register_owner(&owner);
    assert_eq!(attr(one(&res, kind::OWNER_REGISTERED), key::DID), DID_A);

    // ---------------------------------------------------------- agents
    let research = agent("agent research");
    let writer = agent("agent writer");
    // The agent holds a little MEC of its own, for prepaying a call.
    world.chain.fund(&research.addr, MEC, UMEC);
    // A consent signed for another person is refused.
    let wrong = world.consent(&research, DID_B);
    let err = world.book_err(
        &owner,
        ExecuteMsg::AddAgent {
            agent: research.addr.to_string(),
            pubkey: research.pubkey.clone(),
            caps: vec![tab_types::book::AgentCap {
                denom: UMEC.into(),
                max_spend: Uint128::new(AGENT_CAP),
            }],
            expiry: world.now() + YEAR,
            label: "research bot".into(),
            signature: wrong,
            services: None,
        },
        &[],
    );
    assert_eq!(err, tab_book::ContractError::InvalidAgentSignature {});
    world.add_agent(&owner, DID_A, &research, AGENT_CAP);
    world.add_agent(&owner, DID_A, &writer, AGENT_CAP);
    for (service_id, _, _) in DEMO {
        world.authorise(&research, service_id, AGENT_CAP);
    }
    world.authorise(&writer, SERVICE_A, AGENT_CAP);

    // ---------------------------------------------------------- three services on credit
    let a_items = vec![
        world.item(&research, SERVICE_A, 3),
        world.item(&writer, SERVICE_A, 1),
    ];
    let (res, result) = world.record(SERVICE_A, a_items);
    assert!(result.rejected.is_empty());
    assert_eq!(events_of(&res, kind::DELIVERY_RECORDED).len(), 2);
    assert_eq!(world.deliver_ok(&research, SERVICE_B, 2), 1);
    assert_eq!(world.deliver_ok(&research, SERVICE_C, 1), 1);
    assert_eq!(world.tab(DID_A, SERVICE_A).open.u128(), 4_000_000);
    let headroom = world.headroom(DID_A);
    assert_eq!(headroom.limit.u128(), BASELINE);
    assert_eq!(headroom.open.u128(), 7_000_000);
    assert_eq!(headroom.headroom.u128(), BASELINE - 7_000_000);

    // ---------------------------------------------------------- a dispute, accepted
    let owner_before = world.balance(&owner);
    world.book_ok(
        &owner,
        ExecuteMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: 2,
            reason_hash: hash_of("the writer never got a quote"),
        },
        &coins(1_000_000, UMEC),
    );
    assert_eq!(world.balance(&world.book), 1_000_000, "escrowed");
    let operator_a = world.services[SERVICE_A].operator.clone();
    world.book_ok(
        &operator_a,
        ExecuteMsg::AcceptDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: 2,
        },
        &[],
    );
    assert_eq!(world.balance(&owner), owner_before, "the refund landed");
    assert_eq!(
        world.dispute(DID_A, SERVICE_A, 2).status,
        DisputeStatus::Refunded
    );
    assert_eq!(
        world.deliveries(DID_A, SERVICE_A)[1].state,
        DeliveryState::Refunded
    );
    assert_eq!(world.tab(DID_A, SERVICE_A).open.u128(), 3_000_000);

    // ---------------------------------------------------------- the limit, a 402 and a prepay
    let headroom = world.headroom(DID_A).headroom.u128();
    assert_eq!(headroom, BASELINE - 6_000_000);
    // Seven calls of C (14 MEC cents) still fit; one more does not.
    assert_eq!(world.deliver_ok(&research, SERVICE_C, 7), 2);
    assert_eq!(
        reject_code(&mut world, &research, SERVICE_C, 1),
        20,
        "limit_exceeded: the gateway answers 402"
    );
    let collection_c = world.services[SERVICE_C].collection.clone();
    let treasury = world.treasury.clone();
    let (collection_before, treasury_before) =
        (world.balance(&collection_c), world.balance(&treasury));
    let res = world.book_ok(
        &research.addr.clone(),
        ExecuteMsg::Prepay {
            service_id: SERVICE_C.into(),
            reference: "x402:demo-0001".into(),
        },
        &coins(2_000_000, UMEC),
    );
    let prepaid = one(&res, kind::PREPAID);
    assert_eq!(attr(prepaid, key::REF), "x402:demo-0001");
    assert_eq!(attr(prepaid, key::AMOUNT), "2000000");
    assert_eq!(
        world.balance(&collection_c) - collection_before,
        2_000_000 - fee(2_000_000)
    );
    assert_eq!(
        world.balance(&treasury) - treasury_before,
        treasury_part(fee(2_000_000))
    );
    assert!(
        world.history(DID_A).is_empty(),
        "a prepay stays outside credit history"
    );

    // ---------------------------------------------------------- settle, the limit frees up
    let collection_a = world.services[SERVICE_A].collection.clone();
    let (collection_before, treasury_before) =
        (world.balance(&collection_a), world.balance(&treasury));
    let due = world.due(DID_A, SERVICE_A, 2);
    assert_eq!(
        (due.total.u128(), due.disputed.u128(), due.due.u128()),
        (4_000_000, 1_000_000, 3_000_000),
        "the refunded delivery stays out of what is due"
    );
    let (res, result) = world.settle(&owner, DID_A, SERVICE_A, 2, 3_000_000);
    let settled = &result.settlements[0];
    assert_eq!(settled.fee.u128(), fee(3_000_000));
    assert_eq!(settled.to_service.u128(), 3_000_000 - fee(3_000_000));
    assert!(settled.on_time);
    assert_eq!(attr(one(&res, kind::SETTLED), key::ON_TIME), "true");
    assert_eq!(
        world.balance(&collection_a) - collection_before,
        settled.to_service.u128()
    );
    assert_eq!(
        world.balance(&treasury) - treasury_before,
        treasury_part(settled.fee.u128())
    );

    // Paying more than due is refused: nothing turns into credit the person
    // could only spend with this service. The exact due settles.
    let refused = world.book_err(
        &owner,
        ExecuteMsg::Settle {
            did: DID_A.into(),
            service_id: SERVICE_B.into(),
            denom: UMEC.into(),
            through_seq: 1,
        },
        &coins(1_000_000 + 500_000, UMEC),
    );
    assert!(
        matches!(refused, tab_book::ContractError::FundsMismatch { .. }),
        "{refused:?}"
    );
    let (_, result) = world.settle(&owner, DID_A, SERVICE_B, 1, 1_000_000);
    assert_eq!(result.settlements[0].to_prepaid.u128(), 0);
    let item = world.item(&research, SERVICE_B, 1);
    let (_, result) = world.record(SERVICE_B, vec![item]);
    assert_eq!(result.recorded[0].from_prepaid.u128(), 0);
    let tab_b = world.tab(DID_A, SERVICE_B);
    assert_eq!((tab_b.prepaid.u128(), tab_b.open.u128()), (0, 500_000));
    world.settle_all(&owner, DID_A, SERVICE_B);

    // settle_batch: tab C (two deliveries) and new calls on A, in one payment.
    world.deliver_ok(&research, SERVICE_A, 2);
    let due_c = world.due(DID_A, SERVICE_C, 2).due.u128();
    let due_a = world.due(DID_A, SERVICE_A, 3).due.u128();
    assert_eq!((due_c, due_a), (16_000_000, 2_000_000));
    let result = world.settle_batch(
        &anyone,
        vec![
            SettleItem {
                did: DID_A.into(),
                service_id: SERVICE_C.into(),
                denom: UMEC.into(),
                through_seq: 2,
            },
            SettleItem {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                through_seq: 3,
            },
        ],
        due_c + due_a,
    );
    assert_eq!(result.settlements.len(), 2);
    let paid: u128 = result
        .settlements
        .iter()
        .map(|s| s.to_service.u128() + s.fee.u128())
        .sum();
    assert_eq!(paid, due_c + due_a);
    assert_eq!(world.headroom(DID_A).open.u128(), 0);
    assert_eq!(world.headroom(DID_A).headroom.u128(), BASELINE);

    // ---------------------------------------------------------- revoke
    world.book_ok(
        &owner,
        ExecuteMsg::RevokeAgent {
            agent: writer.addr.to_string(),
        },
        &[],
    );
    assert_eq!(
        reject_code(&mut world, &writer, SERVICE_A, 1),
        2,
        "agent_revoked"
    );
    assert_eq!(
        world.deliver_ok(&research, SERVICE_A, 1),
        4,
        "the other agent still works"
    );
    world.settle_all(&owner, DID_A, SERVICE_A);

    // ---------------------------------------------------------- default blocks every agent
    let person_b = world.chain.people.level_two_b.clone();
    world.register_owner(&person_b);
    let b_one = agent("agent b one");
    let b_two = agent("agent b two");
    world.add_agent(&person_b, DID_B, &b_one, AGENT_CAP);
    world.add_agent(&person_b, DID_B, &b_two, AGENT_CAP);
    world.authorise(&b_one, SERVICE_A, AGENT_CAP);
    world.authorise(&b_two, SERVICE_B, AGENT_CAP);
    let lapsed = world.deliver_ok(&b_one, SERVICE_A, 1);
    let mark = ExecuteMsg::MarkDelinquent {
        did: DID_B.into(),
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
        seq: lapsed,
    };
    let err = world.book_err(&anyone, mark.clone(), &[]);
    assert!(
        matches!(err, tab_book::ContractError::NotOverdue { .. }),
        "{err:?}"
    );
    world.advance(SETTLEMENT_WINDOW + 5);
    let res = world.book_ok(&anyone, mark, &[]);
    assert_eq!(
        attr(one(&res, kind::DELINQUENT_MARKED), key::SEQ),
        lapsed.to_string()
    );
    assert_eq!(
        reject_code(&mut world, &b_one, SERVICE_A, 1),
        7,
        "person_delinquent"
    );
    assert_eq!(
        reject_code(&mut world, &b_two, SERVICE_B, 1),
        7,
        "every agent of the person"
    );
    let limit = world.credit_limit(DID_B);
    assert!(limit.delinquent);
    assert_eq!(limit.effective.u128(), 0);
    // Owner A is untouched.
    assert_eq!(world.deliver_ok(&research, SERVICE_B, 1), 3);
    // Settling the lapsed delivery clears the mark at once.
    let tab = world.tab(DID_B, SERVICE_A);
    let due = world.due(DID_B, SERVICE_A, tab.last_seq).due.u128();
    let (res, result) = world.settle(&person_b, DID_B, SERVICE_A, tab.last_seq, due);
    one(&res, kind::DELINQUENT_CLEARED);
    assert!(!result.settlements[0].on_time, "paid after its window");
    assert_eq!(
        reject_code(&mut world, &b_two, SERVICE_B, 1),
        0,
        "credit is back"
    );
    world.settle_all(&person_b, DID_B, SERVICE_B);
    world.settle_all(&owner, DID_A, SERVICE_B);

    // ---------------------------------------------------------- curated tier through curation
    for (service_id, _, _) in DEMO {
        world.make_curated(service_id);
    }

    // ---------------------------------------------------------- the limit rises
    // Nothing so far counts: no settlement was with a curated service.
    assert_eq!(world.checked_limit(DID_A), BASELINE);
    // Credit counts service owners, and the three demo services share one, so
    // two more curated, bonded services with owners of their own join.
    let others = [
        ("2612130000201", "tab.other.b", SERVICE_B),
        ("2612130000202", "tab.other.c", SERVICE_C),
    ];
    for (owner_did, service_id, like) in others {
        let keys = world.services[like].clone();
        world.register_service_owned_by(owner_did, service_id, &keys.tool, keys.price, BOND);
        world.make_curated(service_id);
        world.authorise(&research, service_id, AGENT_CAP);
    }
    // Three curated, bonded counterparties, each settled on time with 0.08 MEC.
    world.deliver_ok(&research, SERVICE_A, 8);
    world.deliver_ok(&research, "tab.other.b", 16);
    world.advance(5);
    world.settle_all(&owner, DID_A, SERVICE_A);
    world.settle_all(&owner, DID_A, "tab.other.b");
    world.deliver_ok(&research, "tab.other.c", 4);
    world.advance(5);
    world.settle_all(&owner, DID_A, "tab.other.c");
    // Fresh records weigh 0.25x: 3 x 8,000,000 x 0.25 x 0.5 of growth.
    let fresh = world.checked_limit(DID_A);
    assert_eq!(fresh, BASELINE + 3_000_000);
    let res = world.refresh_limit(DID_A);
    assert_eq!(
        attr(one(&res, kind::LIMIT_REFRESHED), key::LIMIT),
        fresh.to_string()
    );
    assert_eq!(world.headroom(DID_A).limit.u128(), fresh);
    // Each 60 s ramp step weighs them more, up to 1.00x after 30 minutes.
    let mut last = fresh;
    for _ in 0..30 {
        world.advance(RAMP_STEP);
        let limit = world.checked_limit(DID_A);
        assert!(limit > last, "the limit rises every ramp step");
        assert!(limit <= CEILING);
        last = limit;
    }
    assert_eq!(last, BASELINE + 12_000_000);
    world.advance(RAMP_STEP * 5);
    assert_eq!(world.checked_limit(DID_A), last, "the ramp has ended");
    world.refresh_limit(DID_A);
    assert_eq!(world.headroom(DID_A).limit.u128(), last);
    // The level-one person registers but gets no credit (prepaid only).
    let level_one = world.chain.people.level_one.clone();
    world.register_owner(&level_one);
    let prepaid_only = agent("agent level one");
    world.add_agent(&level_one, DID_LEVEL_ONE, &prepaid_only, AGENT_CAP);
    world.authorise(&prepaid_only, SERVICE_A, AGENT_CAP);
    assert_eq!(reject_code(&mut world, &prepaid_only, SERVICE_A, 1), 20);

    // ---------------------------------------------------------- a payout round
    run_round(&mut world, &owner);

    // ---------------------------------------------------------- the contracts migrate through the registry
    let next_book = world.chain.app.store_code(book_contract());
    let next_rounds = world.chain.app.store_code(rounds_contract());
    let next_registry = world.chain.app.store_code(registry_contract());
    let (book, rounds_addr, registry) = (
        world.book.clone(),
        world.rounds.clone(),
        world.registry.clone(),
    );
    world.migrate_through_registry(&book, next_book);
    world.migrate_through_registry(&rounds_addr, next_rounds);
    world.migrate_through_registry(&registry, next_registry);
    // State survived: the owner's tabs, limit and the closed round.
    assert_eq!(world.checked_limit(DID_A), last);
    assert_eq!(world.tab(DID_A, SERVICE_C).last_seq, 2);
    assert_eq!(world.tab(DID_A, "tab.other.c").last_seq, 1);
    let round: RoundResponse = world.query(&world.rounds, &rounds::QueryMsg::Round { round_id: 1 });
    assert_eq!(round.round.status, RoundStatus::Closed);
    // And the book still meters.
    assert_eq!(world.deliver_ok(&research, SERVICE_A, 1), 6);
    assert!(world.steps > 100, "{} steps, each checked", world.steps);
}

/// A round of five payees in the home region; one moves region after the
/// split is sealed and is skipped at payout.
fn run_round(world: &mut World, creator: &Addr) {
    let approvers: Vec<Addr> = (1..=3)
        .map(|i| {
            world.person(
                &format!("approver-{i}"),
                &format!("26121320000{i}"),
                2,
                HOME_REGION,
            )
        })
        .collect();
    let payees: Vec<Addr> = (1..=5)
        .map(|i| {
            world.person(
                &format!("payee-{i}"),
                &format!("26121330000{i}"),
                1,
                HOME_REGION,
            )
        })
        .collect();
    let refund_to = world.account("community-treasury");
    let pool = MEC;
    let share = 10_000_000u128;
    let approve_by = world.now() + 600;
    let pay_by = approve_by + 600;
    let res = world.rounds_ok(
        creator,
        rounds::ExecuteMsg::CreateRound {
            region: HOME_REGION.into(),
            min_kyc: None,
            denom: UMEC.into(),
            approvers: approvers.iter().map(|a| a.to_string()).collect(),
            quorum: 2,
            approve_by,
            pay_by,
            refund_to: refund_to.to_string(),
            title: "Volunteer thank-you round".into(),
            purpose_hash: hash_of("thank the clean-up volunteers"),
            mode: None,
        },
        &coins(pool, UMEC),
    );
    let round_id: u64 = attr(one(&res, kind::ROUND_CREATED), key::ROUND_ID)
        .parse()
        .unwrap();
    world.rounds_ok(
        creator,
        rounds::ExecuteMsg::ProposeSplit {
            round_id,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        &[],
    );
    let notes: Vec<HexBinary> = payees
        .iter()
        .map(|p| hash_of(&format!("task for {p}")))
        .collect();
    // A payee outside the round's region is refused at append.
    let outsider = world.person("payee-elsewhere", "261213300009", 1, OTHER_REGION);
    let err = world
        .rounds_exec(
            creator,
            &rounds::ExecuteMsg::AppendLines {
                round_id,
                lines: vec![LineInput {
                    address: outsider.to_string(),
                    amount: Uint128::new(share),
                    note_hash: hash_of("outsider"),
                }],
            },
            &[],
        )
        .unwrap_err();
    assert_eq!(
        err_as::<tab_rounds::ContractError>(err),
        tab_rounds::ContractError::WrongRegion {
            address: outsider.to_string(),
            region: OTHER_REGION.into(),
            expected: HOME_REGION.into(),
        }
    );
    world.rounds_ok(
        creator,
        rounds::ExecuteMsg::AppendLines {
            round_id,
            lines: payees
                .iter()
                .zip(&notes)
                .map(|(p, n)| LineInput {
                    address: p.to_string(),
                    amount: Uint128::new(share),
                    note_hash: n.clone(),
                })
                .collect(),
        },
        &[],
    );
    let res = world.rounds_ok(creator, rounds::ExecuteMsg::SealSplit { round_id }, &[]);
    let sealed_hash = attr(one(&res, kind::SPLIT_SEALED), key::SPLIT_HASH).to_string();
    let parts: Vec<(&str, Uint128, &HexBinary)> = payees
        .iter()
        .zip(&notes)
        .map(|(p, n)| (p.as_str(), Uint128::new(share), n))
        .collect();
    let expected = HexBinary::from(rounds::split_hash(round_id, 1, &parts));
    assert_eq!(sealed_hash, expected.to_hex());

    // After sealing, the fifth payee's ME ID moves to another region.
    world
        .chain
        .dids
        .update(&payees[4], |r| r.region_id = OTHER_REGION.into());
    for approver in &approvers[..2] {
        world.rounds_ok(
            approver,
            rounds::ExecuteMsg::ApproveSplit {
                round_id,
                split_hash: expected.clone(),
            },
            &[],
        );
    }
    let round: RoundResponse = world.query(&world.rounds, &rounds::QueryMsg::Round { round_id });
    assert_eq!(round.round.status, RoundStatus::Approved);

    let before: Vec<u128> = payees.iter().map(|p| world.balance(p)).collect();
    let keeper = world.account("keeper");
    let res = world.rounds_ok(
        &keeper,
        rounds::ExecuteMsg::Pay {
            round_id,
            limit: None,
        },
        &[],
    );
    assert_eq!(events_of(&res, kind::LINE_PAID).len(), 4);
    assert_eq!(attr(one(&res, kind::LINE_SKIPPED), key::REASON), "region");
    for (i, payee) in payees.iter().enumerate() {
        let gained = world.balance(payee) - before[i];
        assert_eq!(gained, if i == 4 { 0 } else { share }, "payee {i}");
    }
    let lines: rounds::LinesResponse = world.query(
        &world.rounds,
        &rounds::QueryMsg::Lines {
            round_id,
            start_after: None,
            limit: None,
        },
    );
    assert!(matches!(lines.lines[4].state, LineState::Skipped { .. }));

    // A skipped payee keeps its chance until pay_by, so closing waits.
    assert!(world
        .rounds_exec(&keeper, &rounds::ExecuteMsg::CloseRound { round_id }, &[])
        .is_err());
    let now = world.now();
    world.advance(pay_by - now);
    let res = world.rounds_ok(&keeper, rounds::ExecuteMsg::CloseRound { round_id }, &[]);
    let closed = one(&res, kind::ROUND_CLOSED);
    assert_eq!(attr(closed, key::SKIPPED), share.to_string());
    assert_eq!(attr(closed, key::RETURNED), (pool - 4 * share).to_string());
    assert_eq!(world.balance(&refund_to), pool - 4 * share);
}
