//! Contributions (tab-rounds 0.4.0): every new round records what each
//! address added, and its close or cancel returns the unspent pool to the
//! contributors pro rata, the creator's share and every rounding remainder
//! to `refund_to`, in the same transaction, without reading ME ID.

mod common;

use common::*;
use cosmwasm_std::{coins, Addr, Api};
use tab_rounds::ContractError;
use tab_testing::UMEC;
use tab_types::rounds::{ReturnRule, RoundStatus, MAX_FUNDERS};

/// A fresh account holding `amount` base units, with no ME ID: funding needs none.
fn funder(r: &mut Rounds, name: &str, amount: u128) -> Addr {
    let address = r.chain.account(name);
    r.chain.fund(&address, amount, UMEC);
    address
}

#[test]
fn a_new_round_records_its_creator_as_the_first_contributor() {
    let mut r = setup();
    let args = r.args();
    let creator = r.creator.clone();
    let res = r
        .try_create(&creator, &args, &coins(7 * ONE, UMEC))
        .unwrap();
    let event = tab_events(&res, "tab_round_contribution");
    assert_eq!(event.len(), 1);
    assert_eq!(attr(event[0], "funder"), creator.to_string());
    assert_eq!(attr(event[0], "amount"), (7 * ONE).to_string());
    assert_eq!(attr(event[0], "contribution"), (7 * ONE).to_string());
    assert_eq!(attr(event[0], "funders"), "1");
    // It follows `tab_round_mode`, which follows `tab_round_created`.
    let kinds: Vec<&str> = res
        .events
        .iter()
        .filter(|e| e.ty.starts_with("wasm-tab_"))
        .map(|e| e.ty.as_str())
        .collect();
    assert_eq!(
        kinds,
        [
            "wasm-tab_round_created",
            "wasm-tab_round_mode",
            "wasm-tab_round_contribution"
        ]
    );
    let id = 1;
    let round = r.round(id);
    assert_eq!((round.return_rule, round.funders), (ReturnRule::ProRata, 1));
    let all = r.contributions(id);
    assert_eq!(all.len(), 1);
    assert_eq!(
        (all[0].funder.clone(), all[0].amount.u128()),
        (creator, 7 * ONE)
    );
    assert_eq!((all[0].returned, all[0].returned_to.clone()), (None, None));
    r.assert_books();
}

#[test]
fn funding_records_each_contributor_once_and_adds_repeat_funds() {
    let mut r = setup();
    let id = r.create(10 * ONE);
    let a = funder(&mut r, "funder-a", 100 * ONE);
    let b = funder(&mut r, "funder-b", 100 * ONE);
    let res = r.fund(id, &a, &coins(3 * ONE, UMEC)).unwrap();
    assert_eq!(only_attr(&res, "tab_round_contribution", "funders"), "2");
    assert_eq!(
        only_attr(&res, "tab_round_funded", "pool"),
        (13 * ONE).to_string()
    );
    r.fund(id, &b, &coins(ONE, UMEC)).unwrap();
    let res = r.fund(id, &a, &coins(2 * ONE, UMEC)).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_contribution", "amount"),
        (2 * ONE).to_string()
    );
    assert_eq!(
        only_attr(&res, "tab_round_contribution", "contribution"),
        (5 * ONE).to_string()
    );
    assert_eq!(only_attr(&res, "tab_round_contribution", "funders"), "3");
    // The creator adding more grows its own contribution, not the count.
    let creator = r.creator.clone();
    let res = r.fund(id, &creator, &coins(ONE, UMEC)).unwrap();
    assert_eq!(
        only_attr(&res, "tab_round_contribution", "contribution"),
        (11 * ONE).to_string()
    );
    assert_eq!(r.round(id).funders, 3);
    let amount_of = |r: &Rounds, who: &Addr| {
        r.contributions(id)
            .into_iter()
            .find(|c| c.funder == *who)
            .map(|c| c.amount.u128())
    };
    assert_eq!(amount_of(&r, &a), Some(5 * ONE));
    assert_eq!(amount_of(&r, &b), Some(ONE));
    assert_eq!(amount_of(&r, &creator), Some(11 * ONE));
    r.assert_books();
}

/// Creator 6, A 3, B 1: a pool of 10. Paying 4 leaves 6 to return: A gets
/// `floor(3 * 6 / 10) = 1`, B `floor(1 * 6 / 10) = 0`, and the creator's
/// `refund_to` the rest, 5, its own share of 3.6 and every remainder.
#[test]
fn close_returns_the_unspent_pool_pro_rata_with_remainders_to_the_creator() {
    let mut r = setup();
    let id = r.create(6);
    let a = funder(&mut r, "funder-a", 100);
    let b = funder(&mut r, "funder-b", 100);
    r.fund(id, &a, &coins(3, UMEC)).unwrap();
    r.fund(id, &b, &coins(1, UMEC)).unwrap();
    let payees = r.payees(2, 2);
    let hash = r.draft(id, &payees);
    r.approve_quorum(id, &hash);
    r.pay(id, None).unwrap();
    let round = r.round(id);
    r.at(round.pay_by);
    let (a_before, b_before, t_before) = (r.balance(&a), r.balance(&b), r.balance(&r.refund_to));
    r.chain.dids.reset_reads();
    let res = r.close(id).unwrap();
    assert_eq!(r.chain.dids.reads(), 0, "a close reads no ME ID");
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "6");
    assert_eq!(
        only_attr(&res, "tab_round_closed", "refund_to"),
        r.refund_to.to_string()
    );
    assert_eq!(r.balance(&a) - a_before, 1);
    assert_eq!(r.balance(&b) - b_before, 0);
    assert_eq!(r.balance(&r.refund_to) - t_before, 5);

    let returned = tab_events(&res, "tab_contribution_returned");
    assert_eq!(
        returned.len(),
        3,
        "one event per contributor, a zero share included"
    );
    for event in returned {
        let who = attr(event, "funder");
        let (amount, to) = if who == a.as_str() {
            ("1", a.to_string())
        } else if who == b.as_str() {
            ("0", b.to_string())
        } else {
            assert_eq!(who, r.creator.as_str());
            ("5", r.refund_to.to_string())
        };
        assert_eq!(attr(event, "amount"), amount, "{who}");
        assert_eq!(attr(event, "to"), to, "{who}");
    }
    let all = r.contributions(id);
    assert!(all
        .iter()
        .all(|c| c.returned.is_some() && c.returned_to.is_some()));
    assert_eq!(r.round(id).status, RoundStatus::Closed);
    r.assert_books();
}

/// Random pools, contributions and payouts: each funder gets exactly the
/// floor of its proportional share (never more), the creator the rest, and
/// the returns always add up to `pool - paid`.
#[test]
fn shares_are_floors_and_the_creator_gets_every_remainder() {
    let mut seed = 0x5eed_u64;
    let mut next = |n: u64| -> u64 {
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (seed >> 33) % n
    };
    for case in 0..12 {
        let mut r = setup();
        let pool0 = 1 + next(1_000) as u128;
        let id = r.create(pool0);
        let count = 1 + next(6) as usize;
        let mut funders = Vec::new();
        for i in 0..count {
            let amount = 1 + next(1_000) as u128;
            let who = funder(&mut r, &format!("funder-{case}-{i}"), amount);
            r.fund(id, &who, &coins(amount, UMEC)).unwrap();
            funders.push((who, amount));
        }
        let pool = r.round(id).pool.u128();
        let payees = r.payees(1, 1 + next(pool as u64) as u128);
        let hash = r.draft(id, &payees);
        r.approve_quorum(id, &hash);
        r.pay(id, None).unwrap();
        let paid = r.round(id).paid.u128();
        let befores: Vec<u128> = funders.iter().map(|(who, _)| r.balance(who)).collect();
        let treasury = r.balance(&r.refund_to);
        let round = r.round(id);
        r.at(round.pay_by);
        r.close(id).unwrap();
        let unspent = pool - paid;
        let mut others = 0;
        for ((who, amount), before) in funders.iter().zip(befores) {
            let got = r.balance(who) - before;
            assert_eq!(got, amount * unspent / pool, "case {case}");
            others += got;
        }
        assert_eq!(
            r.balance(&r.refund_to) - treasury,
            unspent - others,
            "case {case}"
        );
        r.assert_books();
    }
}

#[test]
fn cancel_returns_each_contribution_exactly() {
    for stage in ["open", "drafting", "sealed"] {
        let mut r = setup();
        let id = r.create(5 * ONE);
        let a = funder(&mut r, "funder-a", 100 * ONE);
        let b = funder(&mut r, "funder-b", 100 * ONE);
        r.fund(id, &a, &coins(7, UMEC)).unwrap();
        r.fund(id, &b, &coins(3 * ONE + 1, UMEC)).unwrap();
        if stage != "open" {
            let payees = r.payees(1, ONE);
            r.propose(id).unwrap();
            r.append(id, line_inputs(&payees)).unwrap();
            if stage == "sealed" {
                r.seal(id).unwrap();
            }
        }
        let (a_before, b_before, t_before) =
            (r.balance(&a), r.balance(&b), r.balance(&r.refund_to));
        let creator = r.creator.clone();
        r.chain.dids.reset_reads();
        let res = r.cancel(id, &creator).unwrap();
        assert_eq!(r.chain.dids.reads(), 0, "{stage}: a cancel reads no ME ID");
        assert_eq!(tab_events(&res, "tab_contribution_returned").len(), 3);
        assert_eq!(r.balance(&a) - a_before, 7, "{stage}");
        assert_eq!(r.balance(&b) - b_before, 3 * ONE + 1, "{stage}");
        assert_eq!(r.balance(&r.refund_to) - t_before, 5 * ONE, "{stage}");
        r.assert_books();
    }
}

#[test]
fn a_merkle_round_returns_skipped_and_unallocated_funds_pro_rata() {
    let mut r = setup();
    let id = r.create_merkle(4 * ONE);
    let a = funder(&mut r, "funder-a", 100 * ONE);
    r.fund(id, &a, &coins(4 * ONE, UMEC)).unwrap();
    let payees = r.payees(3, ONE);
    let leaves = r.leaves(&payees);
    let hash = r.draft_tree_version(id, leaves, 2);
    r.approve_quorum(id, &hash);
    r.chain.dids.deactivate(&payees[2].0);
    r.claim(id, &[0, 1, 2]).unwrap();
    let round = r.round(id);
    assert_eq!((round.paid.u128(), round.skipped.u128()), (2 * ONE, ONE));
    r.at(round.pay_by);
    let (a_before, t_before) = (r.balance(&a), r.balance(&r.refund_to));
    let res = r.close(id).unwrap();
    // 6 MEC left of 8: half each.
    assert_eq!(
        only_attr(&res, "tab_round_closed", "returned"),
        (6 * ONE).to_string()
    );
    assert_eq!(r.balance(&a) - a_before, 3 * ONE);
    assert_eq!(r.balance(&r.refund_to) - t_before, 3 * ONE);
    r.assert_books();
}

#[test]
fn a_new_funder_past_the_cap_is_refused_and_contributors_can_still_add() {
    let mut r = setup();
    let id = r.create(ONE);
    let mut funders = Vec::new();
    for i in 1..MAX_FUNDERS {
        let who = funder(&mut r, &format!("funder-{i}"), 10);
        r.fund(id, &who, &coins(1, UMEC)).unwrap();
        funders.push(who);
    }
    assert_eq!(r.round(id).funders, MAX_FUNDERS);
    let late = funder(&mut r, "late", 10);
    let err = r.fund(id, &late, &coins(1, UMEC)).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TooManyFunders { max: MAX_FUNDERS }
    );
    // Contributors, the creator among them, can still add.
    r.fund(id, &funders[0], &coins(2, UMEC)).unwrap();
    let creator = r.creator.clone();
    r.fund(id, &creator, &coins(5, UMEC)).unwrap();
    assert_eq!(r.round(id).funders, MAX_FUNDERS);
    // And the full round still exits in one transaction.
    let res = r.cancel(id, &creator).unwrap();
    assert_eq!(
        tab_events(&res, "tab_contribution_returned").len(),
        MAX_FUNDERS as usize
    );
    assert_eq!(r.balance(&funders[0]), 10);
    assert_eq!(r.balance(&late), 10);
    r.assert_books();
}

fn blocked_account() -> Addr {
    tab_testing::MeApi::new()
        .addr_humanize(&tab_types::accounts::module_account_canonical(
            tab_types::accounts::BLOCKED_MODULE_ACCOUNTS[0],
        ))
        .unwrap()
}

/// A module account the bank refuses to pay could send `fund` through a
/// governance proposal; its share could never come back, and paying it would
/// fail the whole close. So `fund` refuses it.
#[test]
fn fund_refuses_a_blocked_module_account() {
    let mut r = setup();
    let id = r.create(ONE);
    let blocked = blocked_account();
    r.chain.fund(&blocked, 10 * ONE, UMEC);
    let err = r.fund(id, &blocked, &coins(ONE, UMEC)).unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::BlockedRecipient {
            address: blocked.to_string()
        }
    );
    // A round created before 0.4.0 never returns anything to a funder, so it
    // keeps taking such funds on the creator's terms, as before.
    r.store_as_v030(&[id]);
    r.fund(id, &blocked, &coins(ONE, UMEC)).unwrap();
    r.assert_books();
}

/// The bank's blocked list may grow after a migration. A funder it now
/// refuses is skipped: its share goes to `refund_to` with the creator's, so
/// the close never fails.
#[test]
fn a_funder_the_bank_now_refuses_is_returned_to_refund_to() {
    let mut r = setup();
    let id = r.create(ONE);
    let a = funder(&mut r, "funder-a", 10 * ONE);
    r.fund(id, &a, &coins(ONE, UMEC)).unwrap();
    let blocked = blocked_account();
    {
        let contract = r.addr.clone();
        let mut storage = r.chain.app.contract_storage_mut(&contract);
        let state = tab_rounds::state::CONTRIBUTIONS;
        let mut entry = state.load(storage.as_ref(), (id, &a)).unwrap();
        state.remove(storage.as_mut(), (id, &a));
        entry.funder = blocked.clone();
        state
            .save(storage.as_mut(), (id, &blocked), &entry)
            .unwrap();
    }
    let t_before = r.balance(&r.refund_to);
    let creator = r.creator.clone();
    let res = r.cancel(id, &creator).unwrap();
    assert_eq!(r.balance(&r.refund_to) - t_before, 2 * ONE);
    assert_eq!(r.balance(&blocked), 0);
    let to_blocked = tab_events(&res, "tab_contribution_returned")
        .into_iter()
        .find(|e| attr(e, "funder") == blocked.as_str())
        .map(|e| attr(e, "to"));
    assert_eq!(to_blocked, Some(r.refund_to.to_string()));
    r.assert_books();
}

/// A funder that is also `refund_to` gets its share and the creator's in one output.
#[test]
fn outputs_to_the_same_address_are_merged() {
    let mut r = setup();
    let id = r.create(2 * ONE);
    let treasury = r.refund_to.clone();
    r.chain.fund(&treasury, 5 * ONE, UMEC);
    r.fund(id, &treasury, &coins(3 * ONE, UMEC)).unwrap();
    let creator = r.creator.clone();
    let res = r.cancel(id, &creator).unwrap();
    let returned = tab_events(&res, "tab_contribution_returned");
    assert_eq!(returned.len(), 2);
    assert!(returned.iter().all(|e| attr(e, "to") == treasury.as_str()));
    // One bank transfer to it, of both shares: the multi_send merged the outputs.
    let transfers: Vec<_> = res
        .events
        .iter()
        .filter(|e| e.ty == "transfer")
        .filter(|e| {
            e.attributes
                .iter()
                .any(|a| a.key == "recipient" && a.value == treasury.as_str())
        })
        .collect();
    assert_eq!(transfers.len(), 1, "{:?}", res.events);
    assert_eq!(r.balance(&treasury), 5 * ONE + 2 * ONE);
    r.assert_books();
}
