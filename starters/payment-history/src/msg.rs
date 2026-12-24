//! What the contract is asked and what it answers.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, Coin, Uint128};

use crate::standing::{Policy, Standing};

#[cw_serde]
pub struct InstantiateMsg {
    /// Tab's book on this network.
    pub book: String,
    /// What deposits are in, and which payments are looked at: `umec` or `uusdt`.
    pub denom: String,
    /// The deposit for everyone.
    pub full: Uint128,
    /// The deposit for people with a good payment history; zero waives it.
    pub reduced: Uint128,
    pub policy: Policy,
    /// After this many seconds anyone may have a deposit sent back.
    pub hold_secs: u64,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Pay exactly the deposit `quote` names, or send nothing if it is zero.
    PlaceDeposit {},
    /// Send a deposit back to the person who paid it. The desk (whoever
    /// instantiated the contract) may at any time, anyone once `hold_secs` have passed.
    ReturnDeposit { did: String },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(Config)]
    Config {},
    /// The deposit `address` would pay now, and why.
    #[returns(QuoteResponse)]
    Quote { address: String },
    /// The deposit held for the person with this ME ID number, if any.
    #[returns(DepositResponse)]
    Deposit { did: String },
}

/// The settings, as stored and as answered.
#[cw_serde]
pub struct Config {
    pub desk: Addr,
    pub book: Addr,
    pub denom: String,
    pub full: Uint128,
    pub reduced: Uint128,
    pub policy: Policy,
    pub hold_secs: u64,
}

#[cw_serde]
pub struct QuoteResponse {
    pub did: String,
    pub deposit: Coin,
    pub standing: Standing,
}

/// A deposit held.
#[cw_serde]
pub struct Deposit {
    /// Who paid it, and who gets it back.
    pub payer: Addr,
    pub amount: Uint128,
    /// Unix time in seconds from which anyone may have it sent back.
    pub held_until: u64,
}

#[cw_serde]
pub struct DepositResponse {
    pub deposit: Option<Deposit>,
}
