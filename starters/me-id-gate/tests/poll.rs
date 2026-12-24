//! The poll on a test chain that behaves like ME Network.

use cosmwasm_std::{coins, Addr, StdResult};
use me_id_gate::msg::{EligibleResponse, ExecuteMsg, InstantiateMsg, Poll, QueryMsg, VoteResponse};
use me_id_gate::{execute, gate::Gate, instantiate, query};
use me_testing::cw_multi_test::error::AnyResult;
use me_testing::cw_multi_test::{AppResponse, ContractWrapper, Executor};
use me_testing::{DidRecord, MeChain, HOME_REGION, UMEC};

struct Setup {
    chain: MeChain,
    poll: Addr,
}

/// A chain with an open poll on it, for level 1 of any region unless `change` says otherwise.
fn start(change: impl FnOnce(&mut InstantiateMsg)) -> AnyResult<Setup> {
    let mut chain: MeChain = MeChain::new();
    let code = chain
        .app
        .store_code(Box::new(ContractWrapper::new(execute, instantiate, query)));
    let mut msg = InstantiateMsg {
        question: "Where should the meetup be?".into(),
        options: vec!["Nairobi".into(), "Mombasa".into()],
        gate: Gate {
            min_kyc: 1,
            region: None,
        },
        closes_at: chain.app.block_info().time.seconds() + 86_400,
    };
    change(&mut msg);
    let organiser = chain.account("organiser");
    let poll = chain
        .app
        .instantiate_contract(code, organiser, &msg, &[], "poll", None)?;
    Ok(Setup { chain, poll })
}

impl Setup {
    fn vote(&mut self, who: &Addr, option: u32) -> AnyResult<AppResponse> {
        self.chain.app.execute_contract(
            who.clone(),
            self.poll.clone(),
            &ExecuteMsg::Vote { option },
            &[],
        )
    }

    /// Votes, expecting to be refused with `why`.
    fn refused(&mut self, who: &Addr, why: &str) {
        let before = self.poll().counts;
        let err = format!("{:#}", self.vote(who, 0).unwrap_err());
        assert!(err.contains(why), "expected {why:?} in {err:?}");
        assert_eq!(self.poll().counts, before);
    }

    fn poll(&self) -> Poll {
        self.ask(&QueryMsg::Poll {}).unwrap()
    }

    fn eligible(&self, who: &Addr) -> StdResult<EligibleResponse> {
        self.ask(&QueryMsg::Eligible {
            address: who.to_string(),
        })
    }

    fn ask<T: serde::de::DeserializeOwned>(&self, msg: &QueryMsg) -> StdResult<T> {
        self.chain.app.wrap().query_wasm_smart(&self.poll, msg)
    }
}

#[test]
fn a_verified_person_votes_once() {
    let mut s = start(|_| ()).unwrap();
    let people = s.chain.people.clone();

    assert!(s.eligible(&people.level_one).unwrap().eligible);
    s.vote(&people.level_one, 1).unwrap();
    s.vote(&people.level_two, 0).unwrap();
    s.vote(&people.wrong_region, 1).unwrap(); // any region, in this poll
    assert_eq!(s.poll().counts, [1, 2]);

    s.refused(&people.level_one, "has already voted");
    let answer = s.eligible(&people.level_one).unwrap();
    assert!(!answer.eligible && answer.reason.contains("has already voted"));

    // The vote is on record under the person's ME ID number.
    let vote = |did: &str| -> VoteResponse { s.ask(&QueryMsg::Vote { did: did.into() }).unwrap() };
    assert_eq!(vote("2612120000003").option, Some(1));
    assert_eq!(vote("999").option, None);
}

/// Why votes are stored by DID. Stored by address, this would be two votes.
#[test]
fn moving_an_me_id_to_a_new_address_gives_no_second_vote() {
    let mut s = start(|_| ()).unwrap();
    let old = s.chain.people.level_one.clone();
    s.vote(&old, 0).unwrap();

    let new = s.chain.account("the same person's new wallet");
    s.chain.dids.not_found(&old);
    s.chain
        .dids
        .found(&new, DidRecord::active("2612120000003", 1, HOME_REGION));
    s.refused(&new, "2612120000003 has already voted");
    s.refused(&old, "has no ME ID");
}

#[test]
fn people_who_do_not_meet_the_gate_are_refused() {
    let mut s = start(|m| {
        m.gate = Gate {
            min_kyc: 2,
            region: Some(HOME_REGION.into()),
        }
    })
    .unwrap();
    let people = s.chain.people.clone();
    s.refused(&people.no_id, "has no ME ID");
    s.refused(&people.sub_account, "has no ME ID"); // only the main address counts
    s.refused(&people.inactive, "is not active");
    s.refused(&people.level_one, "at KYC level 1, and this needs level 2");
    s.refused(
        &people.wrong_region,
        r#"of region "nga", and this is for "ken""#,
    );
    s.vote(&people.level_two, 0).unwrap();

    // The level is read again at every vote, so someone verified further since gets in.
    s.chain.dids.set_level(&people.level_one, 2);
    s.vote(&people.level_one, 0).unwrap();
    assert_eq!(s.poll().counts, [2, 0]);
}

/// "Could not read" is an error everywhere, and never "no ME ID".
#[test]
fn a_failed_read_stops_the_vote_and_the_question() {
    let mut s = start(|_| ()).unwrap();
    let who = s.chain.people.query_error.clone();
    s.refused(&who, "ME ID query failed");
    assert!(s.eligible(&who).is_err());

    // A level the chain adds later is not guessed at.
    let who = s.chain.people.level_two.clone();
    s.chain
        .dids
        .update(&who, |r| r.kyc_level = "KYC_LEVEL_SIX".into());
    s.refused(&who, "could not be read");
}

#[test]
fn votes_stop_at_closing_time() {
    let mut s = start(|_| ()).unwrap();
    let people = s.chain.people.clone();
    s.chain.advance(86_399);
    s.vote(&people.level_one, 0).unwrap();
    s.chain.advance(1);
    s.refused(&people.level_two, "the poll is closed");
}

#[test]
fn unknown_options_and_money_are_refused() {
    let mut s = start(|_| ()).unwrap();
    let who = s.chain.people.level_two.clone();
    assert!(s.vote(&who, 2).is_err());
    assert!(s
        .chain
        .app
        .execute_contract(
            who.clone(),
            s.poll.clone(),
            &ExecuteMsg::Vote { option: 0 },
            &coins(1, UMEC)
        )
        .is_err());
    // Neither used up the person's vote.
    s.vote(&who, 0).unwrap();
}

#[test]
fn a_poll_that_makes_no_sense_is_refused() {
    let bad: [fn(&mut InstantiateMsg); 6] = [
        |m| m.gate.min_kyc = 0,
        |m| m.gate.min_kyc = 6,
        |m| m.gate.region = Some(String::new()),
        |m| m.options = vec!["Nairobi".into()],
        |m| m.options = vec!["x".into(); 11],
        |m| m.closes_at = 1_797_120_000,
    ];
    for change in bad {
        assert!(start(change).is_err());
    }
}
