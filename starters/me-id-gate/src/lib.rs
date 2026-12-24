//! A poll where each verified person votes once.
//!
//! `gate.rs` decides who may pass, from the sender's live ME ID. This file
//! does the once: it stores each vote under the person's ME ID number (the
//! DID), not under their address. An address is cheap, and one person can use
//! many; an ME ID is one per person and follows them if they move it to a new
//! address, so a vote stored under the DID cannot be cast again from there.
#![forbid(unsafe_code)]
pub mod gate;
pub mod msg;

use cosmwasm_std::{
    entry_point, to_json_binary, Addr, Binary, Deps, DepsMut, Env, MessageInfo, Response, StdError,
    StdResult,
};
use cw_storage_plus::{Item, Map};
use thiserror::Error;

use gate::GateError;
use msg::{EligibleResponse, ExecuteMsg, InstantiateMsg, Poll, QueryMsg, VoteResponse};

const POLL: Item<Poll> = Item::new("poll");
/// The option each person chose, by DID.
const VOTES: Map<&str, u32> = Map::new("votes");

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error(transparent)]
    Std(#[from] StdError),
    #[error(transparent)]
    Gate(#[from] GateError),
    #[error("the poll is closed")]
    Closed,
    #[error("ME ID {did} has already voted")]
    AlreadyVoted { did: String },
    #[error("there is no option {option}")]
    NoSuchOption { option: u32 },
    #[error("a vote takes no money")]
    FundsSent,
}

#[entry_point]
pub fn instantiate(
    deps: DepsMut,
    env: Env,
    _info: MessageInfo,
    msg: InstantiateMsg,
) -> StdResult<Response> {
    msg.gate.check()?;
    if !(2..=10).contains(&msg.options.len()) {
        return Err(StdError::generic_err("a poll has 2 to 10 options"));
    }
    if msg.closes_at <= env.block.time.seconds() {
        return Err(StdError::generic_err("closes_at has already passed"));
    }
    let poll = Poll {
        counts: vec![0; msg.options.len()],
        question: msg.question,
        options: msg.options,
        gate: msg.gate,
        closes_at: msg.closes_at,
    };
    POLL.save(deps.storage, &poll)?;
    Ok(Response::new())
}

#[entry_point]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    let ExecuteMsg::Vote { option } = msg;
    // Money sent here could never leave: refuse it.
    if !info.funds.is_empty() {
        return Err(ContractError::FundsSent);
    }
    let mut poll = POLL.load(deps.storage)?;
    let did = may_vote(deps.as_ref(), &env, &poll, &info.sender)?;
    let count = poll
        .counts
        .get_mut(option as usize)
        .ok_or(ContractError::NoSuchOption { option })?;
    *count += 1;
    POLL.save(deps.storage, &poll)?;
    VOTES.save(deps.storage, &did, &option)?;
    // ME Hub fails a transaction that emits an empty attribute value. These
    // are never empty; a region can be, so think before emitting one.
    Ok(Response::new()
        .add_attribute("action", "vote")
        .add_attribute("did", did)
        .add_attribute("option", option.to_string()))
}

/// The DID of the person behind `voter`, if they may vote now.
fn may_vote(deps: Deps, env: &Env, poll: &Poll, voter: &Addr) -> Result<String, ContractError> {
    if env.block.time.seconds() >= poll.closes_at {
        return Err(ContractError::Closed);
    }
    let did = poll.gate.admit(&deps.querier, voter)?.did;
    if VOTES.has(deps.storage, &did) {
        return Err(ContractError::AlreadyVoted { did });
    }
    Ok(did)
}

#[entry_point]
pub fn query(deps: Deps, env: Env, msg: QueryMsg) -> StdResult<Binary> {
    match msg {
        QueryMsg::Poll {} => to_json_binary(&POLL.load(deps.storage)?),
        QueryMsg::Eligible { address } => {
            let voter = deps.api.addr_validate(&address)?;
            let reason = match may_vote(deps, &env, &POLL.load(deps.storage)?, &voter) {
                Ok(_) => String::new(),
                // Not being able to tell is an error, not a "no".
                Err(ContractError::Gate(GateError::Unreadable(e))) => {
                    return Err(StdError::generic_err(e.to_string()))
                }
                Err(ContractError::Std(e)) => return Err(e),
                Err(why) => why.to_string(),
            };
            to_json_binary(&EligibleResponse {
                eligible: reason.is_empty(),
                reason,
            })
        }
        QueryMsg::Vote { did } => to_json_binary(&VoteResponse {
            option: VOTES.may_load(deps.storage, &did)?,
        }),
    }
}
