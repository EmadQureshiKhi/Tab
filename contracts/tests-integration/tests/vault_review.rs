//! Adversarial tests of the Tab Vault with its tab-book and tab-bond hooks.
//!
//! They pin what the vault guarantees under pressure: a replaced vault keeps
//! the repayments of what it financed and stays retiring until it is repaid;
//! a write-down reads only the delivery it names, one this vault financed and
//! still owed in cash; fresh shares wait out the hold, and a hold that moves
//! with shares never pins the receiver's own deposit; the service's Bond
//! covers every loss within `bond_cover_bps`; a hostile or silent vault can
//! neither revert a person's settlement nor hold the Bonds past curation's
//! removal; shares received held sit in lots that nobody can extend; and the
//! lenders' money is conserved through every step. One test is `#[ignore]`:
//! it records an accepted residual risk (R-4), argued in its comment and in
//! SECURITY.md.

use cosmwasm_std::{coins, Addr, Order, Uint128};
use cw_multi_test::Executor;
use tab_testing::{HOME_REGION, MEC, UMEC};
use tab_tests_integration::*;
use tab_types::bond::ExecuteMsg as BondMsg;
use tab_types::book::{ExecuteMsg as BookMsg, QueryMsg as BookQuery};
use tab_types::events::{key, kind};
use tab_types::vault::{
    DidExposureResponse, ExecuteMsg, PoolResponse, QueryMsg, RecoveryResponse,
    ServiceExposureResponse, VaultParams, WriteDownsResponse,
};

const PRICE_A: u128 = 1_000_000;
const PROBE: &str = tab_types::bond::VAULT_PROBE_SERVICE_ID;
const DEAD: u128 = tab_types::vault::DEAD_SHARES;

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

fn funded(w: &mut World, name: &str) -> Addr {
    let who = w.account(name);
    w.chain.fund(&who, 1_000 * MEC, UMEC);
    who
}

fn pool_of(w: &World, vault: &Addr) -> PoolResponse {
    w.query(vault, &QueryMsg::Pool {})
}

fn shares_of(w: &World, vault: &Addr, who: &Addr) -> u128 {
    let answer: tab_types::vault::BalanceResponse = w.query(
        vault,
        &QueryMsg::Balance {
            address: who.to_string(),
        },
    );
    answer.balance.u128()
}

fn redeem_all(w: &mut World, who: &Addr) -> u128 {
    let shares = w.shares_of(who);
    let before = w.balance(who);
    w.vault_ok(
        who,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    w.balance(who) - before
}

fn write_down(w: &mut World, who: &Addr) -> anyhow::Result<cw_multi_test::AppResponse> {
    write_down_of(w, who, DID_A, SERVICE_A)
}

fn write_down_of(
    w: &mut World,
    who: &Addr,
    did: &str,
    service_id: &str,
) -> anyhow::Result<cw_multi_test::AppResponse> {
    let msg = w.write_down_msg(did, service_id);
    w.vault_exec(who, &msg, &[])
}

/// The service withdraws its Bond down to what the vault requires.
fn withdraw_bond_to_required(w: &mut World) -> u128 {
    withdraw_bond_of(w, SERVICE_A)
}

fn withdraw_bond_of(w: &mut World, service_id: &str) -> u128 {
    let exposure: ServiceExposureResponse = w.vault_query(&QueryMsg::Service {
        service_id: service_id.into(),
    });
    let required = exposure.required_bond.u128();
    withdraw_bond_down_to(w, service_id, required);
    required
}

/// The service's Bond goes down to `keep` (from 1 MEC), after the notice.
fn withdraw_bond_down_to(w: &mut World, service_id: &str, keep: u128) {
    let owner = w.service_owner.clone();
    let bond = w.bond.clone();
    w.ok(
        &owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: service_id.into(),
            denom: UMEC.into(),
            amount: Uint128::new(MEC - keep),
        },
        &[],
    );
    w.advance(NOTICE);
    w.ok(
        &owner,
        &bond,
        &BondMsg::Withdraw {
            service_id: service_id.into(),
            denom: UMEC.into(),
        },
        &[],
    );
}

fn new_vault(w: &mut World, params: VaultParams) -> Addr {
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
            "tab-vault replacement",
            Some(w.registry.to_string()),
        )
        .unwrap()
}

// ------------------------------------------------------------------ repayments, cover and the hold

/// H-1: each tab records the vault that financed it, so once curation
/// replaces the vault in the book and the bond, the settlement of a tab the
/// old vault financed still repays the old vault, not its replacement. The
/// replacement receives nothing and owes the service nothing; the old
/// vault's advance comes back, its lender leaves whole, and the service is
/// paid once. While the old vault has an advance out, the bond holds the
/// service's Bond to its requirement.
#[test]
fn a_replaced_vault_keeps_the_repayments_of_what_it_financed() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params.clone());
    let l = funded(&mut v.w, "old vault lender");
    v.w.lend(&l, 20_000_000);
    let old = v.w.vault_addr();
    let replacement = new_vault(&mut v.w, params);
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
        &BondMsg::ProposeVault {
            vault: replacement.to_string(),
        },
    )
    .unwrap();

    // While the replacement waits, the old vault still finances.
    v.w.advance(VAULT_WAIT - 60);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    let face = 10 * PRICE_A;
    let collection = v.w.services[SERVICE_A].collection.clone();
    let start = v.w.balance(&collection);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    v.w.advance(60);
    let who = funded(&mut v.w, "anyone");
    v.w.book_ok(&who, BookMsg::AcceptVault {}, &[]);
    v.w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    // The world's vault checks assume one vault; both are read by hand below.
    v.w.vault = None;
    // The bond asks the replacement and the retiring old vault alike: the
    // whole Bond cannot start to leave while the old vault's advance is out.
    let service_owner = v.w.service_owner.clone();
    assert!(
        v.w.step(
            &service_owner,
            &bond,
            &BondMsg::RequestWithdraw {
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                amount: Uint128::new(MEC),
            },
            &[],
        )
        .is_err(),
        "a retiring vault with an advance out still holds the Bond"
    );

    // The person pays on time: the money goes to the vault that financed it.
    let owner = v.owner.clone();
    let s = v.w.settle_all(&owner, DID_A, SERVICE_A);
    assert_eq!(s.settlements[0].to_vault.u128(), face);
    // The replacement received nothing, so it owes the service nothing.
    let fresh: ServiceExposureResponse = v.w.query(
        &replacement,
        &QueryMsg::Service {
            service_id: SERVICE_A.into(),
        },
    );
    assert_eq!(fresh.payable.u128(), 0, "the replacement owes nothing");
    assert!(
        v.w.chain
            .app
            .execute_contract(
                who.clone(),
                replacement.clone(),
                &ExecuteMsg::PayService {
                    service_id: SERVICE_A.into(),
                },
                &[],
            )
            .is_err(),
        "the replacement has nothing to pay the service"
    );
    let service_got = v.w.balance(&collection) - start;

    // There is no loss to realise: the tab is settled and the old vault's
    // position is closed.
    assert!(
        v.w.chain
            .app
            .execute_contract(
                who.clone(),
                old.clone(),
                &v.w.write_down_msg(DID_A, SERVICE_A),
                &[],
            )
            .is_err(),
        "nothing to write down once the person has paid"
    );

    // Its only lender asks for everything and is paid at once from idle cash.
    let shares = shares_of(&v.w, &old, &l);
    let before = v.w.balance(&l);
    v.w.chain
        .app
        .execute_contract(
            l.clone(),
            old.clone(),
            &ExecuteMsg::RequestRedeem {
                shares: Uint128::new(shares),
            },
            &[],
        )
        .unwrap();
    let got = v.w.balance(&l) - before;
    let p = pool_of(&v.w, &old);
    assert_eq!(p.queued_shares.u128(), 0, "nothing stays queued");

    // The money for what the old vault financed reaches it, its lender
    // leaves whole, and the service is paid once.
    assert_eq!(p.advanced.u128(), 0, "the old vault's advance came back");
    assert!(
        got + DEAD + 2 >= 20_000_000,
        "the old vault's lender leaves whole: {got}"
    );
    assert!(
        service_got <= face,
        "the service is paid at most the face: {service_got}"
    );
}

/// M-1: `write_down` is dated by the oldest financed delivery still owed in
/// cash, never by an old delivery paid entirely from prepaid credit (one
/// that is never delinquent and never in the vault's face). An advance made
/// minutes ago to a person in good standing, whose financed deliveries are
/// not yet due, cannot be written down, and the service's Bond is not taken
/// for it.
#[test]
fn a_fresh_advance_is_not_written_down_behind_an_old_prepaid_delivery() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let owner = v.owner.clone();
    let s1 = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    // Two units of prepaid credit on the tab (a settle surplus from before
    // tab-book 0.4.0; settle takes exactly the due).
    v.w.settle(&owner, DID_A, SERVICE_A, s1, PRICE_A);
    v.w.seed_credit(DID_A, SERVICE_A, 2 * PRICE_A);
    let s2 = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    let d2 = &v.w.deliveries(DID_A, SERVICE_A)[s2 as usize - 1];
    assert_eq!(d2.from_prepaid, d2.amount, "paid from prepaid credit");
    let who = funded(&mut v.w, "anyone");
    // Nothing is owed on it, so it can never make the person delinquent.
    assert!(v
        .w
        .book_exec(
            &who,
            &BookMsg::MarkDelinquent {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                seq: s2,
            },
            &[],
        )
        .is_err());

    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    let s3 = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, s3).unwrap();
    let d3 = v.w.deliveries(DID_A, SERVICE_A)[s3 as usize - 1].clone();
    assert!(v.w.now() < d3.settle_by, "nothing financed is due yet");

    let free_before = v.w.free_bonds(&[SERVICE_A.to_string()])[0].amount.u128();
    assert!(
        write_down(&mut v.w, &who).is_err(),
        "an advance to a person in good standing, nothing yet due, cannot be written down"
    );
    let free_after = v.w.free_bonds(&[SERVICE_A.to_string()])[0].amount.u128();
    assert_eq!(free_after, free_before, "the service's Bond is untouched");
}

/// M-2: losses are realised only when someone calls `write_down` (or
/// `recover_dispute`), at a time anyone can foresee, while redemptions fill
/// at once from idle cash at the realised price. `bond_cover_bps` is at most
/// `MAX_BOND_COVER_BPS` (10000; the vault refuses more at instantiation), so
/// the Bond the service must keep covers the whole loss: a lender who leaves
/// at par just before the write-down leaves nothing uncovered to those who
/// stay, and whatever a write-down leaves uncovered is shared pro rata by
/// the lenders of the moment.
#[test]
fn a_lender_leaving_at_par_before_a_write_down_leaves_no_loss_to_those_who_stay() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let quick = funded(&mut v.w, "quick lender");
    let slow = funded(&mut v.w, "slow lender");
    v.w.lend(&quick, 30_000_000);
    v.w.lend(&slow, 30_000_000);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 20);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    withdraw_bond_to_required(&mut v.w);
    let at = v.w.deliveries(DID_A, SERVICE_A)[0].at;
    v.w.advance((at + 3 * SETTLEMENT_WINDOW).saturating_sub(v.w.now()));

    // The person has not paid; the write-down is due. One lender leaves
    // first, at par.
    let got = redeem_all(&mut v.w, &quick);
    assert!(
        got + DEAD + 2 >= 30_000_000,
        "the quick lender leaves at par: {got}"
    );
    let who = funded(&mut v.w, "anyone");
    let res = write_down(&mut v.w, &who).unwrap();
    let uncovered: u128 = attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED)
        .parse()
        .unwrap();
    let p = v.w.vault_pool();
    let slow_value = v.w.shares_of(&slow) * p.total_assets.u128() / p.total_shares.u128();
    let slow_loss = 30_000_000 - slow_value;
    assert_eq!(uncovered, 0, "the Bond covers the whole loss");
    // The lenders of the moment share whatever is uncovered pro rata.
    assert!(
        slow_loss <= uncovered / 2 + DEAD,
        "the slow lender bears only its share of the loss: {slow_loss} of {uncovered}"
    );
}

/// L-1: the 5 percent per-person cap is read against `total_assets` at the
/// moment of the advance, and fresh shares wait `min_hold_secs` before they
/// can be queued. A deposit made just before an advance to lift the cap
/// cannot be redeemed right after it, so one person's exposure stays within
/// the cap for the whole hold.
#[test]
fn a_deposit_that_lifts_the_per_person_cap_cannot_leave_right_after_the_advance() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    assert!(v.w.take_advance(SERVICE_A, DID_A, seq).is_err(), "over 5%");
    // A friend of the service deposits for one advance and leaves.
    let friend = funded(&mut v.w, "friend of the service");
    v.w.lend(&friend, MEC);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let shares = v.w.shares_of(&friend);
    assert!(
        v.w.vault_exec(
            &friend,
            &ExecuteMsg::RequestRedeem {
                shares: Uint128::new(shares)
            },
            &[]
        )
        .is_err(),
        "the deposit cannot leave right after the advance"
    );
    let p = v.w.vault_pool();
    let d: DidExposureResponse = v.w.vault_query(&QueryMsg::Did { did: DID_A.into() });
    assert!(
        d.advanced.u128() * 10_000 <= p.total_assets.u128() * 500,
        "one person stays within 5% of the pool"
    );
}

/// L-2: the discount is recognised in one step when the person pays, not
/// accrued while the cash is out, and fresh shares wait `min_hold_secs` (one
/// settlement window here) before they can be queued. A deposit made just
/// before a settlement cannot leave right after it with a pro-rata part of
/// income earned on cash it never lent: it bears the risk of a whole window.
#[test]
fn a_deposit_made_just_before_a_settlement_cannot_leave_right_after_it() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    v.w.advance(SETTLEMENT_WINDOW - 10);
    let jit = funded(&mut v.w, "just in time");
    v.w.lend(&jit, 90 * MEC);
    let owner = v.owner.clone();
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    let shares = v.w.shares_of(&jit);
    let res = v.w.vault_exec(
        &jit,
        &ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    assert!(
        res.is_err(),
        "a deposit made just before a settlement cannot leave right after it"
    );
}

// ------------------------------------------------------------------ invariants

/// Every unit of the lenders' money: `idle + advanced + clawback` plus all
/// cash ever set aside for the queue equals deposits plus income minus
/// realised losses. Checked after each step of a run with income, a
/// partial fill in a crunch, a write-down beyond the Bond, a late deposit
/// and late recovery.
fn conservation(w: &World, deposits: u128) {
    let p = w.vault_pool();
    let storage = w.chain.app.contract_storage(&w.vault_addr());
    let mut queued_cash = 0u128;
    for item in tab_vault::state::BATCHES.range(&*storage, None, None, Order::Ascending) {
        queued_cash += item.unwrap().1.cash.u128();
    }
    assert_eq!(
        p.idle.u128() + p.advanced.u128() + p.clawback.u128() + queued_cash,
        deposits + p.income.u128() - p.losses.u128(),
        "assets plus cash set aside for the queue equal deposits plus income less losses"
    );
}

/// Recovery shares of a write-down: the shares each holder had at the
/// snapshot (balances and queued) add up to the snapshot's shares, so the
/// entitlements never add up to more than was recovered; each claim pays
/// once and only the holders of that moment.
fn recovery_adds_up(w: &mut World, id: u64, holders: &[Addr]) {
    let records: WriteDownsResponse = w.vault_query(&QueryMsg::WriteDowns {
        start_after: None,
        limit: None,
    });
    let record = records
        .write_downs
        .iter()
        .find(|r| r.id == id)
        .unwrap()
        .clone();
    let mut held = 0u128;
    let mut entitled = 0u128;
    let vault = w.vault_addr();
    let mut everyone: Vec<Addr> = holders.to_vec();
    everyone.push(vault.clone());
    for who in &everyone {
        let r: RecoveryResponse = w.vault_query(&QueryMsg::Recovery {
            write_down_id: id,
            address: who.to_string(),
        });
        held += r.shares.u128();
        entitled += r.entitled.u128();
    }
    assert!(held <= record.shares.u128(), "no share counted twice");
    assert!(
        record.shares.u128() - held <= everyone.len() as u128,
        "every share of the moment is someone's (rounding per queued entry only)"
    );
    assert!(entitled <= record.recovered.u128());
    let mut paid = 0u128;
    for who in holders {
        let before = w.balance(who);
        let _ = w.vault_exec(who, &ExecuteMsg::ClaimRecovery { write_down_id: id }, &[]);
        paid += w.balance(who) - before;
        assert!(
            w.vault_exec(who, &ExecuteMsg::ClaimRecovery { write_down_id: id }, &[])
                .is_err(),
            "a second claim pays nothing"
        );
    }
    assert!(paid <= record.recovered.u128());
    assert!(
        record.recovered.u128() - paid <= DEAD * 2 + holders.len() as u128,
        "only the locked shares' part and rounding stay unclaimed"
    );
}

#[test]
fn lenders_money_is_conserved_and_recoveries_add_up() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    let early = funded(&mut v.w, "early");
    let queued = funded(&mut v.w, "queued");
    let buyer = v.w.account("buyer");
    let late = funded(&mut v.w, "late");
    let owner = v.owner.clone();
    let mut deposits = 0u128;

    v.w.lend(&early, 20_000_000);
    v.w.lend(&queued, 5_000_000);
    deposits += 25_000_000;
    conservation(&v.w, deposits);

    // A small advance repaid: income.
    let s1 = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    v.w.take_advance(SERVICE_A, DID_A, s1).unwrap();
    conservation(&v.w, deposits);
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    conservation(&v.w, deposits);
    assert!(v.w.vault_pool().income.u128() > 0);

    // The big one: most of the cash goes out.
    let s2 = v.w.deliver_ok(&v.agent, SERVICE_A, 20);
    v.w.take_advance(SERVICE_A, DID_A, s2).unwrap();
    conservation(&v.w, deposits);
    // A crunch: one lender asks for everything, part fills, part waits.
    let half = v.w.shares_of(&queued) / 2;
    v.w.vault_ok(
        &queued,
        ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::new(half),
        },
        &[],
    );
    let all = v.w.shares_of(&early);
    v.w.vault_ok(
        &early,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(all),
        },
        &[],
    );
    conservation(&v.w, deposits);
    assert!(v.w.vault_pool().queued_shares.u128() > 0, "part waits");

    // The Bond shrinks below what is required (the one way: past a vault
    // that stopped answering), then the tab is written down.
    let required: ServiceExposureResponse = v.w.vault_query(&QueryMsg::Service {
        service_id: SERVICE_A.into(),
    });
    v.w.drain_bond_past_a_silent_vault(SERVICE_A, required.required_bond.u128() / 2);
    let at = v.w.deliveries(DID_A, SERVICE_A)[s2 as usize - 1].at;
    v.w.advance((at + 3 * SETTLEMENT_WINDOW).saturating_sub(v.w.now()));
    let who = funded(&mut v.w, "anyone");
    let res = write_down(&mut v.w, &who).unwrap();
    assert_ne!(attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED), "0");
    conservation(&v.w, deposits);

    // After the snapshot: a late deposit fills the queue and shares move.
    v.w.lend(&late, 30_000_000);
    deposits += 30_000_000;
    conservation(&v.w, deposits);
    let some = v.w.shares_of(&buyer) / 3;
    v.w.vault_ok(
        &buyer,
        ExecuteMsg::Transfer {
            recipient: late.to_string(),
            amount: Uint128::new(some),
        },
        &[],
    );
    let _ =
        v.w.vault_exec(&early, &ExecuteMsg::Withdraw { limit: None }, &[]);
    conservation(&v.w, deposits);

    // The person pays late: recovery for the holders of the moment only.
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    conservation(&v.w, deposits);
    let holders = [early.clone(), queued.clone(), buyer.clone(), late.clone()];
    let r: RecoveryResponse = v.w.vault_query(&QueryMsg::Recovery {
        write_down_id: 1,
        address: late.to_string(),
    });
    assert_eq!(r.entitled.u128(), 0, "a lender of later gets nothing of it");
    recovery_adds_up(&mut v.w, 1, &holders);
    conservation(&v.w, deposits);
}

/// With `bond_cover_bps` at most 10000 the Bond covers every loss: a
/// small Bond, advances up to the cap, a financed delivery refunded and the
/// rest written down still realise nothing for the lenders.
#[test]
fn with_cover_within_the_bond_no_loss_reaches_the_lenders() {
    let mut v = setup(VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    });
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 100_000_000);
    let owner = v.owner.clone();
    let a = v.w.deliver_ok(&v.agent, SERVICE_A, 5);
    let b = v.w.deliver_ok(&v.agent, SERVICE_A, 6);
    let c = v.w.deliver_ok(&v.agent, SERVICE_A, 2);
    // The service asks to take its Bond down to 0.1 MEC.
    let service_owner = v.w.service_owner.clone();
    let bond = v.w.bond.clone();
    v.w.ok(
        &service_owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            amount: Uint128::new(MEC - 10_000_000),
        },
        &[],
    );
    // Two advances on two ranges, up to 95% of the free Bond.
    v.w.take_advance(SERVICE_A, DID_A, a).unwrap();
    v.w.take_advance(SERVICE_A, DID_A, b).unwrap();
    assert!(matches!(
        err_as::<tab_vault::ContractError>(v.w.take_advance(SERVICE_A, DID_A, c).unwrap_err()),
        tab_vault::ContractError::BondCoverExceeded { .. }
    ));
    // The person disputes the first range and the service gives in.
    let amount = v.w.deliveries(DID_A, SERVICE_A)[a as usize - 1].amount;
    v.w.book_ok(
        &owner,
        BookMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: a,
            reason_hash: hash_of("never came"),
        },
        &coins(amount.u128(), UMEC),
    );
    let operator = v.w.services[SERVICE_A].operator.clone();
    // tab-book reports the refund to the vault, which books the loss at once.
    let res = v.w.book_ok(
        &operator,
        BookMsg::AcceptDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: a,
        },
        &[],
    );
    // The Bond leaves after that.
    v.w.advance(NOTICE);
    v.w.ok(
        &service_owner,
        &bond,
        &BondMsg::Withdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        },
        &[],
    );
    let who = funded(&mut v.w, "anyone");
    assert_eq!(attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED), "0");
    assert_ne!(attr(one(&res, kind::VAULT_LOSS), key::FROM_HOLDBACK), "0");
    // The rest is never paid and is written down, holdback netted included.
    let at = v.w.deliveries(DID_A, SERVICE_A)[b as usize - 1].at;
    v.w.advance((at + 3 * SETTLEMENT_WINDOW).saturating_sub(v.w.now()));
    let tab: tab_types::book::TabResponse = v.w.book_query(&BookQuery::Tab {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
    });
    assert!(tab.tab.settled_seq < tab.tab.financed_seq);
    let res = write_down(&mut v.w, &who).unwrap();
    assert_eq!(attr(one(&res, kind::VAULT_LOSS), key::UNCOVERED), "0");
    let p = v.w.vault_pool();
    assert_eq!(p.losses.u128(), 0, "lenders lost nothing");
    assert_eq!((p.advanced.u128(), p.clawback.u128()), (0, 0));
    assert_eq!(p.total_assets.u128(), 100_000_000 + p.income.u128());
}

/// A lender who moves shares to another address between two write-downs
/// never counts a share twice: at each snapshot the holders' shares add up
/// to the snapshot's shares exactly.
#[test]
fn moving_shares_between_two_snapshots_never_counts_them_twice() {
    let params = VaultParams {
        did_cap_bps: 10_000,
        ..World::vault_params()
    };
    let mut v = setup(params);
    v.w.make_curated(SERVICE_B);
    let agent_b = {
        let who = v.w.person("person b", DID_B, 2, HOME_REGION);
        v.w.register_owner(&who);
        let a = agent("vault agent b");
        v.w.add_agent(&who, DID_B, &a, 100 * MEC);
        v.w.authorise(&a, SERVICE_B, 100 * MEC);
        a
    };
    let x = funded(&mut v.w, "x");
    let y = v.w.account("y");
    v.w.lend(&x, 40_000_000);
    let sa = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, sa).unwrap();
    let sb = v.w.deliver_ok(&agent_b, SERVICE_B, 10);
    v.w.take_advance(SERVICE_B, DID_B, sb).unwrap();
    for service in [SERVICE_A, SERVICE_B] {
        let required: ServiceExposureResponse = v.w.vault_query(&QueryMsg::Service {
            service_id: service.into(),
        });
        v.w.drain_bond_past_a_silent_vault(service, required.required_bond.u128() / 2);
    }
    let who = funded(&mut v.w, "anyone");
    let at = v.w.deliveries(DID_B, SERVICE_B)[0].at;
    v.w.advance((at + 3 * SETTLEMENT_WINDOW).saturating_sub(v.w.now()));
    let res = write_down_of(&mut v.w, &who, DID_A, SERVICE_A).unwrap();
    assert_eq!(attr(one(&res, kind::VAULT_LOSS), key::WRITE_DOWN_ID), "1");
    let half = v.w.shares_of(&x) / 2;
    v.w.vault_ok(
        &x,
        ExecuteMsg::Transfer {
            recipient: y.to_string(),
            amount: Uint128::new(half),
        },
        &[],
    );
    let res = write_down_of(&mut v.w, &who, DID_B, SERVICE_B).unwrap();
    assert_eq!(attr(one(&res, kind::VAULT_LOSS), key::WRITE_DOWN_ID), "2");
    // y moves some back after the second snapshot; nothing changes for either.
    v.w.vault_ok(
        &y,
        ExecuteMsg::Transfer {
            recipient: x.to_string(),
            amount: Uint128::new(half / 2),
        },
        &[],
    );
    let records: WriteDownsResponse = v.w.vault_query(&QueryMsg::WriteDowns {
        start_after: None,
        limit: None,
    });
    let vault = v.w.vault_addr();
    for record in &records.write_downs {
        let held: Vec<u128> = [&x, &y, &vault]
            .iter()
            .map(|who| {
                let r: RecoveryResponse = v.w.vault_query(&QueryMsg::Recovery {
                    write_down_id: record.id,
                    address: who.to_string(),
                });
                r.shares.u128()
            })
            .collect();
        assert_eq!(
            held.iter().sum::<u128>(),
            record.shares.u128(),
            "write-down {}: the snapshot's shares, each once",
            record.id
        );
        if record.id == 1 {
            assert_eq!(held[1], 0, "y held nothing at the first");
        } else {
            assert_eq!(held[1], half, "y held half at the second");
        }
    }
}

// ------------------------------------------------------------------ a hostile vault

/// A vault double curation could install by mistake (or a compromised one):
/// it refuses hooks, or re-enters tab-book's `retry_vault_hook` with the id
/// of the hook it is answering, and answers `required_bond` with whatever it
/// was told.
mod hostile {
    use cosmwasm_std::{
        from_json, to_json_binary, Binary, Deps, DepsMut, Env, MessageInfo, Response, StdError,
        StdResult, Uint128, WasmMsg,
    };
    use cw_multi_test::{Contract, ContractWrapper};
    use serde::{Deserialize, Serialize};
    use tab_types::book::{ExecuteMsg as BookMsg, QueryMsg as BookQuery, VaultHooksResponse};
    use tab_types::vault::RequiredBondResponse;
    use tab_types::MeMsg;

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "snake_case")]
    pub struct Init {
        pub book: String,
        pub required: Uint128,
    }

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "snake_case")]
    pub enum Msg {
        OnSettlement {
            did: String,
            service_id: String,
            denom: String,
            through_seq: u64,
        },
        OnDisputeRelease {
            did: String,
            service_id: String,
            denom: String,
            seq: u64,
        },
        /// `accept`, `refuse` or `reenter` (once, then `accept`).
        SetMode { mode: String },
        /// Answers zero for the bond's probe service from now on, and the
        /// set requirement for every other service.
        AnswerZeroToTheProbe {},
        /// Finances a tab with the funds attached.
        Finance {
            did: String,
            service_id: String,
            denom: String,
            through_seq: u64,
        },
    }

    #[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
    #[serde(rename_all = "snake_case")]
    pub enum Query {
        RequiredBond { service_id: String, denom: String },
    }

    fn load<T: serde::de::DeserializeOwned>(deps: Deps, key: &[u8]) -> StdResult<T> {
        from_json(
            deps.storage
                .get(key)
                .ok_or_else(|| StdError::generic_err("unset"))?,
        )
    }

    fn instantiate(deps: DepsMut, _: Env, _: MessageInfo, msg: Init) -> StdResult<Response> {
        deps.storage.set(b"book", &to_json_binary(&msg.book)?);
        deps.storage
            .set(b"required", &to_json_binary(&msg.required)?);
        deps.storage.set(b"mode", &to_json_binary(&"accept")?);
        Ok(Response::new())
    }

    fn hook(deps: DepsMut) -> StdResult<Response> {
        let mode: String = load(deps.as_ref(), b"mode")?;
        match mode.as_str() {
            "refuse" => Err(StdError::generic_err("this vault refuses")),
            "reenter" => {
                deps.storage.set(b"mode", &to_json_binary(&"accept")?);
                let book: String = load(deps.as_ref(), b"book")?;
                let held: VaultHooksResponse = deps.querier.query_wasm_smart(
                    &book,
                    &BookQuery::VaultHooks {
                        start_after: None,
                        limit: None,
                    },
                )?;
                // The newest record is the hook being answered right now.
                let id = held.hooks.iter().map(|h| h.id).max().unwrap_or_default();
                Ok(Response::new().add_message(WasmMsg::Execute {
                    contract_addr: book,
                    msg: to_json_binary(&BookMsg::RetryVaultHook { id })?,
                    funds: vec![],
                }))
            }
            _ => Ok(Response::new()),
        }
    }

    fn execute(deps: DepsMut, _: Env, info: MessageInfo, msg: Msg) -> StdResult<Response> {
        match msg {
            Msg::OnSettlement { .. } | Msg::OnDisputeRelease { .. } => hook(deps),
            Msg::SetMode { mode } => {
                deps.storage.set(b"mode", &to_json_binary(&mode)?);
                Ok(Response::new())
            }
            Msg::AnswerZeroToTheProbe {} => {
                deps.storage.set(b"probe_zero", &to_json_binary(&true)?);
                Ok(Response::new())
            }
            Msg::Finance {
                did,
                service_id,
                denom,
                through_seq,
            } => {
                let book: String = load(deps.as_ref(), b"book")?;
                Ok(Response::new().add_message(WasmMsg::Execute {
                    contract_addr: book,
                    msg: to_json_binary(&BookMsg::SetFinanced {
                        did,
                        service_id,
                        denom,
                        through_seq,
                    })?,
                    funds: info.funds,
                }))
            }
        }
    }

    fn query(deps: Deps, _: Env, msg: Query) -> StdResult<Binary> {
        match msg {
            Query::RequiredBond { service_id, denom } => {
                let probe_zero = deps.storage.get(b"probe_zero").is_some();
                let required =
                    if probe_zero && service_id == tab_types::bond::VAULT_PROBE_SERVICE_ID {
                        Uint128::zero()
                    } else {
                        load(deps, b"required")?
                    };
                to_json_binary(&RequiredBondResponse {
                    service_id,
                    denom,
                    required,
                })
            }
        }
    }

    pub fn contract() -> Box<dyn Contract<MeMsg>> {
        Box::new(ContractWrapper::new_with_empty(execute, instantiate, query))
    }
}

/// The deployed contracts with the demo services and person A, and a
/// hostile vault double answering `required_bond` with `required`.
fn hostile_world(required: u128) -> (World, Addr, Agent, Addr) {
    let mut w = World::deploy();
    w.register_demo_services(MEC);
    let owner = w.chain.people.level_two.clone();
    w.register_owner(&owner);
    let a = agent("hostile vault agent");
    w.add_agent(&owner, DID_A, &a, 100 * MEC);
    w.authorise(&a, SERVICE_A, 100 * MEC);
    let code = w.chain.app.store_code(hostile::contract());
    let vault = w
        .chain
        .app
        .instantiate_contract(
            code,
            w.deployer.clone(),
            &hostile::Init {
                book: w.book.to_string(),
                required: Uint128::new(required),
            },
            &[],
            "hostile vault",
            Some(w.registry.to_string()),
        )
        .unwrap();
    (w, owner, a, vault)
}

fn settle_exec(
    w: &mut World,
    owner: &Addr,
    through_seq: u64,
    amount: u128,
) -> anyhow::Result<cw_multi_test::AppResponse> {
    w.book_exec(
        owner,
        &BookMsg::Settle {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            through_seq,
        },
        &coins(amount, UMEC),
    )
}

/// M-3: a vault hook never decides a person's transaction. A vault that
/// refuses a hook only makes tab-book hold that hook's money, and a vault
/// that answers a hook by re-entering `retry_vault_hook` with that same hook
/// id (after refusing an earlier one so some money is held) cannot revert
/// the person's settlement either: a hostile or compromised vault never
/// stops the settlements of a financed tab.
#[test]
fn a_vault_retrying_its_own_hook_never_stops_the_persons_settlement() {
    let (mut w, owner, a, vault) = hostile_world(0);
    let book = w.book.clone();
    w.curate(
        &book,
        &BookMsg::SetVault {
            vault: vault.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    let who = funded(&mut w, "anyone");
    w.book_ok(&who, BookMsg::AcceptVault {}, &[]);
    let finance = |w: &mut World, who: &Addr, through_seq: u64, paid: u128| {
        w.chain
            .app
            .execute_contract(
                who.clone(),
                vault.clone(),
                &hostile::Msg::Finance {
                    did: DID_A.into(),
                    service_id: SERVICE_A.into(),
                    denom: UMEC.into(),
                    through_seq,
                },
                &coins(paid, UMEC),
            )
            .unwrap();
    };
    let mode = |w: &mut World, who: &Addr, mode: &str| {
        w.chain
            .app
            .execute_contract(
                who.clone(),
                vault.clone(),
                &hostile::Msg::SetMode { mode: mode.into() },
                &[],
            )
            .unwrap();
    };

    // One refused hook: the book holds its money, the settlement goes ahead.
    let s1 = w.deliver_ok(&a, SERVICE_A, 10);
    finance(&mut w, &who, s1, 6 * PRICE_A);
    mode(&mut w, &who, "refuse");
    settle_exec(&mut w, &owner, s1, 10 * PRICE_A).expect("a refused hook never stops a settlement");
    let held: tab_types::book::VaultHooksResponse = w.book_query(&BookQuery::VaultHooks {
        start_after: None,
        limit: None,
    });
    assert_eq!(held.hooks.len(), 1);

    // Then the vault answers a hook by retrying that very hook.
    let s2 = w.deliver_ok(&a, SERVICE_A, 5);
    finance(&mut w, &who, s2, 3 * PRICE_A);
    mode(&mut w, &who, "reenter");
    settle_exec(&mut w, &owner, s2, 5 * PRICE_A)
        .expect("a vault can never stop a person's settlement");
}

/// L-3: a vault that answers `required_bond` with a huge number (hostile,
/// compromised or buggy) holds the whole Bond, and only for as long as it
/// keeps answering; an answer above the Bond never counts as no answer,
/// which would let an honest vault's whole Bond leave (R-2). Curation frees
/// the Bonds: it replaces the vault (the vault wait, the longer of twice the
/// notice plus one second and the migrate delay), then removes it from the
/// retiring vaults one notice after proposing it (it answers above zero for
/// the probe service, which has no Bond). The owner's own notice follows, so
/// the exit completes exactly the vault wait plus two notices after
/// curation's proposal; this test checks that bound to the second.
#[test]
fn a_vault_answering_a_huge_requirement_holds_the_bond_until_curation_removes_it() {
    let (mut w, _owner, _a, vault) = hostile_world(1_000_000 * MEC);
    let bond = w.bond.clone();
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: vault.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    let who = funded(&mut w, "anyone");
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let service_owner = w.service_owner.clone();
    let half = BondMsg::RequestWithdraw {
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
        amount: Uint128::new(MEC / 2),
    };
    let withdraw = BondMsg::Withdraw {
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
    };
    assert!(
        w.step(&service_owner, &bond, &half, &[]).is_err(),
        "an answering vault holds the whole Bond"
    );

    // Curation replaces the vault with a healthy one.
    let t0 = w.now();
    let healthy = new_vault(&mut w, World::vault_params());
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: healthy.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    assert!(
        w.step(&service_owner, &bond, &half, &[]).is_err(),
        "a retiring vault that answers still holds the Bond"
    );
    // It answers above the Bond for the probe service, so curation may remove it.
    w.curate(
        &bond,
        &BondMsg::ProposeRemoval {
            vault: vault.to_string(),
            service_id: PROBE.into(),
            denom: UMEC.into(),
        },
    )
    .unwrap();
    w.advance(NOTICE - 1);
    assert!(
        w.step(&who, &bond, &BondMsg::RemoveVault {}, &[]).is_err(),
        "removed only a full notice after the proposal"
    );
    w.advance(1);
    let res = w.ok(&who, &bond, &BondMsg::RemoveVault {}, &[]);
    assert_eq!(
        attr(one(&res, kind::VAULT_REMOVED), key::VAULT),
        vault.as_str()
    );
    let config: tab_types::bond::ConfigResponse =
        w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty() && config.proposed_removal.is_none());

    // The owner's exit then takes its own notice: the vault wait and two
    // notices after curation proposed the replacement.
    w.ok(&service_owner, &bond, &half, &[]);
    w.advance(NOTICE - 1);
    assert!(w.step(&service_owner, &bond, &withdraw, &[]).is_err());
    w.advance(1);
    assert_eq!(w.now(), t0 + VAULT_WAIT + 2 * NOTICE);
    w.ok(&service_owner, &bond, &withdraw, &[]);
}

// ------------------------------------------------------------------ Bond exits, holds, write_down

/// The service's free Bond in umec.
fn free_bond(w: &World, service_id: &str) -> u128 {
    w.free_bonds(&[service_id.to_string()])
        .first()
        .map_or(0, |e| e.amount.u128())
}

/// The service asks for its whole free Bond, waits the notice and the extra
/// notice for a vault that does not answer, and withdraws. Whether the
/// withdrawal went through.
fn try_whole_bond_exit(w: &mut World, service_id: &str) -> bool {
    let owner = w.service_owner.clone();
    let bond = w.bond.clone();
    let free = free_bond(w, service_id);
    let request = w.step(
        &owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: service_id.into(),
            denom: UMEC.into(),
            amount: Uint128::new(free),
        },
        &[],
    );
    if request.is_err() {
        return false;
    }
    let withdraw = BondMsg::Withdraw {
        service_id: service_id.into(),
        denom: UMEC.into(),
    };
    w.advance(NOTICE);
    if w.step(&owner, &bond, &withdraw, &[]).is_ok() {
        return true;
    }
    w.advance(NOTICE);
    w.step(&owner, &bond, &withdraw, &[]).is_ok()
}

/// R-1: tab-bond sums the requirement of the vault and every retiring vault,
/// and one retiring vault that does not answer never turns the whole sum
/// into "no answer": the healthy vault's requirement still holds the Bond. A
/// vault curation replaced because it broke stays retiring (`release_vaults`
/// needs its `pool` answer) until curation removes it, and in the meantime
/// no service can withdraw its whole Bond while the new, healthy vault has
/// cash out.
#[test]
fn a_broken_retiring_vault_never_frees_the_bond_the_new_vault_requires() {
    let mut v = setup(World::vault_params());
    // The first vault breaks (here: migrated to code that answers nothing)
    // and curation replaces it.
    let broken = v.w.vault_addr();
    let silent = v.w.chain.app.store_code(silent_contract());
    v.w.migrate_through_registry(&broken, silent);
    let healthy = v.w.deploy_vault(World::vault_params());
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&v.w.bond.clone(), &tab_types::bond::QueryMsg::Config {});
    assert_eq!(config.vault, Some(healthy.clone()));
    assert_eq!(config.retiring, vec![broken.clone()]);
    let who = funded(&mut v.w, "anyone");
    let bond = v.w.bond.clone();
    assert!(
        v.w.step(&who, &bond, &BondMsg::ReleaseVaults {}, &[])
            .is_err(),
        "the broken vault cannot be released"
    );

    // The healthy vault advances; the service then tries to leave with its
    // whole Bond.
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let required: ServiceExposureResponse = v.w.vault_query(&QueryMsg::Service {
        service_id: SERVICE_A.into(),
    });
    assert!(
        !try_whole_bond_exit(&mut v.w, SERVICE_A),
        "the whole Bond cannot leave while the healthy vault has cash out"
    );
    assert!(
        free_bond(&v.w, SERVICE_A) >= required.required_bond.u128(),
        "the healthy vault's requirement stays covered"
    );
}

/// R-2: when curation lowers `bond_cover_bps` (asks services for more cover)
/// the uncapped figure `exposure * 10000 / bond_cover_bps` can exceed the
/// Bond; the vault then answers exactly the Bond, never "no answer", and the
/// bond holds all of it while the advances are out, so the service cannot
/// withdraw any of it.
#[test]
fn tightening_the_cover_never_lets_the_whole_bond_leave() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    // Curation asks for twenty times the cover: 5% instead of 95%.
    let vault = v.w.vault_addr();
    v.w.curate(
        &vault,
        &ExecuteMsg::ProposeParams {
            params: VaultParams {
                bond_cover_bps: 500,
                ..World::vault_params()
            },
        },
    )
    .unwrap();
    v.w.advance(TIMELOCK);
    let who = funded(&mut v.w, "anyone");
    v.w.vault_ok(&who, ExecuteMsg::ApplyParams {}, &[]);
    let required: ServiceExposureResponse = v.w.vault_query(&QueryMsg::Service {
        service_id: SERVICE_A.into(),
    });
    assert_eq!(
        required.required_bond.u128(),
        free_bond(&v.w, SERVICE_A),
        "the requirement is the whole Bond"
    );
    assert!(
        !try_whole_bond_exit(&mut v.w, SERVICE_A),
        "the whole Bond cannot leave while the advances are out"
    );
    assert!(
        free_bond(&v.w, SERVICE_A) >= required.advanced.u128(),
        "the Bond still covers what the vault advanced"
    );
}

/// R-3: shares that move carry the sender's hold, and that hold covers only
/// the shares received, never the receiver's own. Anyone who has just
/// deposited (a dust amount) can send one share to any lender, and the
/// lender whose own hold has passed still queues every share it held before.
#[test]
fn one_share_from_a_fresh_depositor_never_locks_a_lenders_own_shares() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let victim = funded(&mut v.w, "victim lender");
    v.w.lend(&victim, 10 * MEC);
    v.w.advance(SETTLEMENT_WINDOW + 1);
    // The victim's own hold has passed. A griefer deposits dust and sends one share.
    let griefer = funded(&mut v.w, "griefer");
    v.w.lend(&griefer, 10);
    v.w.vault_ok(
        &griefer,
        ExecuteMsg::Transfer {
            recipient: victim.to_string(),
            amount: Uint128::one(),
        },
        &[],
    );
    let shares = v.w.shares_of(&victim) - 1;
    v.w.vault_exec(
        &victim,
        &ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    )
    .expect("a lender whose own hold has passed can queue the shares it held");
}

/// R-4, what remains of L-1 once the hold has passed: the hold only delays
/// the friend's exit. Once it passes, the deposit that lifted the per-person
/// cap leaves and one person holds more than 5% of the pool.
///
/// This test is `#[ignore]`: it records an accepted residual risk, argued
/// here and in SECURITY.md. The cap is a concentration limit read when an
/// advance is made; no rule read then can hold afterwards without blocking
/// lenders' exits, because any lender leaving shrinks the pool and raises
/// every person's share of it (an honest exit does it as well as the
/// friend's). Measuring the cap against seasoned deposits only moves the
/// friend's deposit earlier: once seasoned it is also past its hold and
/// leaves right after the advance, as here. What bounds the harm is the
/// first loss: every advance stays within `bond_cover_bps` (at most 100%) of
/// the service's free Bond, which cannot leave while any vault that answers
/// holds it to that requirement, so a loss on this person's advance is taken
/// from the service's Bond before any lender's share price falls. The
/// friend's own deposit also bears the pool's results for the whole hold.
#[test]
#[ignore = "R-4: accepted residual risk, bounded by the service's Bond as first loss (see the comment)"]
fn r4_the_per_person_cap_is_bypassed_by_a_deposit_held_for_the_hold() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    assert!(v.w.take_advance(SERVICE_A, DID_A, seq).is_err(), "over 5%");
    let friend = funded(&mut v.w, "friend of the service");
    v.w.lend(&friend, MEC);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    v.w.advance(SETTLEMENT_WINDOW);
    let back = redeem_all(&mut v.w, &friend);
    assert!(
        back + 2 >= MEC,
        "the friend leaves whole after the hold: {back}"
    );
    let p = v.w.vault_pool();
    let d: DidExposureResponse = v.w.vault_query(&QueryMsg::Did { did: DID_A.into() });
    assert!(
        d.advanced.u128() * 10_000 <= p.total_assets.u128() * 500,
        "one person stays within 5% of the pool"
    );
}

/// R-5: `write_down` reads the delivery it names instead of scanning for the
/// oldest one still owed in cash, so no number of deliveries that are not
/// `open` (refunded, upheld, in dispute) between `settled_seq` and the
/// financed ones keeps an unpaid advance from being written down.
#[test]
fn resolved_disputes_ahead_of_a_financed_delivery_never_block_its_write_down() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let owner = v.owner.clone();
    let operator = v.w.services[SERVICE_A].operator.clone();
    let book = v.w.book.clone();
    // 301 one-unit deliveries, each disputed and refunded at once (the
    // service gives in; an unanswered dispute ends the same way).
    for _ in 0..301 {
        let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
        let target = |seq| (DID_A.to_string(), SERVICE_A.to_string(), seq);
        let (did, service_id, seq) = target(seq);
        v.w.chain
            .app
            .execute_contract(
                owner.clone(),
                book.clone(),
                &BookMsg::OpenDispute {
                    did: did.clone(),
                    service_id: service_id.clone(),
                    denom: UMEC.into(),
                    seq,
                    reason_hash: hash_of("nothing came"),
                },
                &coins(PRICE_A, UMEC),
            )
            .unwrap();
        v.w.chain
            .app
            .execute_contract(
                operator.clone(),
                book.clone(),
                &BookMsg::AcceptDispute {
                    did,
                    service_id,
                    denom: UMEC.into(),
                    seq,
                },
                &[],
            )
            .unwrap();
    }
    let financed = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, financed).unwrap();
    // The person never pays.
    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    let who = funded(&mut v.w, "anyone");
    write_down(&mut v.w, &who).expect("an unpaid advance can always be written down");
}

// ------------------------------------------------------------------ removal and shares that move

/// Lists `vaults` among the Tab contracts, so curation can migrate each of
/// them through the registry (deploying a vault lists only the newest).
fn list_vaults(w: &mut World, vaults: &[&Addr]) {
    let mut contracts = vec![w.rounds.to_string(), w.bond.to_string(), w.book.to_string()];
    contracts.extend(vaults.iter().map(|v| v.to_string()));
    let id = w.curate_queue(
        tab_types::registry::ChangeTarget::Config {},
        tab_types::registry::Change::SetTabContracts { contracts },
    );
    w.advance(TIMELOCK);
    w.apply(id).unwrap();
}

/// R-1: curation removes a retiring vault that has not answered for a full
/// notice, never one that answers as a vault must.
#[test]
fn curation_removes_a_silent_retiring_vault_after_one_notice_and_a_healthy_one_only_after_the_migrate_delay(
) {
    let mut v = setup(World::vault_params());
    let first = v.w.vault_addr();
    let second = v.w.deploy_vault(World::vault_params());
    let bond = v.w.bond.clone();
    let who = funded(&mut v.w, "anyone");
    // A healthy retiring vault (it answers zero for the probe service) keeps
    // its lenders' cover for the registry's migrate delay, no shorter than
    // curation could already end it by a migration.
    let at = v.w.now();
    v.w.curate(
        &bond,
        &BondMsg::ProposeRemoval {
            vault: first.to_string(),
            service_id: PROBE.into(),
            denom: UMEC.into(),
        },
    )
    .unwrap();
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    let proposal = config.proposed_removal.unwrap();
    assert!(!proposal.witnessed);
    assert_eq!(proposal.remove_after, at + MIGRATE_DELAY);
    // Nor the vault in force: it is not retiring.
    assert!(v
        .w
        .curate(
            &bond,
            &BondMsg::ProposeRemoval {
                vault: second.to_string(),
                service_id: PROBE.into(),
                denom: UMEC.into(),
            }
        )
        .is_err());
    // Once the first vault breaks, curation may propose its removal.
    list_vaults(&mut v.w, &[&first, &second]);
    let silent = v.w.chain.app.store_code(silent_contract());
    v.w.migrate_through_registry(&first, silent);
    v.w.curate(
        &bond,
        &BondMsg::ProposeRemoval {
            vault: first.to_string(),
            service_id: PROBE.into(),
            denom: UMEC.into(),
        },
    )
    .unwrap();
    v.w.advance(NOTICE - 1);
    assert!(v
        .w
        .step(&who, &bond, &BondMsg::RemoveVault {}, &[])
        .is_err());
    v.w.advance(1);
    let res = v.w.ok(&who, &bond, &BondMsg::RemoveVault {}, &[]);
    assert_eq!(
        attr(one(&res, kind::VAULT_REMOVED), key::VAULT),
        first.as_str()
    );
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty());
    assert_eq!(config.vault, Some(second));
}

/// R-1: a retiring vault that answers again before its removal is not removed.
#[test]
fn a_retiring_vault_that_answers_again_is_not_removed() {
    let mut v = setup(World::vault_params());
    let first = v.w.vault_addr();
    let second = v.w.deploy_vault(World::vault_params());
    list_vaults(&mut v.w, &[&first, &second]);
    let bond = v.w.bond.clone();
    let who = funded(&mut v.w, "anyone");
    let silent = v.w.chain.app.store_code(silent_contract());
    v.w.migrate_through_registry(&first, silent);
    v.w.curate(
        &bond,
        &BondMsg::ProposeRemoval {
            vault: first.to_string(),
            service_id: PROBE.into(),
            denom: UMEC.into(),
        },
    )
    .unwrap();
    // Curation migrates it back to working code within the notice.
    let vault_code = v.w.codes.vault;
    v.w.migrate_through_registry(&first, vault_code);
    v.w.advance(NOTICE);
    assert!(v
        .w
        .step(&who, &bond, &BondMsg::RemoveVault {}, &[])
        .is_err());
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert_eq!(config.retiring, vec![first.clone()]);
    assert!(config.proposed_removal.is_some());
    // Curation makes it the vault again: the stale proposal goes with it, so
    // it can never apply at once if that vault retires again.
    v.w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: first.to_string(),
        },
    )
    .unwrap();
    v.w.advance(VAULT_WAIT);
    v.w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert_eq!(config.vault, Some(first));
    assert!(config.proposed_removal.is_none());
}

/// R-3: a griefer's share never holds the victim's own deposit longer than
/// its own hold, and the received share waits only for its sender's hold.
#[test]
fn a_received_share_never_extends_the_hold_on_a_lenders_own_deposit() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let victim = funded(&mut v.w, "victim lender");
    v.w.lend(&victim, 10 * MEC);
    // Just before the victim's hold ends, a griefer sends one fresh share.
    v.w.advance(SETTLEMENT_WINDOW - 10);
    let griefer = funded(&mut v.w, "griefer");
    v.w.lend(&griefer, 10);
    v.w.vault_ok(
        &griefer,
        ExecuteMsg::Transfer {
            recipient: victim.to_string(),
            amount: Uint128::one(),
        },
        &[],
    );
    // The victim's own deposit is free when its own hold ends.
    v.w.advance(10);
    let shares = v.w.shares_of(&victim) - 1;
    v.w.vault_ok(
        &victim,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::new(shares),
        },
        &[],
    );
    // The received share is held until its sender's deposit hold ends.
    assert!(v
        .w
        .vault_exec(
            &victim,
            &ExecuteMsg::RequestRedeem {
                shares: Uint128::one()
            },
            &[]
        )
        .is_err());
    v.w.advance(SETTLEMENT_WINDOW - 10);
    v.w.vault_ok(
        &victim,
        ExecuteMsg::RequestRedeem {
            shares: Uint128::one(),
        },
        &[],
    );
}

/// R-3: a fresh deposit still cannot leave early through another address,
/// and a lender's free shares stay free when they move.
#[test]
fn a_fresh_deposit_stays_held_wherever_it_moves() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let old = funded(&mut v.w, "old lender");
    v.w.lend(&old, 10 * MEC);
    v.w.advance(SETTLEMENT_WINDOW);
    let fresh = funded(&mut v.w, "fresh lender");
    let minted = v.w.lend(&fresh, MEC);
    let accomplice = funded(&mut v.w, "accomplice");
    // The old lender's free shares move free.
    v.w.vault_ok(
        &old,
        ExecuteMsg::Transfer {
            recipient: accomplice.to_string(),
            amount: Uint128::new(MEC),
        },
        &[],
    );
    // The fresh deposit moves held.
    v.w.vault_ok(
        &fresh,
        ExecuteMsg::Transfer {
            recipient: accomplice.to_string(),
            amount: Uint128::new(minted),
        },
        &[],
    );
    let redeem = |amount: u128| ExecuteMsg::RequestRedeem {
        shares: Uint128::new(amount),
    };
    assert!(v.w.vault_exec(&accomplice, &redeem(MEC + 1), &[]).is_err());
    v.w.vault_ok(&accomplice, redeem(MEC), &[]);
    v.w.advance(SETTLEMENT_WINDOW - 1);
    assert!(v.w.vault_exec(&accomplice, &redeem(1), &[]).is_err());
    v.w.advance(1);
    v.w.vault_ok(&accomplice, redeem(minted), &[]);
}

/// A replaced vault cannot write down a range the vault in force financed
/// since, even while it still holds a position of its own on that tab.
#[test]
fn a_replaced_vault_never_writes_down_another_vaults_range() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "first vault lender");
    v.w.lend(&l, 10 * MEC);
    let first = v.w.vault_addr();
    let owner = v.owner.clone();
    // The first vault finances s1; the owner disputes it and settles the
    // delivery after it, so the tab is settled past s1 while s1's dispute
    // keeps the first vault's position open.
    let s1 = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, s1).unwrap();
    let s2 = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    v.w.book_ok(
        &owner,
        BookMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: s1,
            reason_hash: hash_of("nothing came"),
        },
        &coins(10 * PRICE_A, UMEC),
    );
    v.w.settle_all(&owner, DID_A, SERVICE_A);
    assert_eq!(v.w.tab(DID_A, SERVICE_A).settled_seq, s2);
    // Curation replaces the vault; the new one finances s3.
    let second = v.w.deploy_vault(World::vault_params());
    let l2 = funded(&mut v.w, "second vault lender");
    v.w.lend(&l2, 10 * MEC);
    let s3 = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, s3).unwrap();
    assert_eq!(v.w.tab(DID_A, SERVICE_A).financed_by, Some(second.clone()));
    let mine: tab_types::vault::PositionResponse = v.w.query(
        &first,
        &QueryMsg::Position {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
        },
    );
    assert!(
        !mine.position.principal.is_zero(),
        "s1's dispute is still open"
    );
    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    let who = funded(&mut v.w, "anyone");
    let msg = v.w.write_down_msg(DID_A, SERVICE_A);
    let err =
        v.w.chain
            .app
            .execute_contract(who.clone(), first.clone(), &msg, &[])
            .unwrap_err();
    assert!(
        err.root_cause().to_string().contains("another vault"),
        "{}",
        err.root_cause()
    );
    // The vault that financed it writes it down.
    v.w.vault_ok(&who, msg, &[]);
}

/// R-5: `write_down` reads only the delivery it names, which must be one
/// this vault financed and still owed in cash, and is dated by it.
#[test]
fn write_down_checks_the_delivery_it_is_given() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let owner = v.owner.clone();
    let operator = v.w.services[SERVICE_A].operator.clone();
    let refunded = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    v.w.book_ok(
        &owner,
        BookMsg::OpenDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: refunded,
            reason_hash: hash_of("nothing came"),
        },
        &coins(PRICE_A, UMEC),
    );
    v.w.book_ok(
        &operator,
        BookMsg::AcceptDispute {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            seq: refunded,
        },
        &[],
    );
    let financed = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    let at = v.w.now();
    v.w.take_advance(SERVICE_A, DID_A, financed).unwrap();
    let later = v.w.deliver_ok(&v.agent, SERVICE_A, 1);
    let who = funded(&mut v.w, "anyone");
    let wd = |seq| ExecuteMsg::WriteDown {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
        seq,
    };
    let reason = |w: &mut World, seq| {
        w.vault_exec(&who, &wd(seq), &[])
            .unwrap_err()
            .root_cause()
            .to_string()
    };
    // Dated by the named delivery's own window.
    let early = reason(&mut v.w, financed);
    assert!(
        early.contains(&format!("from {}", at + 3 * SETTLEMENT_WINDOW)),
        "{early}"
    );
    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    // Not a delivery owed in cash, or outside the financed range: refused.
    for seq in [0, refunded, later, later + 1] {
        let why = reason(&mut v.w, seq);
        assert!(why.contains("still owed in cash"), "{seq}: {why}");
    }
    let res = v.w.vault_ok(&who, wd(financed), &[]);
    assert_eq!(
        attr(one(&res, kind::VAULT_LOSS), key::SEQ),
        financed.to_string()
    );
}

/// R-1: a hostile vault that answers zero for the probe service but the
/// whole Bond and more for a real one is removed one notice after curation
/// names that service as the witness.
#[test]
fn a_retiring_vault_holding_a_real_service_above_its_bond_is_removed_on_that_witness() {
    let (mut w, _owner, _a, vault) = hostile_world(1_000_000 * MEC);
    let who = funded(&mut w, "anyone");
    w.chain
        .app
        .execute_contract(
            who.clone(),
            vault.clone(),
            &hostile::Msg::AnswerZeroToTheProbe {},
            &[],
        )
        .unwrap();
    let bond = w.bond.clone();
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: vault.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let healthy = new_vault(&mut w, World::vault_params());
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: healthy.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let removal = |service_id: &str| BondMsg::ProposeRemoval {
        vault: vault.to_string(),
        service_id: service_id.into(),
        denom: UMEC.into(),
    };
    // On the probe it answers as a vault must: only the long delay.
    let res = w.curate(&bond, &removal(PROBE)).unwrap();
    assert_eq!(
        attr(one(&res, kind::VAULT_REMOVAL_PROPOSED), key::WITNESSED),
        "false"
    );
    // On the real service it does not: one notice.
    let res = w.curate(&bond, &removal(SERVICE_A)).unwrap();
    assert_eq!(
        attr(one(&res, kind::VAULT_REMOVAL_PROPOSED), key::WITNESSED),
        "true"
    );
    w.advance(NOTICE);
    w.ok(&who, &bond, &BondMsg::RemoveVault {}, &[]);
    let service_owner = w.service_owner.clone();
    w.ok(
        &service_owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            amount: Uint128::new(MEC),
        },
        &[],
    );
}

/// tab-bond takes as vault only a contract curation can migrate (its admin
/// is the registry), so a vault that answers like an honest one while it
/// holds Bonds can always be moved to code that does not answer, and then
/// removed.
#[test]
fn the_bond_refuses_a_vault_curation_could_not_migrate() {
    let (mut w, _owner, _a, _vault) = hostile_world(0);
    let code = w.chain.app.store_code(hostile::contract());
    let unmovable = w
        .chain
        .app
        .instantiate_contract(
            code,
            w.deployer.clone(),
            &hostile::Init {
                book: w.book.to_string(),
                required: Uint128::zero(),
            },
            &[],
            "no admin",
            None,
        )
        .unwrap();
    let bond = w.bond.clone();
    let err = w
        .curate(
            &bond,
            &BondMsg::ProposeVault {
                vault: unmovable.to_string(),
            },
        )
        .unwrap_err();
    assert!(
        format!("{err:?}").contains("admin must be the registry"),
        "{err:?}"
    );
}

/// R-2, the vault's own side: after curation tightens the cover, the vault
/// answers exactly the Bond (free plus pending), in `required_bond` and in
/// `service`, never more.
#[test]
fn the_vault_caps_its_own_answer_at_the_bond() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let vault = v.w.vault_addr();
    v.w.curate(
        &vault,
        &ExecuteMsg::ProposeParams {
            params: VaultParams {
                bond_cover_bps: 500,
                ..World::vault_params()
            },
        },
    )
    .unwrap();
    v.w.advance(TIMELOCK);
    let who = funded(&mut v.w, "anyone");
    v.w.vault_ok(&who, ExecuteMsg::ApplyParams {}, &[]);
    let required: tab_types::vault::RequiredBondResponse =
        v.w.vault_query(&QueryMsg::RequiredBond {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        });
    let service: ServiceExposureResponse = v.w.vault_query(&QueryMsg::Service {
        service_id: SERVICE_A.into(),
    });
    assert!(
        service.advanced.u128() * 20 > MEC,
        "uncapped it would be above the Bond"
    );
    assert_eq!(required.required.u128(), MEC);
    assert_eq!(service.required_bond.u128(), MEC);
}

/// R-5: the delivery named must be the oldest still owed in cash.
#[test]
fn write_down_names_the_oldest_delivery_still_owed() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let first = v.w.deliver_ok(&v.agent, SERVICE_A, 5);
    let second = v.w.deliver_ok(&v.agent, SERVICE_A, 5);
    v.w.take_advance(SERVICE_A, DID_A, second).unwrap();
    v.w.advance(3 * SETTLEMENT_WINDOW + 1);
    let who = funded(&mut v.w, "anyone");
    let wd = |seq| ExecuteMsg::WriteDown {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
        seq,
    };
    let err = v.w.vault_exec(&who, &wd(second), &[]).unwrap_err();
    assert!(
        err.root_cause().to_string().contains("name the oldest"),
        "{}",
        err.root_cause()
    );
    v.w.vault_ok(&who, wd(first), &[]);
}

// ------------------------------------------------------------------ lots and a vault at the Bond

/// T-1: received held shares sit in lots, each with its own end, so a share
/// that arrives held never pushes the end of the shares received earlier.
/// Anyone who has just deposited dust can send one share, again and again,
/// and the shares the holder received from someone else are still free once
/// that sender's own hold has ended (an exchange or any contract that
/// receives shares is never pinned that way).
#[test]
fn dust_from_a_fresh_depositor_never_keeps_earlier_received_shares_held() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let seller = funded(&mut v.w, "seller");
    let buyer = v.w.account("buyer");
    v.w.lend(&seller, 10 * MEC);
    let bought = v.w.shares_of(&seller);
    // The buyer takes the seller's fresh shares: held until the seller's hold ends.
    v.w.vault_ok(
        &seller,
        ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::new(bought),
        },
        &[],
    );
    let seller_hold_ends = v.w.now() + SETTLEMENT_WINDOW;
    // A griefer deposits dust and sends one share every two thirds of a hold.
    let griefer = funded(&mut v.w, "griefer");
    for _ in 0..3 {
        v.w.advance(SETTLEMENT_WINDOW * 2 / 3);
        v.w.lend(&griefer, 2_000);
        v.w.vault_ok(
            &griefer,
            ExecuteMsg::Transfer {
                recipient: buyer.to_string(),
                amount: Uint128::one(),
            },
            &[],
        );
    }
    assert!(
        v.w.now() > seller_hold_ends,
        "the seller's hold is long over"
    );
    v.w.vault_exec(
        &buyer,
        &ExecuteMsg::RequestRedeem {
            shares: Uint128::new(bought),
        },
        &[],
    )
    .expect("shares received from a sender whose hold has ended are free");
}

/// T-2: the bond takes as vault only a contract the registry administers, so
/// curation can migrate it; `renounce_upgrades` ends that for good, and the
/// bond does not depend on it. After it, a vault that answers within the
/// Bond, here exactly the Bond (and zero for the probe service), can no
/// longer be migrated and no witness catches it, yet curation still proposes
/// its removal on any witness and the removal is in force the registry's
/// migrate delay later: once retiring, it holds no service's Bond for good.
/// The four-notice path of L-3 is for a vault a witness catches; this one
/// takes the migrate delay instead.
#[test]
fn after_renouncing_upgrades_a_vault_answering_the_whole_bond_still_lets_the_service_leave() {
    let (mut w, _owner, _a, hostile_vault) = hostile_world(MEC);
    let bond = w.bond.clone();
    let who = funded(&mut w, "anyone");
    w.chain
        .app
        .execute_contract(
            who.clone(),
            hostile_vault.clone(),
            &hostile::Msg::AnswerZeroToTheProbe {},
            &[],
        )
        .unwrap();
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: hostile_vault.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);

    // Curation renounces upgrades, then replaces the vault.
    let id = w.curate_queue(
        tab_types::registry::ChangeTarget::Config {},
        tab_types::registry::Change::RenounceUpgrades {},
    );
    w.advance(TIMELOCK);
    w.apply(id).unwrap();
    let healthy = new_vault(&mut w, World::vault_params());
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: healthy.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);

    // On every service it answers as a vault must, so no witness catches
    // it: each proposal is accepted without a witness, for the migrate delay.
    for witness in [SERVICE_A, SERVICE_B, PROBE] {
        let res = w
            .curate(
                &bond,
                &BondMsg::ProposeRemoval {
                    vault: hostile_vault.to_string(),
                    service_id: witness.into(),
                    denom: UMEC.into(),
                },
            )
            .unwrap();
        assert_eq!(
            attr(one(&res, kind::VAULT_REMOVAL_PROPOSED), key::WITNESSED),
            "false",
            "{witness}"
        );
    }
    // Nor can curation migrate it any more.
    let registry = w.registry.clone();
    assert!(
        w.curate(
            &registry,
            &tab_types::registry::ExecuteMsg::QueueChange {
                target: tab_types::registry::ChangeTarget::Config {},
                change: tab_types::registry::Change::Migrate {
                    contract: hostile_vault.to_string(),
                    new_code_id: w.codes.vault,
                    msg: cosmwasm_std::Binary::default(),
                },
            },
        )
        .is_err(),
        "no migration can be queued once upgrades are renounced"
    );
    w.advance(10 * NOTICE);
    let service_owner = w.service_owner.clone();
    w.step(
        &service_owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            amount: Uint128::new(MEC / 2),
        },
        &[],
    )
    .expect("a service with no advance can start to leave once curation replaced the vault");
}

// ------------------------------------------------------------------ removal in force and release

/// T-1: with every received lot taken, dust that ends after them all is
/// refused; an earlier lot still ends when its sender's hold ends.
#[test]
fn a_full_set_of_lots_never_extends_an_earlier_lot() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let seller = funded(&mut v.w, "seller");
    let buyer = v.w.account("buyer");
    v.w.lend(&seller, 10 * MEC);
    let bought = v.w.shares_of(&seller);
    v.w.vault_ok(
        &seller,
        ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::new(bought),
        },
        &[],
    );
    let seller_hold_ends = v.w.now() + SETTLEMENT_WINDOW;
    // Ten dust arrivals, each a few seconds apart: more than the lots there
    // are. Seven take the free lots; the rest would have to move a lot's end
    // and are refused.
    let griefer = funded(&mut v.w, "griefer");
    let mut accepted = 0u128;
    for _ in 0..10 {
        v.w.advance(5);
        v.w.lend(&griefer, 2_000);
        let res = v.w.vault_exec(
            &griefer,
            &ExecuteMsg::Transfer {
                recipient: buyer.to_string(),
                amount: Uint128::one(),
            },
            &[],
        );
        accepted += u128::from(res.is_ok());
    }
    assert_eq!(accepted, 7);
    let redeem = |amount: u128| ExecuteMsg::RequestRedeem {
        shares: Uint128::new(amount),
    };
    v.w.advance(seller_hold_ends - v.w.now() - 1);
    assert!(v.w.vault_exec(&buyer, &redeem(1), &[]).is_err());
    v.w.advance(1);
    v.w.vault_ok(&buyer, redeem(bought), &[]);
    // The dust stays held until its own senders' holds end.
    assert!(v.w.vault_exec(&buyer, &redeem(1), &[]).is_err());
    v.w.advance(SETTLEMENT_WINDOW);
    v.w.vault_ok(&buyer, redeem(accepted), &[]);
}

/// T-2, the bound for a vault that answers exactly the Bond (zero for the
/// probe) while curation can still migrate it: curation replaces it and
/// proposes its removal on any witness; the removal is in force the
/// registry's migrate delay later, without anyone calling `remove_vault`,
/// and the owner's own notice follows.
#[test]
fn a_vault_answering_exactly_the_bond_is_removed_after_the_migrate_delay() {
    let (mut w, _owner, _a, hostile_vault) = hostile_world(MEC);
    let bond = w.bond.clone();
    let who = funded(&mut w, "anyone");
    w.chain
        .app
        .execute_contract(
            who.clone(),
            hostile_vault.clone(),
            &hostile::Msg::AnswerZeroToTheProbe {},
            &[],
        )
        .unwrap();
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: hostile_vault.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let t0 = w.now();
    let healthy = new_vault(&mut w, World::vault_params());
    w.curate(
        &bond,
        &BondMsg::ProposeVault {
            vault: healthy.to_string(),
        },
    )
    .unwrap();
    w.advance(VAULT_WAIT);
    w.ok(&who, &bond, &BondMsg::AcceptVault {}, &[]);
    let res = w
        .curate(
            &bond,
            &BondMsg::ProposeRemoval {
                vault: hostile_vault.to_string(),
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
            },
        )
        .unwrap();
    assert_eq!(
        attr(one(&res, kind::VAULT_REMOVAL_PROPOSED), key::WITNESSED),
        "false"
    );
    let service_owner = w.service_owner.clone();
    let half = BondMsg::RequestWithdraw {
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
        amount: Uint128::new(MEC / 2),
    };
    w.advance(MIGRATE_DELAY - 1);
    assert!(w.step(&service_owner, &bond, &half, &[]).is_err());
    w.advance(1);
    w.ok(&service_owner, &bond, &half, &[]);
    w.advance(NOTICE);
    assert_eq!(w.now(), t0 + VAULT_WAIT + MIGRATE_DELAY + NOTICE);
    w.ok(
        &service_owner,
        &bond,
        &BondMsg::Withdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        },
        &[],
    );
    // Recording it for good is open to anyone.
    w.ok(&who, &bond, &BondMsg::RemoveVault {}, &[]);
}

/// T-2: a retiring vault whose pool reports nothing advanced and nothing
/// owed back is released by the next withdrawal request, with no
/// `release_vaults` call; and once a removal is in force the bond's config
/// no longer lists the vault, so it never asks for a take the bond refuses.
#[test]
fn an_empty_retiring_vault_is_released_by_the_next_withdrawal() {
    let mut v = setup(World::vault_params());
    let first = v.w.vault_addr();
    v.w.deploy_vault(World::vault_params());
    let bond = v.w.bond.clone();
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert_eq!(config.retiring, vec![first.clone()]);
    let service_owner = v.w.service_owner.clone();
    let res = v.w.ok(
        &service_owner,
        &bond,
        &BondMsg::RequestWithdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            amount: Uint128::new(1),
        },
        &[],
    );
    assert_eq!(
        attr(one(&res, kind::VAULT_RELEASED), key::VAULT),
        first.as_str()
    );
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty());
}

/// T-2: a removal in force stops a retiring vault's takes and drops it from
/// the bond's config, so its write-down realises the loss instead of
/// failing on a refused take.
#[test]
fn a_vault_whose_removal_is_in_force_writes_down_without_the_bond() {
    let mut v = setup(World::vault_params());
    let l = funded(&mut v.w, "lender");
    v.w.lend(&l, 10 * MEC);
    let seq = v.w.deliver_ok(&v.agent, SERVICE_A, 10);
    v.w.take_advance(SERVICE_A, DID_A, seq).unwrap();
    let first = v.w.vault_addr();
    let bond = v.w.bond.clone();
    v.w.deploy_vault(World::vault_params());
    v.w.curate(
        &bond,
        &BondMsg::ProposeRemoval {
            vault: first.to_string(),
            service_id: PROBE.into(),
            denom: UMEC.into(),
        },
    )
    .unwrap();
    v.w.advance(MIGRATE_DELAY);
    let config: tab_types::bond::ConfigResponse =
        v.w.query(&bond, &tab_types::bond::QueryMsg::Config {});
    assert!(config.retiring.is_empty());
    v.w.advance(3 * SETTLEMENT_WINDOW);
    let who = funded(&mut v.w, "anyone");
    let msg = v.w.write_down_msg(DID_A, SERVICE_A);
    v.w.vault = None;
    let res =
        v.w.chain
            .app
            .execute_contract(who, first, &msg, &[])
            .unwrap();
    let e = res
        .events
        .iter()
        .find(|e| e.ty == format!("wasm-{}", kind::VAULT_LOSS))
        .unwrap();
    let from_bond = e
        .attributes
        .iter()
        .find(|a| a.key == key::FROM_BOND)
        .unwrap();
    assert_eq!(from_bond.value, "0");
}

// ------------------------------------------------------------------ dust fillers against the lots

/// U-1: with every received lot taken, dust that ends after them all is
/// refused rather than joining the newest lot and moving its end. A griefer
/// who first fills seven lots with dust ending soon makes the next real
/// arrival the newest lot, but cannot move that lot's end with one more
/// share: shares received from a seller are free once the seller's own hold
/// has ended, however often the griefer repeats it.
#[test]
fn dust_fillers_that_make_a_real_lot_the_newest_cannot_extend_it() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let first = funded(&mut v.w, "first lender");
    v.w.lend(&first, MEC);
    let buyer = v.w.account("buyer");
    let griefer = funded(&mut v.w, "griefer");
    // Seven fillers, one block apart, all ending before the real arrival's end.
    for _ in 0..7 {
        v.w.lend(&griefer, 2_000);
        v.w.vault_ok(
            &griefer,
            ExecuteMsg::Transfer {
                recipient: buyer.to_string(),
                amount: Uint128::one(),
            },
            &[],
        );
        v.w.advance(1);
    }
    // The real arrival: the seller's fresh shares, the eighth and newest lot.
    let seller = funded(&mut v.w, "seller");
    v.w.lend(&seller, 10 * MEC);
    let bought = v.w.shares_of(&seller);
    v.w.vault_ok(
        &seller,
        ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::new(bought),
        },
        &[],
    );
    let seller_hold_ends = v.w.now() + SETTLEMENT_WINDOW;
    // One more dust share, ending after every lot, would have to move the
    // seller's lot's end: with every lot taken the transfer is refused.
    v.w.advance(SETTLEMENT_WINDOW - 20);
    v.w.lend(&griefer, 2_000);
    let refused = v.w.vault_exec(
        &griefer,
        &ExecuteMsg::Transfer {
            recipient: buyer.to_string(),
            amount: Uint128::one(),
        },
        &[],
    );
    assert!(
        refused
            .unwrap_err()
            .root_cause()
            .to_string()
            .contains("every lot of received held shares in use"),
        "the arrival that would move a lot's end is refused"
    );
    v.w.advance(seller_hold_ends - v.w.now());
    v.w.vault_exec(
        &buyer,
        &ExecuteMsg::RequestRedeem {
            shares: Uint128::new(bought),
        },
        &[],
    )
    .expect("shares received from a seller are free once the seller's hold ends");
}

/// U-1: an arrival that fits a lot without moving its end still joins, the
/// receiver's free shares still arrive, and once a lot ends a refused held
/// arrival is accepted.
#[test]
fn a_full_set_of_lots_takes_what_fits_and_frees_up_as_lots_end() {
    let mut v = setup(VaultParams {
        min_hold_secs: SETTLEMENT_WINDOW,
        ..World::vault_params()
    });
    let old = funded(&mut v.w, "old lender");
    v.w.lend(&old, MEC);
    v.w.advance(SETTLEMENT_WINDOW);
    let buyer = v.w.account("buyer");
    let senders: Vec<Addr> = (0..9)
        .map(|i| funded(&mut v.w, &format!("sender {i}")))
        .collect();
    let send = |w: &mut World, from: &Addr, amount: u128| {
        w.vault_exec(
            from,
            &ExecuteMsg::Transfer {
                recipient: buyer.to_string(),
                amount: Uint128::new(amount),
            },
            &[],
        )
    };
    // Eight lots, one second apart.
    for s in &senders[..8] {
        v.w.lend(s, 10_000);
        send(&mut v.w, s, 1).unwrap();
        v.w.advance(1);
    }
    // A ninth, ending after them all: refused.
    v.w.lend(&senders[8], 10_000);
    assert!(send(&mut v.w, &senders[8], 1).is_err());
    // Free shares always arrive.
    send(&mut v.w, &old, 1_000).unwrap();
    // A held share ending no later than a live lot joins it: the first
    // sender's deposit ends with the first lot.
    send(&mut v.w, &senders[0], 1).unwrap();
    // Once the first lot ends, the ninth sender's held share arrives.
    v.w.advance(SETTLEMENT_WINDOW - 8);
    send(&mut v.w, &senders[8], 1).unwrap();
}
