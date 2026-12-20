//! Tab Vault with the registry, the bond, the book and curation: deposits,
//! advances, settlements paying the vault back, a dispute the owner wins on
//! a financed delivery, write-downs with Bond recovery, the redemption queue
//! in a crunch, the caps, the attacks on the share price, the lenders' exit,
//! and parameter changes. Every step checks every contract's invariants,
//! including the vault's against tab-book and its share price never falling
//! without a realised loss (`World::check_vault`).

use cosmwasm_std::{coins, Addr, Uint128};
use cw_multi_test::Executor;
use tab_testing::{HOME_REGION, MEC, UMEC};
use tab_tests_integration::*;
use tab_types::book::{ExecuteMsg as BookMsg, QueryMsg as BookQuery};
use tab_types::events::{key, kind};
use tab_types::vault::{
    ConfigResponse, ExecuteMsg, LenderResponse, PoolResponse, PositionResponse,
    PriceHistoryResponse, QueryMsg, RecoveryResponse, RequiredBondResponse,
    ServiceExposureResponse, VaultParams, WriteDownsResponse,
};
use tab_vault::ContractError;

const PRICE_A: u128 = 1_000_000;

/// The deployed contracts with the three demo services (1 MEC Bonds),
/// `tab.demo.a` curated, the vault set in book and bond and listed in the
/// registry, and person A (level 2) with one agent authorised on service A.
struct V {
    w: World,
    owner: Addr,
    agent: Agent,
}

fn setup(params: VaultParams) -> V {
    let mut w = World::deploy();
    w.register_demo_services(MEC);
    w.make_curated(SERVICE_A);
    w.deploy_vault(params);
    let owner = w.chain.people.level_two.clone();
    w.register_owner(&owner);
    let agent = agent("vault agent a");
    w.add_agent(&owner, DID_A, &agent, 100 * MEC);
    w.authorise(&agent, SERVICE_A, 100 * MEC);
    V { w, owner, agent }
}

fn lender(w: &mut World, name: &str) -> Addr {
    let who = w.account(name);
    w.chain.fund(&who, 1_000 * MEC, UMEC);
    who
}

/// A second person (level 2) with an agent authorised on `service_id`.
fn person(w: &mut World, name: &str, did: &str, service_id: &str) -> (Addr, Agent) {
    let who = w.person(name, did, 2, HOME_REGION);
    w.register_owner(&who);
    let a = agent(&format!("{name} agent"));
    w.add_agent(&who, did, &a, 100 * MEC);
    w.authorise(&a, service_id, 100 * MEC);
    (who, a)
}

fn pool(w: &World) -> PoolResponse {
    w.vault_pool()
}

fn exposure(w: &World, service_id: &str) -> ServiceExposureResponse {
    w.vault_query(&QueryMsg::Service {
        service_id: service_id.into(),
    })
}

fn lender_info(w: &World, who: &Addr) -> LenderResponse {
    w.vault_query(&QueryMsg::Lender {
        address: who.to_string(),
    })
}

fn redeem(w: &mut World, who: &Addr, shares: u128) -> cosmwasm_std::Event {
    let res = w.vault_ok(
        who,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    one(&res, kind::VAULT_REDEEM_REQUESTED).clone()
}

fn withdrawn(res: &cw_multi_test::AppResponse) -> u128 {
    events_of(res, kind::VAULT_WITHDRAWN)
        .iter()
        .map(|e| attr(e, key::AMOUNT).parse::<u128>().unwrap())
        .sum()
}

fn anyone(w: &mut World) -> Addr {
    let who = w.account("anyone at all");
    w.chain.fund(&who, MEC, UMEC);
    who
}

fn pay_service(w: &mut World, service_id: &str) -> cw_multi_test::AppResponse {
    let who = anyone(w);
    w.vault_ok(
        &who,
        ExecuteMsg::PayService {
            service_id: service_id.into(),
        },
        &[],
    )
}

/// The owner disputes delivery `seq` and the service accepts; tab-book
/// reports the refund to the financing vault in the same message, so the
/// accept's response carries the vault's loss event.
fn open_and_accept(
    w: &mut World,
    owner: &Addr,
    did: &str,
    service_id: &str,
    seq: u64,
) -> cw_multi_test::AppResponse {
    let amount = w.deliveries(did, service_id)[seq as usize - 1].amount;
    w.book_ok(
        owner,
        BookMsg::OpenDispute {
            did: did.into(),
            service_id: service_id.into(),
            denom: UMEC.into(),
            seq,
            reason_hash: hash_of("nothing came back"),
        },
        &coins(amount.u128(), UMEC),
    );
    let operator = w.services[service_id].operator.clone();
    w.book_ok(
        &operator,
        BookMsg::AcceptDispute {
            did: did.into(),
            service_id: service_id.into(),
            denom: UMEC.into(),
            seq,
        },
        &[],
    )
}

fn price(p: &PoolResponse) -> (u128, u128) {
    (p.total_assets.u128(), p.total_shares.u128())
}

/// Shares locked by the first deposit.
const DEAD: u128 = tab_types::vault::DEAD_SHARES;

// ------------------------------------------------------------------ the happy path

#[test]
fn a_lender_funds_an_advance_the_owner_settles_and_lenders_keep_the_discount() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    assert_eq!(
        v.w.lend(&l, 10 * MEC),
        10 * MEC - DEAD,
        "the first deposit is one to one, less the locked shares"
    );

    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    let face = 10 * PRICE_A;
    let collection = v.w.services[SERVICE_A].collection.clone();
    let before = v.w.balance(&collection);
    let res = v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let e = one(&res, kind::VAULT_ADVANCED);
    assert_eq!(attr(e, key::FACE), face.to_string());
    assert_eq!(attr(e, key::ADVANCE), "8000000");
    assert_eq!(attr(e, key::DISCOUNT), "150000");
    assert_eq!(attr(e, key::PAID), "7850000");
    assert_eq!(attr(e, key::HOLDBACK), "2000000");
    let financed = one(&res, kind::FINANCED);
    assert_eq!(attr(financed, key::PAID), "7850000");
    assert_eq!(attr(financed, key::TO), collection.as_str());
    assert_eq!(v.w.balance(&collection) - before, 7_850_000, "paid at once");
    assert_eq!(v.w.tab(DID_A, SERVICE_A).financed_seq, seq);
    let p = pool(&v.w);
    assert_eq!(p.advanced.u128(), 7_850_000);
    assert_eq!(p.idle.u128(), 10 * MEC - 7_850_000);
    let required: RequiredBondResponse = v.w.vault_query(&QueryMsg::RequiredBond {
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
    });
    // ceil(7_850_000 / 0.95)
    assert_eq!(required.required.u128(), 8_263_158);

    // The owner settles; the book pays the vault the face value.
    let treasury = v.w.treasury.clone();
    let t_before = v.w.balance(&treasury);
    let s = v.w.settle_all(&v.owner, DID_A, SERVICE_A);
    assert_eq!(s.settlements[0].to_vault.u128(), face);
    let p = pool(&v.w);
    assert_eq!(p.advanced.u128(), 0);
    assert_eq!(
        p.income.u128(),
        135_000,
        "the discount less the treasury's 10%"
    );
    assert_eq!(v.w.balance(&treasury) - t_before, 15_000);
    assert_eq!(p.total_assets.u128(), 10 * MEC + 135_000);
    assert_eq!(exposure(&v.w, SERVICE_A).payable.u128(), 2_000_000);
    let before = v.w.balance(&collection);
    let res = pay_service(&mut v.w, SERVICE_A);
    assert_eq!(
        attr(one(&res, kind::VAULT_SERVICE_PAID), key::TO),
        collection.as_str()
    );
    assert_eq!(v.w.balance(&collection) - before, 2_000_000, "the holdback");
    let history: PriceHistoryResponse = v.w.vault_query(&QueryMsg::PriceHistory {
        start_after: None,
        limit: None,
    });
    assert_eq!(history.points.len(), 1, "one realised price point");
    assert!(history.points[0].share_price > cosmwasm_std::Decimal::one());

    // The lender leaves with the deposit plus the realised income, minus rounding dust.
    let shares = v.w.shares_of(&l);
    let before = v.w.balance(&l);
    let res = v.w.vault_ok(
        &l,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    let got = v.w.balance(&l) - before;
    assert_eq!(withdrawn(&res), got);
    assert!(got > 10 * MEC && got <= 10 * MEC + 135_000, "{got}");
    // Only the locked shares' part and rounding stay behind.
    assert!(10 * MEC + 135_000 - got <= DEAD + 2, "{got}");
}

#[test]
fn a_partial_settlement_pays_back_in_proportion_and_the_last_clears_the_position() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let mut last = 0;
    for units in [3, 4, 3] {
        last = v.w.deliver_ok(&v.agent, SERVICE_A, units);
    }
    v.w.take_advance(SERVICE_A, DID_A, 2).unwrap();
    // Through 2 is financed; a second advance takes the third delivery.
    v.w.take_advance(SERVICE_A, DID_A, last).unwrap();
    let position: PositionResponse = v.w.vault_query(&QueryMsg::Position {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
    });
    assert_eq!(position.position.face.u128(), 10 * PRICE_A);
    let owner = v.owner.clone();
    v.w.settle(&owner, DID_A, SERVICE_A, 1, 3 * PRICE_A);
    v.w.settle(&owner, DID_A, SERVICE_A, last, 7 * PRICE_A);
    let p = pool(&v.w);
    assert_eq!(p.advanced.u128(), 0);
    assert!(v
        .w
        .vault_exec(
            &owner,
            &ExecuteMsg::RecoverDispute {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                seq: 1
            },
            &[]
        )
        .is_err());
}

// ------------------------------------------------------------------ losses

#[test]
fn an_owner_who_wins_a_financed_dispute_is_covered_from_holdback_first() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let small = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    let big = v.w.deliver_ok(&v.agent, SERVICE_A, 8);
    v.w.take_advance(SERVICE_A, DID_A, big).unwrap();
    let owner = v.owner.clone();
    // The refund books the loss at once; recording it again is refused.
    let res = open_and_accept(&mut v.w, &owner, DID_A, SERVICE_A, small);
    let e = one(&res, kind::VAULT_LOSS);
    assert_eq!(attr(e, key::CAUSE), "dispute");
    assert_eq!(attr(e, key::LOSS), "1570000");
    assert_eq!(attr(e, key::FROM_HOLDBACK), "1570000");
    assert_eq!(attr(e, key::FROM_BOND), "0");
    assert_eq!(attr(e, key::UNCOVERED), "0");
    assert_eq!(attr(e, key::WRITE_DOWN_ID), "none");
    let who = anyone(&mut v.w);
    assert_eq!(
        v.w.vault_err(
            &who,
            ExecuteMsg::RecoverDispute {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                seq: small
            },
            &[]
        ),
        ContractError::LossRecorded { seq: small }
    );
    assert_eq!(pool(&v.w).losses.u128(), 0, "lenders lost nothing");
    // When the rest is paid, the netted holdback stays with the vault.
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    let s = exposure(&v.w, SERVICE_A);
    assert_eq!(s.payable.u128(), 1_600_000 - 1_570_000);
    let p = pool(&v.w);
    assert_eq!((p.advanced.u128(), p.clawback.u128()), (0, 0));
    assert_eq!(
        p.total_assets.u128(),
        10 * MEC + p.income.u128(),
        "lenders whole"
    );
}

#[test]
fn a_loss_beyond_holdback_is_taken_from_the_bond() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let big = v.w.deliver_ok(&v.agent, SERVICE_A, 8);
    let small = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    v.w.take_advance(SERVICE_A, DID_A, small).unwrap();
    let owner = v.owner.clone();
    let free_before = v.w.free_bonds(&[SERVICE_A.to_string()])[0].amount.u128();
    let res = open_and_accept(&mut v.w, &owner, DID_A, SERVICE_A, big);
    let e = one(&res, kind::VAULT_LOSS);
    // principal 6_280_000; the other delivery's holdback is 400_000.
    assert_eq!(attr(e, key::LOSS), "6280000");
    assert_eq!(attr(e, key::FROM_HOLDBACK), "400000");
    assert_eq!(attr(e, key::FROM_BOND), "5880000");
    assert_eq!(attr(e, key::UNCOVERED), "0");
    let taken = one(&res, kind::BOND_TAKEN);
    assert_eq!(attr(taken, key::TO), v.w.vault_addr().as_str());
    assert_eq!(
        free_before - v.w.free_bonds(&[SERVICE_A.to_string()])[0].amount.u128(),
        5_880_000
    );
    assert_eq!(pool(&v.w).losses.u128(), 0);
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    assert_eq!(
        exposure(&v.w, SERVICE_A).payable.u128(),
        0,
        "its holdback went to the loss"
    );
}

/// A write-down can exceed the Bond only when the Bond fell below what the
/// vault requires while the vault was silent (`bond_cover_bps` never goes
/// above 10000); `drain_bond_past_a_silent_vault` is the one way there. The
/// loss is snapshotted: money the person pays later goes to the lenders of
/// that moment, never to a lender who came after or to whom shares moved
/// later.
#[test]
fn a_write_down_beyond_the_bond_lowers_the_price_and_late_money_reaches_the_lenders_of_that_moment()
{
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let early = lender(&mut v.w, "early lender");
    v.w.lend(&early, 30_000_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 20);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let paid = 15_700_000u128;

    // Too early: the oldest financed delivery is not three windows old.
    let who = anyone(&mut v.w);
    assert!(matches!(
        v.w.vault_err(&who, v.w.write_down_msg(DID_A, SERVICE_A), &[]),
        ContractError::TooEarly { .. }
    ));
    // The vault falls silent long enough for the service to take its Bond
    // down to 0.1 MEC, below what the vault requires (16_526_316).
    let required = 10_000_000u128;
    v.w.drain_bond_past_a_silent_vault(SERVICE_A, required);
    let before = pool(&v.w);
    let res =
        v.w.vault_ok(&who, v.w.write_down_msg(DID_A, SERVICE_A), &[]);
    let e = one(&res, kind::VAULT_LOSS);
    assert_eq!(attr(e, key::CAUSE), "write_down");
    assert_eq!(attr(e, key::FROM_BOND), required.to_string());
    let uncovered = paid - required;
    assert_eq!(attr(e, key::UNCOVERED), uncovered.to_string());
    assert_eq!(attr(e, key::WRITE_DOWN_ID), "1");
    let after = pool(&v.w);
    assert_eq!(
        before.total_assets.u128() - after.total_assets.u128(),
        uncovered,
        "the price falls by the uncovered loss only"
    );
    assert_eq!(after.losses.u128(), uncovered);
    // No new advance on a written-down tab.
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, seq).unwrap_err()),
        ContractError::WrittenDown {}
    ));

    // Later lenders and later holders of the shares get nothing of the recovery.
    let late = lender(&mut v.w, "late lender");
    v.w.lend(&late, 10_000_000);
    let buyer = v.w.account("share buyer");
    let half = v.w.shares_of(&early) / 2;
    v.w.vault_ok(
        &early,
        ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::new(half),
        },
        &[],
    );

    // The person pays late: the lenders of the moment are made whole first.
    let person = v.owner.clone();
    v.w.settle(&person, DID_A, SERVICE_A, seq, 20 * PRICE_A);
    let records: WriteDownsResponse = v.w.vault_query(&QueryMsg::WriteDowns {
        start_after: None,
        limit: None,
    });
    assert_eq!(records.write_downs[0].recovered.u128(), uncovered);
    assert_eq!(
        exposure(&v.w, SERVICE_A).payable.u128(),
        20 * PRICE_A - uncovered,
        "the rest goes to the service"
    );
    for who in [&late, &buyer] {
        let r: RecoveryResponse = v.w.vault_query(&QueryMsg::Recovery {
            write_down_id: 1,
            address: who.to_string(),
        });
        assert_eq!(r.entitled.u128(), 0);
        assert_eq!(
            v.w.vault_err(who, ExecuteMsg::ClaimRecovery { write_down_id: 1 }, &[]),
            ContractError::NothingToClaim { id: 1 }
        );
    }
    let before = v.w.balance(&early);
    v.w.vault_ok(&early, ExecuteMsg::ClaimRecovery { write_down_id: 1 }, &[]);
    let got = v.w.balance(&early) - before;
    // All of it but the locked shares' part (1000 of 30_000_000) and rounding.
    assert!(
        uncovered - got <= uncovered / 20_000 + 1,
        "the early lender recovers the loss: {got}"
    );
    assert_eq!(
        v.w.vault_err(&early, ExecuteMsg::ClaimRecovery { write_down_id: 1 }, &[]),
        ContractError::NothingToClaim { id: 1 }
    );
}

// ------------------------------------------------------------------ the queue

/// Cash is all advanced; three lenders ask to leave. The first batch gets
/// the idle dust, later requests share a batch, and returning settlements
/// fill the oldest batch first and then the next pro rata.
#[test]
fn a_crunch_queues_redemptions_and_returning_cash_fills_them_pro_rata() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let (owner_b, agent_b) = person(&mut v.w, "person b", "2612150000011", SERVICE_A);
    let l1 = lender(&mut v.w, "lender one");
    let l2 = lender(&mut v.w, "lender two");
    let l3 = lender(&mut v.w, "lender three");
    v.w.lend(&l1, 14_000_000);
    v.w.lend(&l2, 14_000_000);
    v.w.lend(&l3, 1_000_000);
    let sa = v.w.deliver_ok(&v.agent, SERVICE_A, 18);
    let sb = v.w.deliver_ok(&agent_b, SERVICE_A, 18);
    v.w.take_advance(SERVICE_A, DID_A, sa).unwrap();
    v.w.take_advance(SERVICE_A, "2612150000011", sb).unwrap();
    let idle = pool(&v.w).idle.u128();
    assert_eq!(idle, 29_000_000 - 2 * 14_130_000);

    // Lender one asks first: the idle cash fills part of batch 1 and closes it.
    let shares1 = v.w.shares_of(&l1);
    let before = v.w.balance(&l1);
    let e = redeem(&mut v.w, &l1, shares1);
    assert_eq!(attr(&e, key::BATCH), "1");
    assert_eq!(
        v.w.balance(&l1) - before,
        idle,
        "every idle unit went to the queue"
    );
    assert_eq!(pool(&v.w).idle.u128(), 0);
    // The others ask during the crunch: they share batch 2.
    let (s2, s3) = (v.w.shares_of(&l2), v.w.shares_of(&l3));
    let e2 = redeem(&mut v.w, &l2, s2);
    let e3 = redeem(&mut v.w, &l3, s3);
    assert_eq!(attr(&e2, key::BATCH), "2");
    assert_eq!(attr(&e3, key::BATCH), "2");
    // Nothing can be advanced while redemptions wait.
    let more = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, more).unwrap_err()),
        ContractError::QueueWaiting {}
    ));

    // Person A settles (anyone could): batch 1 is filled, batch 2 gets the rest pro rata.
    let owner = v.owner.clone();
    v.w.settle(&owner, DID_A, SERVICE_A, sa, 18 * PRICE_A);
    let i2 = lender_info(&v.w, &l2);
    let i3 = lender_info(&v.w, &l3);
    assert!(i2.claimable.u128() > 0 && i3.claimable.u128() > 0);
    let (c2, c3) = (i2.claimable.u128(), i3.claimable.u128());
    let (q2, q3) = (i2.entries[0].shares.u128(), i3.entries[0].shares.u128());
    // Same fill fraction for both members of the batch, up to rounding.
    let lhs = c2 * q3;
    let rhs = c3 * q2;
    assert!(
        lhs.abs_diff(rhs) <= q2.max(q3),
        "pro rata: {c2}/{q2} vs {c3}/{q3}"
    );
    // Lender one is fully out; it withdraws without anyone else.
    let before = v.w.balance(&l1);
    let res = v.w.vault_ok(&l1, ExecuteMsg::Withdraw { limit: None }, &[]);
    assert!(withdrawn(&res) > 0);
    let total1 = v.w.balance(&l1) - before + idle;
    assert!(
        total1 >= 14_000_000,
        "lender one got at least its deposit: {total1}"
    );

    // Person B settles: everyone is filled.
    v.w.settle(&owner_b, "2612150000011", SERVICE_A, sb, 18 * PRICE_A);
    for (who, deposit) in [(&l2, 14_000_000u128), (&l3, 1_000_000)] {
        let before = v.w.balance(who);
        let mut got = 0;
        for _ in 0..2 {
            if let Ok(res) =
                v.w.vault_exec(who, &ExecuteMsg::Withdraw { limit: None }, &[])
            {
                got += withdrawn(&res);
            }
        }
        assert_eq!(v.w.balance(who) - before, got);
        assert!(got >= deposit, "{who} got {got} for {deposit}");
        assert_eq!(lender_info(&v.w, who).queued.u128(), 0);
    }
    assert_eq!(pool(&v.w).queued_shares.u128(), 0);
}

/// Lenders exit without anyone's cooperation once cash returns, even when
/// the person never pays: a lender writes the tab down itself after the
/// windows, the Bond pays the vault, and the lender withdraws.
#[test]
fn a_lender_exits_alone_when_the_person_never_pays() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let l = lender(&mut v.w, "lonely lender");
    v.w.lend(&l, 7_850_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    assert_eq!(pool(&v.w).idle.u128(), 0);
    let shares = v.w.shares_of(&l);
    redeem(&mut v.w, &l, shares);
    assert_eq!(lender_info(&v.w, &l).claimable.u128(), 0);
    assert!(v
        .w
        .vault_exec(&l, &ExecuteMsg::Withdraw { limit: None }, &[])
        .is_err());

    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    let res = v.w.vault_ok(&l, v.w.write_down_msg(DID_A, SERVICE_A), &[]);
    assert_eq!(attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED), "0");
    let before = v.w.balance(&l);
    v.w.vault_ok(&l, ExecuteMsg::Withdraw { limit: None }, &[]);
    let got = v.w.balance(&l) - before;
    assert!(
        7_850_000 - got <= DEAD,
        "the lender got its money back: {got}"
    );
}

// ------------------------------------------------------------------ caps and refusals

#[test]
fn advances_are_refused_outside_their_rules() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 5_000_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    // Idle too low.
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, seq).unwrap_err()),
        ContractError::InsufficientIdle { .. }
    ));
    v.w.lend(&l, 100_000_000);
    // One person may use at most 5% of 1.05 MEC.
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, seq).unwrap_err()),
        ContractError::DidCapExceeded { .. }
    ));
    v.w.lend(&l, 100 * MEC);
    // A stranger, a permissionless service, a wrong denom or range.
    let stranger = anyone(&mut v.w);
    let msg = |service_id: &str, did: &str, denom: &str, seq: u64| ExecuteMsg::Advance {
        service_id: service_id.into(),
        did: did.into(),
        denom: denom.into(),
        through_seq: seq,
    };
    assert!(matches!(
        v.w.vault_err(&stranger, msg(SERVICE_A, DID_A, UMEC, seq), &[]),
        ContractError::Unauthorized { .. }
    ));
    let b_agent = agent("service b agent");
    let owner = v.owner.clone();
    v.w.add_agent(&owner, DID_A, &b_agent, 10 * MEC);
    v.w.authorise(&b_agent, SERVICE_B, 10 * MEC);
    let sb = v.w.deliver_ok(&b_agent, SERVICE_B, 2);
    let op_b = v.w.services[SERVICE_B].operator.clone();
    assert!(matches!(
        v.w.vault_err(&op_b, msg(SERVICE_B, DID_A, UMEC, sb), &[]),
        ContractError::NotCurated { .. }
    ));
    let op = v.w.services[SERVICE_A].operator.clone();
    assert!(matches!(
        v.w.vault_err(&op, msg(SERVICE_A, DID_A, "uusdt", seq), &[]),
        ContractError::WrongDenom { .. }
    ));
    assert!(matches!(
        v.w.vault_err(&op, msg(SERVICE_A, DID_A, UMEC, seq + 1), &[]),
        ContractError::InvalidRange { .. }
    ));
    // The owner of the service may advance as well as its operator.
    let service_owner = v.w.service_owner.clone();
    v.w.vault_ok(&service_owner, msg(SERVICE_A, DID_A, UMEC, seq), &[]);
    assert!(matches!(
        v.w.vault_err(&op, msg(SERVICE_A, DID_A, UMEC, seq), &[]),
        ContractError::InvalidRange { .. }
    ));
    // A disputed delivery is not financed.
    let disputed = v.w.deliver_ok(&v.agent, SERVICE_A, 4);
    let owner = v.owner.clone();
    v.w.book_ok(
        &owner,
        BookMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: disputed,
            reason_hash: hash_of("wrong answer"),
        },
        &coins(4 * PRICE_A, UMEC),
    );
    assert!(matches!(
        v.w.vault_err(&op, msg(SERVICE_A, DID_A, UMEC, disputed), &[]),
        ContractError::NothingToAdvance { .. }
    ));
    // A delinquent person gets no advance.
    let late = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    v.w.advance(SETTLEMENT_WINDOW + 5);
    let who = anyone(&mut v.w);
    v.w.book_ok(
        &who,
        BookMsg::MarkDelinquent {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: late,
        },
        &[],
    );
    assert!(matches!(
        v.w.vault_err(&op, msg(SERVICE_A, DID_A, UMEC, late), &[]),
        ContractError::PersonDelinquent {}
    ));
}

#[test]
fn a_services_advanced_cash_stays_below_95_percent_of_its_bond() {
    let mut v = setup(World::vault_params());
    // A curated service with a small Bond and two customers.
    v.w.register_service("tab.small", "small.tool", PRICE_A, 10 * PRICE_A);
    v.w.make_curated("tab.small");
    let owner = v.owner.clone();
    let a2 = agent("small agent a");
    v.w.add_agent(&owner, DID_A, &a2, 10 * MEC);
    v.w.authorise(&a2, "tab.small", 10 * MEC);
    let (_, b) = person(&mut v.w, "person b", "2612150000012", "tab.small");
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 100 * MEC);
    let sa = v.w.deliver_ok(&a2, "tab.small", 9);
    let sb = v.w.deliver_ok(&b, "tab.small", 9);
    v.w.take_advance("tab.small", DID_A, sa).unwrap();
    // 7_065_000 out; a second 7_065_000 would pass 95% of the 10_000_000 Bond.
    let err = err_as::<ContractError>(
        v.w.take_advance("tab.small", "2612150000012", sb)
            .unwrap_err(),
    );
    assert_eq!(
        err,
        ContractError::BondCoverExceeded {
            allowed: Uint128::new(9_500_000),
            after: Uint128::new(14_130_000)
        }
    );
    // The Bond cannot leave below what the vault requires.
    let service_owner = v.w.service_owner.clone();
    let bond = v.w.bond.clone();
    let res = v.w.step(
        &service_owner,
        &bond,
        &tab_types::bond::ExecuteMsg::RequestWithdraw {
            service_id: "tab.small".into(),
            denom: UMEC.into(),
            amount: Uint128::new(3 * PRICE_A),
        },
        &[],
    );
    assert!(res.is_err(), "7_436_843 must stay free");
}

// ------------------------------------------------------------------ the share price

#[test]
fn the_first_depositor_cannot_inflate_the_price_and_donations_change_nothing() {
    let mut v = setup(World::vault_params());
    let attacker = lender(&mut v.w, "attacker");
    let victim = lender(&mut v.w, "victim");
    // The first deposit must be above the locked shares; the attacker
    // keeps one share.
    let attacker_first =
        v.w.vault_err(&attacker, ExecuteMsg::Deposit {}, &coins(DEAD, UMEC));
    assert!(matches!(
        attacker_first,
        ContractError::FirstDepositTooSmall { .. }
    ));
    assert_eq!(v.w.lend(&attacker, DEAD + 1), 1);
    // A plain bank send to the vault: assets are internal counters.
    let vault = v.w.vault_addr();
    v.w.chain
        .app
        .send_tokens(attacker.clone(), vault, &coins(10 * MEC, UMEC))
        .unwrap();
    v.w.vault_donations += 10 * MEC;
    let p = pool(&v.w);
    assert_eq!(
        p.total_assets.u128(),
        DEAD + 1,
        "the donation is not an asset"
    );
    // The victim gets a fair share.
    assert_eq!(v.w.lend(&victim, MEC), MEC);
    // The attacker leaves with at most its one unit.
    let before = v.w.balance(&attacker);
    v.w.vault_ok(
        &attacker,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::one(),
        },
        &[],
    );
    assert!(v.w.balance(&attacker) - before <= 1);
    let before = v.w.balance(&victim);
    v.w.vault_ok(
        &victim,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(MEC),
        },
        &[],
    );
    assert_eq!(v.w.balance(&victim) - before, MEC);
}

#[test]
fn rounding_never_favours_the_caller() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 7);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let owner = v.owner.clone();
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    let (a, s) = price(&pool(&v.w));
    assert!(a > s, "the price is above one now");
    // One base unit buys no share: refused rather than taken.
    let small = lender(&mut v.w, "small lender");
    assert_eq!(
        v.w.vault_err(&small, ExecuteMsg::Deposit {}, &coins(1, UMEC)),
        ContractError::ZeroShares {}
    );
    // Many tiny deposits and redemptions never take out more than they put in.
    let mut paid_in = 0u128;
    for amount in [2u128, 3, 5, 7, 11, 101, 997] {
        v.w.lend(&small, amount);
        paid_in += amount;
    }
    let before = v.w.balance(&small);
    let shares = v.w.shares_of(&small);
    for _ in 0..shares.min(5) {
        v.w.vault_ok(
            &small,
            ExecuteMsg::RequestRedeem {
                shares: Uint128::one(),
            },
            &[],
        );
    }
    let rest = v.w.shares_of(&small);
    v.w.vault_ok(
        &small,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(rest),
        },
        &[],
    );
    let got = v.w.balance(&small) - before;
    assert!(got <= paid_in, "{got} out for {paid_in} in");
    let (a2, s2) = price(&pool(&v.w));
    assert!(
        Uint128::new(a2).full_mul(s) >= Uint128::new(a).full_mul(s2),
        "rounding left the price where it was or higher"
    );
}

// ------------------------------------------------------------------ shares and parameters

#[test]
fn shares_transfer_as_a_cw20_but_never_to_the_vault() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, MEC);
    let friend = v.w.account("friend");
    v.w.vault_ok(
        &l,
        ExecuteMsg::Transfer {
            recipient: friend.to_string(),
            amount: Uint128::new(1_000),
        },
        &[],
    );
    assert_eq!(v.w.shares_of(&friend), 1_000);
    let vault = v.w.vault_addr();
    assert_eq!(
        v.w.vault_err(
            &l,
            ExecuteMsg::Transfer {
                recipient: vault.to_string(),
                amount: Uint128::one()
            },
            &[]
        ),
        ContractError::SharesToVault {}
    );
    v.w.vault_ok(
        &l,
        ExecuteMsg::IncreaseAllowance {
            spender: friend.to_string(),
            amount: Uint128::new(500),
            expires: None,
        },
        &[],
    );
    v.w.chain.fund(&friend, MEC, UMEC);
    v.w.vault_ok(
        &friend,
        ExecuteMsg::TransferFrom {
            owner: l.to_string(),
            recipient: friend.to_string(),
            amount: Uint128::new(500),
        },
        &[],
    );
    assert_eq!(v.w.shares_of(&friend), 1_500);
    let info: tab_types::vault::TokenInfoResponse = v.w.vault_query(&QueryMsg::TokenInfo {});
    assert_eq!(
        (
            info.symbol.as_str(),
            info.decimals,
            info.total_supply.u128()
        ),
        ("tvMEC", 8, MEC)
    );
}

#[test]
fn parameters_change_only_through_curation_after_the_timelock() {
    let mut v = setup(World::vault_params());
    let new = VaultParams {
        discount_bps: 200,
        ..World::vault_params()
    };
    let stranger = anyone(&mut v.w);
    assert!(matches!(
        v.w.vault_err(
            &stranger,
            ExecuteMsg::ProposeParams {
                params: new.clone()
            },
            &[]
        ),
        ContractError::Unauthorized { .. }
    ));
    let vault = v.w.vault_addr();
    let res =
        v.w.curate(
            &vault,
            &ExecuteMsg::ProposeParams {
                params: new.clone(),
            },
        )
        .unwrap();
    one(&res, kind::VAULT_PARAMS_PROPOSED);
    assert!(matches!(
        v.w.vault_err(&stranger, ExecuteMsg::ApplyParams {}, &[]),
        ContractError::ParamsNotReady { .. }
    ));
    v.w.advance(TIMELOCK);
    let res = v.w.vault_ok(&stranger, ExecuteMsg::ApplyParams {}, &[]);
    assert_eq!(
        attr(one(&res, kind::VAULT_PARAMS_SET), key::DISCOUNT_BPS),
        "200"
    );
    let config: ConfigResponse = v.w.vault_query(&QueryMsg::Config {});
    assert_eq!(config.params, new);
    // A proposal that is never applied expires.
    v.w.curate(
        &vault,
        &ExecuteMsg::ProposeParams {
            params: World::vault_params(),
        },
    )
    .unwrap();
    v.w.advance(TIMELOCK + tab_types::vault::PARAMS_APPLY_GRACE_SECS + 1);
    assert!(matches!(
        v.w.vault_err(&stranger, ExecuteMsg::ApplyParams {}, &[]),
        ContractError::ParamsExpired { .. }
    ));
    v.w.curate(&vault, &ExecuteMsg::CancelParams {}).unwrap();
    // Parameters that would let tab-book refuse every advance are refused.
    let bad = VaultParams {
        advance_bps: 5_000,
        discount_bps: 1,
        ..World::vault_params()
    };
    assert!(v
        .w
        .curate(&vault, &ExecuteMsg::ProposeParams { params: bad })
        .is_err());
}

#[test]
fn a_vault_can_be_replaced_after_the_bonds_wait() {
    let mut v = setup(World::vault_params());
    let old = v.w.vault_addr();
    let replacement =
        v.w.chain
            .app
            .instantiate_contract(
                v.w.codes.vault,
                v.w.deployer.clone(),
                &tab_types::vault::InstantiateMsg {
                    registry: v.w.registry.to_string(),
                    book: v.w.book.to_string(),
                    bond: v.w.bond.to_string(),
                    treasury: v.w.treasury.to_string(),
                    denom: UMEC.to_string(),
                    share_name: "Tab Vault MEC".into(),
                    share_symbol: "tvMEC".into(),
                    share_decimals: 8,
                    params: World::vault_params(),
                },
                &[],
                "tab-vault 2",
                Some(v.w.registry.to_string()),
            )
            .unwrap();
    let (book, bond) = (v.w.book.clone(), v.w.bond.clone());
    v.w.curate(
        &book,
        &BookMsg::SetVault {
            vault: replacement.to_string(),
        },
    )
    .unwrap();
    v.w.curate(
        &bond,
        &tab_types::bond::ExecuteMsg::ProposeVault {
            vault: replacement.to_string(),
        },
    )
    .unwrap();
    let who = anyone(&mut v.w);
    v.w.advance(VAULT_WAIT - 1);
    assert!(v.w.book_exec(&who, &BookMsg::AcceptVault {}, &[]).is_err());
    v.w.advance(1);
    v.w.book_ok(&who, BookMsg::AcceptVault {}, &[]);
    v.w.ok(
        &who,
        &bond,
        &tab_types::bond::ExecuteMsg::AcceptVault {},
        &[],
    );
    let config: tab_types::book::ConfigResponse = v.w.book_query(&BookQuery::Config {});
    assert_eq!(config.vault, Some(replacement.clone()));
    assert_ne!(old, replacement);
    v.w.vault = Some(replacement);
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    // The old vault can no longer finance anything.
    let s2 = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    let operator = v.w.services[SERVICE_A].operator.clone();
    let err =
        v.w.chain
            .app
            .execute_contract(
                operator,
                old,
                &ExecuteMsg::Advance {
                    service_id: SERVICE_A.into(),
                    did: DID_A.into(),
                    denom: UMEC.into(),
                    through_seq: s2,
                },
                &[],
            )
            .unwrap_err();
    assert!(matches!(
        err_as::<ContractError>(err),
        ContractError::VaultNotWired { .. }
    ));
}

fn second_vault(w: &mut World, params: VaultParams) -> Addr {
    w.chain
        .app
        .instantiate_contract(
            w.codes.vault,
            w.deployer.clone(),
            &tab_types::vault::InstantiateMsg {
                registry: w.registry.to_string(),
                book: w.book.to_string(),
                bond: w.bond.to_string(),
                treasury: w.treasury.to_string(),
                denom: UMEC.to_string(),
                share_name: "Tab Vault MEC".into(),
                share_symbol: "tvMEC".into(),
                share_decimals: 8,
                params,
            },
            &[],
            "tab-vault 2",
            Some(w.registry.to_string()),
        )
        .unwrap()
}

/// Replacing a vault that still has cash out: the bond keeps the old vault
/// as a retiring one, holding the service to its requirement and letting it
/// take, so its write-down is still covered by the Bond and its lenders
/// leave whole; once it is empty anyone releases it.
#[test]
fn a_replaced_vault_with_cash_out_still_lets_its_lenders_leave() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params.clone());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 20_000_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let replacement = second_vault(&mut v.w, params);
    let bond = v.w.bond.clone();
    v.w.curate(
        &bond,
        &tab_types::bond::ExecuteMsg::ProposeVault {
            vault: replacement.to_string(),
        },
    )
    .unwrap();
    v.w.advance(VAULT_WAIT);
    let who = anyone(&mut v.w);
    v.w.ok(
        &who,
        &bond,
        &tab_types::bond::ExecuteMsg::AcceptVault {},
        &[],
    );

    // The old vault still holds the service to its requirement.
    let service_owner = v.w.service_owner.clone();
    assert!(v
        .w
        .step(
            &service_owner,
            &bond,
            &tab_types::bond::ExecuteMsg::RequestWithdraw {
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                amount: Uint128::new(MEC),
            },
            &[],
        )
        .is_err());
    // Nothing to release while it has cash out.
    assert!(v
        .w
        .step(
            &who,
            &bond,
            &tab_types::bond::ExecuteMsg::ReleaseVaults {},
            &[]
        )
        .is_err());
    // The old vault writes the tab down: the Bond still covers it.
    let res = v.w.vault_ok(&l, v.w.write_down_msg(DID_A, SERVICE_A), &[]);
    let e = one(&res, kind::VAULT_LOSS);
    assert_eq!(attr(e, key::FROM_BOND), "7850000");
    assert_eq!(attr(e, key::UNCOVERED), "0");
    let shares = v.w.shares_of(&l);
    let before = v.w.balance(&l);
    v.w.vault_ok(
        &l,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    let got = v.w.balance(&l) - before;
    assert!(20_000_000 - got <= DEAD, "the lender leaves whole: {got}");
    assert_eq!(pool(&v.w).queued_shares.u128(), 0);
    // Empty now: anyone releases it, and it can no longer take.
    let res = v.w.ok(
        &who,
        &bond,
        &tab_types::bond::ExecuteMsg::ReleaseVaults {},
        &[],
    );
    one(&res, kind::VAULT_RELEASED);
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty());
}

/// Shares waiting in the queue at a write-down count toward its recovery,
/// as they were at that moment, even after the queue fills them.
#[test]
fn queued_shares_at_a_write_down_share_its_recovery() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let l1 = lender(&mut v.w, "queued lender");
    let l2 = lender(&mut v.w, "staying lender");
    v.w.lend(&l1, 20_000_000);
    v.w.lend(&l2, 10_000_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 20);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    // Lender one asks to leave: idle cash fills part, the rest waits.
    let s1 = v.w.shares_of(&l1);
    redeem(&mut v.w, &l1, s1);
    let queued = lender_info(&v.w, &l1).queued.u128();
    assert!(queued > 0);
    // The vault falls silent while the service takes its Bond down to 0.1
    // MEC, below what the vault requires; then the tab is written down.
    v.w.drain_bond_past_a_silent_vault(SERVICE_A, 10_000_000);
    v.w.advance(3 * SETTLEMENT_WINDOW);
    let who = anyone(&mut v.w);
    let res =
        v.w.vault_ok(&who, v.w.write_down_msg(DID_A, SERVICE_A), &[]);
    let uncovered: u128 = attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED)
        .parse()
        .unwrap();
    assert!(uncovered > 0);
    // The Bond take filled lender one's queued shares after the snapshot.
    assert_eq!(lender_info(&v.w, &l1).queued.u128(), 0);
    let person = v.owner.clone();
    v.w.settle(&person, DID_A, SERVICE_A, seq, 20 * PRICE_A);
    let r1: RecoveryResponse = v.w.vault_query(&QueryMsg::Recovery {
        write_down_id: 1,
        address: l1.to_string(),
    });
    let r2: RecoveryResponse = v.w.vault_query(&QueryMsg::Recovery {
        write_down_id: 1,
        address: l2.to_string(),
    });
    assert_eq!(
        r1.shares.u128(),
        queued,
        "lender one's queued shares at the snapshot"
    );
    assert_eq!(r2.shares.u128(), v.w.shares_of(&l2));
    assert!(r1.entitled.u128() > 0 && r2.entitled.u128() > 0);
    assert!(r1.entitled.u128() + r2.entitled.u128() <= uncovered);
    // In proportion to the shares each held then, up to rounding.
    let lhs = r1.entitled.u128() * r2.shares.u128();
    let rhs = r2.entitled.u128() * r1.shares.u128();
    assert!(lhs.abs_diff(rhs) <= r1.shares.u128().max(r2.shares.u128()));
    for l in [&l1, &l2] {
        v.w.vault_ok(l, ExecuteMsg::ClaimRecovery { write_down_id: 1 }, &[]);
    }
}

#[test]
fn the_vault_migrates_only_through_the_registry_timelock() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, MEC);
    let next = v.w.chain.app.store_code(vault_contract());
    let vault = v.w.vault_addr();
    v.w.migrate_through_registry(&vault, next);
    assert_eq!(
        v.w.shares_of(&l),
        MEC - DEAD,
        "state survives the migration"
    );
}

#[test]
fn more_refusals_and_the_other_share_messages() {
    let mut v = setup(World::vault_params());
    let l = lender(&mut v.w, "lender");
    v.w.lend(&l, 100 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    // A frozen person gets no advance.
    let owner = v.owner.clone();
    v.w.book_ok(&owner, BookMsg::Freeze { did: None }, &[]);
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, seq).unwrap_err()),
        ContractError::PersonFrozen {}
    ));
    v.w.book_ok(&owner, BookMsg::Unfreeze {}, &[]);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    // Once everything financed is paid, there is nothing to write down.
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    let who = anyone(&mut v.w);
    assert!(matches!(
        v.w.vault_err(&who, v.w.write_down_msg(DID_A, SERVICE_A), &[]),
        ContractError::NoPosition {}
    ));
    // A paused service gets no advance.
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    let id = v.w.curate_queue(
        tab_types::registry::ChangeTarget::Service {
            service_id: SERVICE_A.into(),
        },
        tab_types::registry::Change::SetPaused { paused: true },
    );
    v.w.advance(TIMELOCK);
    v.w.apply(id).unwrap();
    assert!(matches!(
        err_as::<ContractError>(v.w.take_advance(SERVICE_A, DID_A, seq).unwrap_err()),
        ContractError::ServicePaused { .. }
    ));
    // Shares: an allowance up and down, and sends to a contract.
    let friend = v.w.account("friend");
    v.w.chain.fund(&friend, MEC, UMEC);
    v.w.vault_ok(
        &l,
        ExecuteMsg::IncreaseAllowance {
            spender: friend.to_string(),
            amount: Uint128::new(5_000),
            expires: Some(tab_types::vault::ShareExpiry::Never {}),
        },
        &[],
    );
    v.w.vault_ok(
        &l,
        ExecuteMsg::DecreaseAllowance {
            spender: friend.to_string(),
            amount: Uint128::new(1_000),
            expires: None,
        },
        &[],
    );
    let allowance: tab_types::vault::AllowanceResponse = v.w.vault_query(&QueryMsg::Allowance {
        owner: l.to_string(),
        spender: friend.to_string(),
    });
    assert_eq!(allowance.allowance.u128(), 4_000);
    // A send to a contract that takes no cw20 hook fails as a whole.
    let rounds = v.w.rounds.clone();
    assert!(v
        .w
        .vault_exec(
            &l,
            &ExecuteMsg::Send {
                contract: rounds.to_string(),
                amount: Uint128::new(10),
                msg: cosmwasm_std::Binary::from(b"{}".to_vec()),
            },
            &[]
        )
        .is_err());
    assert!(v
        .w
        .vault_exec(
            &friend,
            &ExecuteMsg::SendFrom {
                owner: l.to_string(),
                contract: rounds.to_string(),
                amount: Uint128::new(10),
                msg: cosmwasm_std::Binary::from(b"{}".to_vec()),
            },
            &[]
        )
        .is_err());
    let vault = v.w.vault_addr();
    assert_eq!(
        v.w.vault_err(
            &friend,
            ExecuteMsg::TransferFrom {
                owner: l.to_string(),
                recipient: vault.to_string(),
                amount: Uint128::new(10),
            },
            &[]
        ),
        ContractError::SharesToVault {}
    );
}

#[test]
fn instantiation_refuses_bad_settings() {
    let mut w = World::deploy();
    let good = tab_types::vault::InstantiateMsg {
        registry: w.registry.to_string(),
        book: w.book.to_string(),
        bond: w.bond.to_string(),
        treasury: w.treasury.to_string(),
        denom: UMEC.to_string(),
        share_name: "Tab Vault MEC".into(),
        share_symbol: "tvMEC".into(),
        share_decimals: 8,
        params: World::vault_params(),
    };
    let bad = [
        tab_types::vault::InstantiateMsg {
            share_symbol: "tv1".into(),
            ..good.clone()
        },
        tab_types::vault::InstantiateMsg {
            share_decimals: 19,
            ..good.clone()
        },
        tab_types::vault::InstantiateMsg {
            denom: "U MEC".into(),
            ..good.clone()
        },
        tab_types::vault::InstantiateMsg {
            params: VaultParams {
                did_cap_bps: 0,
                ..World::vault_params()
            },
            ..good.clone()
        },
        tab_types::vault::InstantiateMsg {
            registry: w.book.to_string(),
            ..good.clone()
        },
    ];
    let code = w.codes.vault;
    let deployer = w.deployer.clone();
    for msg in bad {
        assert!(w
            .chain
            .app
            .instantiate_contract(code, deployer.clone(), &msg, &[], "bad vault", None)
            .is_err());
    }
    w.chain
        .app
        .instantiate_contract(code, deployer, &good, &[], "good vault", None)
        .unwrap();
}
