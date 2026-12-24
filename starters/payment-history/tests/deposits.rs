//! The deposit desk on a test chain that behaves like ME Network, with a
//! stand-in for Tab's book.

mod book;

use book::{BookExecute, Fault};
use cosmwasm_std::{coins, Addr, Coin, Empty, StdResult, Uint128};
use me_testing::cw_multi_test::error::AnyResult;
use me_testing::cw_multi_test::{AppResponse, ContractWrapper, Executor};
use me_testing::{DidRecord, MeChain, HOME_REGION, MEC, STARTING_MEC, UMEC};
use payment_history::msg::{DepositResponse, ExecuteMsg, InstantiateMsg, QueryMsg, QuoteResponse};
use payment_history::standing::{Policy, Standing};
use payment_history::{execute, instantiate, query};
use serde::de::DeserializeOwned;

const FULL: u128 = 100;
const REDUCED: u128 = 10;
const HOLD_SECS: u64 = 7 * 86_400;

/// The ME ID number of `people.level_two`, whose history the tests set.
const DID: &str = "2612120000001";
/// The ME ID number of a service owner.
const SERVICE_OWNER: &str = "2612120000009";

/// One payment in the book's record.
#[derive(Clone, Copy)]
struct Paid {
    amount: u128,
    on_time: bool,
    curated: bool,
    bonded: bool,
    /// Whose service it went to; only version 2 of the book says.
    owner: Option<&'static str>,
}

const ON_TIME: Paid = Paid {
    amount: 500,
    on_time: true,
    curated: true,
    bonded: true,
    owner: Some(SERVICE_OWNER),
};
const LATE: Paid = Paid {
    on_time: false,
    ..ON_TIME
};

#[derive(Clone, Copy, Debug)]
enum Version {
    /// tab-book 0.5.0.
    One,
    /// tab-book 0.6.0: more fields, in both answers.
    Two,
}

fn owner_json(version: Version, delinquent_tabs: u32) -> String {
    let more = match version {
        Version::One => "",
        Version::Two => r#","lost_dispute_at":1797824215,"frozen_at":null"#,
    };
    format!(
        r#"{{"owner":{{"did":"{DID}","main":"me1main","guardian":null,"frozen":false,"registered_at":1797145594,"delinquent_tabs":{delinquent_tabs}{more}}}}}"#
    )
}

fn record_json(version: Version, paid: Paid) -> String {
    let Paid {
        amount,
        on_time,
        curated,
        bonded,
        owner,
    } = paid;
    let more = match (version, owner) {
        (Version::One, _) => String::new(),
        (Version::Two, None) => r#""owner_did":null,"#.into(),
        (Version::Two, Some(did)) => format!(r#""owner_did":"{did}","#),
    };
    format!(
        r#"{{"service_id":"tab.watch",{more}"denom":"umec","amount":"{amount}","settled_at":1797837746,"first_delivery_at":1797837239,"curated":{curated},"bonded":{bonded},"on_time":{on_time}}}"#
    )
}

struct Setup {
    chain: MeChain,
    book: Addr,
    desk: Addr,
    owner: Addr,
}

fn message(book: &Addr) -> InstantiateMsg {
    InstantiateMsg {
        book: book.to_string(),
        denom: UMEC.into(),
        full: FULL.into(),
        reduced: REDUCED.into(),
        policy: Policy {
            streak: 3,
            min_total: Uint128::new(1_000),
        },
        hold_secs: HOLD_SECS,
    }
}

fn start(change: impl FnOnce(&mut InstantiateMsg)) -> AnyResult<Setup> {
    let mut chain: MeChain = MeChain::new();
    let owner = chain.account("desk owner");
    let code = chain.app.store_code(Box::new(ContractWrapper::new(
        book::execute,
        book::instantiate,
        book::query,
    )));
    let book = chain
        .app
        .instantiate_contract(code, owner.clone(), &Empty {}, &[], "book", None)?;
    let code = chain
        .app
        .store_code(Box::new(ContractWrapper::new(execute, instantiate, query)));
    let mut msg = message(&book);
    change(&mut msg);
    let desk = chain
        .app
        .instantiate_contract(code, owner.clone(), &msg, &[], "desk", None)?;
    Ok(Setup {
        chain,
        book,
        desk,
        owner,
    })
}

impl Setup {
    fn tell_book(&mut self, msg: &BookExecute) {
        self.chain
            .app
            .execute_contract(self.owner.clone(), self.book.clone(), msg, &[])
            .unwrap();
    }

    /// Gives `people.level_two` a history, oldest payment first.
    fn history(&mut self, version: Version, delinquent_tabs: u32, payments: &[Paid]) {
        self.tell_book(&BookExecute::Set {
            did: DID.into(),
            owner: owner_json(version, delinquent_tabs),
            records: payments.iter().map(|p| record_json(version, *p)).collect(),
            oldest: 0,
        });
    }

    fn quote(&self, who: &Addr) -> StdResult<QuoteResponse> {
        self.ask(&QueryMsg::Quote {
            address: who.to_string(),
        })
    }

    /// Checks the standing of `people.level_two`, and that the deposit follows from it.
    fn expect(&self, standing: Standing) {
        let quote = self.quote(&self.chain.people.level_two).unwrap();
        assert_eq!(quote.standing, standing);
        assert_eq!(quote.did, DID);
        let deposit = match standing {
            Standing::Good => REDUCED,
            _ => FULL,
        };
        assert_eq!(quote.deposit, Coin::new(deposit, UMEC));
    }

    fn place(&mut self, who: &Addr, funds: &[Coin]) -> AnyResult<AppResponse> {
        let msg = ExecuteMsg::PlaceDeposit {};
        self.chain
            .app
            .execute_contract(who.clone(), self.desk.clone(), &msg, funds)
    }

    fn give_back(&mut self, who: &Addr, did: &str) -> AnyResult<AppResponse> {
        let msg = ExecuteMsg::ReturnDeposit { did: did.into() };
        self.chain
            .app
            .execute_contract(who.clone(), self.desk.clone(), &msg, &[])
    }

    fn ask<T: DeserializeOwned>(&self, msg: &QueryMsg) -> StdResult<T> {
        self.chain.app.wrap().query_wasm_smart(&self.desk, msg)
    }
}

fn text(result: AnyResult<AppResponse>) -> String {
    format!("{:#}", result.unwrap_err())
}

// ------------------------------------------------------------------ the judgement

#[test]
fn a_streak_on_time_is_good_on_both_versions_of_the_book() {
    for version in [Version::One, Version::Two] {
        let mut s = start(|_| ()).unwrap();
        s.history(version, 0, &[ON_TIME, ON_TIME, ON_TIME]);
        s.expect(Standing::Good);
        // Only the latest three are looked at, so an old lapse is forgiven...
        s.history(version, 0, &[LATE, ON_TIME, ON_TIME, ON_TIME]);
        s.expect(Standing::Good);
        // ...and a recent one is not.
        s.history(version, 0, &[ON_TIME, ON_TIME, ON_TIME, ON_TIME, LATE]);
        s.expect(Standing::PaidLate);
        s.history(version, 0, &[LATE, ON_TIME, ON_TIME]);
        s.expect(Standing::PaidLate);
        s.history(version, 1, &[ON_TIME, ON_TIME, ON_TIME]);
        s.expect(Standing::Delinquent);
    }
}

#[test]
fn little_or_no_history_is_not_a_good_one() {
    let mut s = start(|_| ()).unwrap();
    // The book has never seen this person: `owner` would fail, `history` is empty.
    s.expect(Standing::NoHistory);
    s.history(Version::Two, 0, &[]);
    s.expect(Standing::NoHistory);
    s.history(Version::Two, 0, &[ON_TIME, ON_TIME]);
    s.expect(Standing::TooLittle);
    // Three on time, worth 999 where the policy asks for 1,000.
    let small = Paid {
        amount: 333,
        ..ON_TIME
    };
    s.history(Version::Two, 0, &[small, small, small]);
    s.expect(Standing::TooLittle);
}

#[test]
fn payments_that_prove_nothing_do_not_count() {
    let to_themselves = Paid {
        owner: Some(DID),
        ..ON_TIME
    };
    let not_curated = Paid {
        curated: false,
        ..ON_TIME
    };
    let no_bond = Paid {
        bonded: false,
        ..ON_TIME
    };
    for pointless in [to_themselves, not_curated, no_bond] {
        let mut s = start(|_| ()).unwrap();
        s.history(Version::Two, 0, &[pointless, pointless, pointless]);
        s.expect(Standing::NoHistory);
        s.history(Version::Two, 0, &[ON_TIME, pointless, ON_TIME, pointless]);
        s.expect(Standing::TooLittle);
    }
    // A record from before version 2 names no owner; it counts, as on version 1.
    let unnamed = Paid {
        owner: None,
        ..ON_TIME
    };
    let mut s = start(|_| ()).unwrap();
    s.history(Version::Two, 0, &[unnamed, unnamed, ON_TIME]);
    s.expect(Standing::Good);
}

/// Every way the book can fail to answer gives the full deposit, and no error:
/// the person can still use the desk.
#[test]
fn an_unreadable_history_is_never_a_good_one() {
    for fault in [
        Fault::Error,
        Fault::Answer("not JSON".into()),
        Fault::Answer("{}".into()),
        Fault::Answer(r#"{"records":null}"#.into()),
        // A record that no longer says whether it was paid on time.
        Fault::Answer(
            r#"{"records":[{"index":0,"record":{"amount":"5","curated":true,"bonded":true}}]}"#
                .into(),
        ),
        // The payments can be read and the owner cannot.
        Fault::Answer(format!(
            r#"{{"records":[{{"index":0,"record":{}}}]}}"#,
            record_json(Version::Two, ON_TIME)
        )),
    ] {
        let mut s = start(|_| ()).unwrap();
        s.history(Version::Two, 0, &[ON_TIME, ON_TIME, ON_TIME]);
        s.expect(Standing::Good);
        s.tell_book(&BookExecute::Break(fault));
        s.expect(Standing::Unreadable);
        let who = s.chain.people.level_two.clone();
        s.place(&who, &coins(FULL, UMEC)).unwrap();
    }
}

/// The book answers 100 records at a time, oldest first, so the latest are on
/// the last page.
#[test]
fn a_long_history_is_read_to_the_end() {
    let mut s = start(|_| ()).unwrap();
    for length in [99, 100, 101, 200, 512] {
        let mut payments = vec![LATE; length];
        payments[length - 3..].fill(ON_TIME);
        s.history(Version::Two, 0, &payments);
        s.expect(Standing::Good);
        payments.fill(ON_TIME);
        payments[length - 1] = LATE;
        s.history(Version::Two, 0, &payments);
        s.expect(Standing::PaidLate);
    }

    // Past 512 payments the book writes over the oldest, so the latest is no
    // longer the one with the highest index.
    let mut records = vec![record_json(Version::Two, LATE); 512];
    records[4..7].fill(record_json(Version::Two, ON_TIME));
    let mut wrapped = BookExecute::Set {
        did: DID.into(),
        owner: owner_json(Version::Two, 0),
        records,
        oldest: 7,
    };
    s.tell_book(&wrapped);
    s.expect(Standing::Good);
    if let BookExecute::Set { oldest, .. } = &mut wrapped {
        *oldest = 6;
    }
    s.tell_book(&wrapped);
    s.expect(Standing::PaidLate);

    // More than the book keeps today: not all of it was read, so no verdict.
    s.history(Version::Two, 0, &vec![ON_TIME; 600]);
    s.expect(Standing::Unreadable);
}

// ------------------------------------------------------------------ the deposit

#[test]
fn a_good_history_pays_the_smaller_deposit_and_gets_it_back() {
    let mut s = start(|_| ()).unwrap();
    s.history(Version::Two, 0, &[ON_TIME; 3]);
    let who = s.chain.people.level_two.clone();

    let wrong = text(s.place(&who, &coins(FULL, UMEC)));
    assert!(wrong.contains("send exactly 10umec"), "{wrong}");
    s.place(&who, &coins(REDUCED, UMEC)).unwrap();
    let held: DepositResponse = s.ask(&QueryMsg::Deposit { did: DID.into() }).unwrap();
    let held = held.deposit.unwrap();
    assert_eq!((held.payer, held.amount.u128()), (who.clone(), REDUCED));
    assert!(text(s.place(&who, &coins(REDUCED, UMEC))).contains("already has a deposit"));

    let owner = s.owner.clone();
    s.give_back(&owner, DID).unwrap();
    assert_eq!(s.chain.balance(&who, UMEC), STARTING_MEC * MEC);
    assert_eq!(s.chain.balance(&s.desk, UMEC), 0);
    assert!(text(s.give_back(&owner, DID)).contains("no deposit is held"));
    // Returned, so the person can come again.
    s.place(&who, &coins(REDUCED, UMEC)).unwrap();
}

#[test]
fn no_history_pays_in_full() {
    let mut s = start(|_| ()).unwrap();
    let who = s.chain.people.level_one.clone();
    for funds in [
        vec![],
        coins(REDUCED, UMEC),
        coins(FULL + 1, UMEC),
        coins(FULL, "uusdt"),
    ] {
        s.chain.fund(&who, 1_000, "uusdt");
        let wrong = text(s.place(&who, &funds));
        assert!(
            wrong.contains("send exactly 100umec: the payment history reads NoHistory"),
            "{wrong}"
        );
    }
    let mut both = coins(FULL, UMEC);
    both.extend(coins(1, "uusdt"));
    assert!(s.place(&who, &both).is_err());
    s.place(&who, &coins(FULL, UMEC)).unwrap();
}

/// The quote is taken again in the transaction that takes the money.
#[test]
fn a_history_that_turns_bad_after_the_quote_pays_in_full() {
    let mut s = start(|_| ()).unwrap();
    s.history(Version::Two, 0, &[ON_TIME; 3]);
    let who = s.chain.people.level_two.clone();
    s.expect(Standing::Good);
    s.history(Version::Two, 1, &[ON_TIME; 3]);
    let wrong = text(s.place(&who, &coins(REDUCED, UMEC)));
    assert!(wrong.contains("reads Delinquent"), "{wrong}");
}

#[test]
fn a_waived_deposit_takes_and_returns_nothing() {
    let mut s = start(|m| m.reduced = Uint128::zero()).unwrap();
    s.history(Version::Two, 0, &[ON_TIME; 3]);
    let who = s.chain.people.level_two.clone();
    assert!(s.place(&who, &coins(1, UMEC)).is_err());
    s.place(&who, &[]).unwrap();
    let owner = s.owner.clone();
    s.give_back(&owner, DID).unwrap();
    assert_eq!(s.chain.balance(&who, UMEC), STARTING_MEC * MEC);
}

/// No one can be kept out of their money by a desk that never answers.
#[test]
fn anyone_may_return_a_deposit_once_its_time_is_up() {
    let mut s = start(|_| ()).unwrap();
    let who = s.chain.people.level_two.clone();
    let stranger = s.chain.people.no_id.clone();
    s.place(&who, &coins(FULL, UMEC)).unwrap();
    s.chain.advance(HOLD_SECS - 1);
    assert!(text(s.give_back(&stranger, DID)).contains("only the desk"));
    assert!(text(s.give_back(&who, DID)).contains("only the desk"));
    s.chain.advance(1);
    // Whoever sends it, the money goes to the payer.
    s.give_back(&stranger, DID).unwrap();
    assert_eq!(s.chain.balance(&who, UMEC), STARTING_MEC * MEC);
    assert_eq!(s.chain.balance(&stranger, UMEC), STARTING_MEC * MEC);
}

// ------------------------------------------------------------------ the person

#[test]
fn only_an_active_verified_person_may_place_a_deposit() {
    let mut s = start(|_| ()).unwrap();
    let people = s.chain.people.clone();
    s.chain.dids.set_level(&people.level_two_b, 0);
    for who in [
        &people.no_id,
        &people.sub_account,
        &people.inactive,
        &people.level_two_b,
    ] {
        assert!(text(s.place(who, &coins(FULL, UMEC))).contains("no active ME ID"));
        assert!(s.quote(who).is_err());
    }
    // A read that fails is said to be one.
    let unread = text(s.place(&people.query_error, &coins(FULL, UMEC)));
    assert!(unread.contains("ME ID query failed"), "{unread}");
}

/// The history belongs to the person, so it follows them to a new address, and
/// so does the deposit they already have.
#[test]
fn the_history_follows_the_person_to_a_new_address() {
    let mut s = start(|_| ()).unwrap();
    s.history(Version::Two, 0, &[ON_TIME; 3]);
    let old = s.chain.people.level_two.clone();
    let new = s.chain.account("new wallet");
    s.chain.fund(&new, 1_000, UMEC);
    s.place(&old, &coins(REDUCED, UMEC)).unwrap();
    s.chain.dids.not_found(&old);
    s.chain
        .dids
        .found(&new, DidRecord::active(DID, 2, HOME_REGION));
    assert_eq!(s.quote(&new).unwrap().standing, Standing::Good);
    assert!(text(s.place(&new, &coins(REDUCED, UMEC))).contains("already has a deposit"));
}

// ------------------------------------------------------------------ the settings

#[test]
fn settings_that_would_let_everyone_through_are_refused() {
    assert!(start(|m| m.policy.streak = 0).is_err());
    assert!(start(|m| m.reduced = Uint128::new(FULL + 1)).is_err());
    let not_a_book = |m: &mut InstantiateMsg| {
        m.book = me_testing::MeApi::new().account("a person").to_string();
    };
    let err = format!("{:#}", start(not_a_book).err().unwrap());
    assert!(err.contains("is not Tab's book"), "{err}");
}
