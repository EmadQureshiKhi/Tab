//! What the contract is asked and what it answers.

use cosmwasm_schema::{cw_serde, QueryResponses};

use crate::gate::Gate;

#[cw_serde]
pub struct InstantiateMsg {
    pub question: String,
    /// 2 to 10 answers to choose from.
    pub options: Vec<String>,
    /// Who may vote.
    pub gate: Gate,
    /// Unix time in seconds; votes count until just before it.
    pub closes_at: u64,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Vote for one option, by its place in the list from 0. Once per person.
    Vote { option: u32 },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    /// The question, who may vote and the count so far.
    #[returns(Poll)]
    Poll {},
    /// Whether `address` could vote now, and why not. Ask before asking someone to sign.
    #[returns(EligibleResponse)]
    Eligible { address: String },
    /// What the person with this ME ID number chose, if they voted.
    #[returns(VoteResponse)]
    Vote { did: String },
}

/// The whole poll, as stored and as answered.
#[cw_serde]
pub struct Poll {
    pub question: String,
    pub options: Vec<String>,
    /// Votes for each option, in the same order.
    pub counts: Vec<u64>,
    pub gate: Gate,
    pub closes_at: u64,
}

#[cw_serde]
pub struct EligibleResponse {
    pub eligible: bool,
    /// Why not, in words; empty when eligible.
    pub reason: String,
}

#[cw_serde]
pub struct VoteResponse {
    pub option: Option<u32>,
}
