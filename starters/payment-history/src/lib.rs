//! A deposit that is smaller for people who pay on time.
//!
//! Think of a tool library: everyone leaves a deposit, and someone with a good
//! payment history leaves less. The history is Tab's, a public record of who
//! pays for what they used and when, and each person is their ME ID.
//!
//! `standing.rs` reads the history and judges it. This file sets the deposit by
//! it, takes the money and gives it back.
#![forbid(unsafe_code)]
pub mod msg;
pub mod standing;

use cosmwasm_std::{
    coins, ensure, entry_point, to_json_binary, Addr, BankMsg, Binary, Coin, Deps, DepsMut, Env,
    MessageInfo, QuerierWrapper, Response, StdError, StdResult,
};
use cw_storage_plus::{Item, Map};
use me_id::{lookup, Lookup, MeIdError};
use thiserror::Error;

use msg::{Config, Deposit, DepositResponse, ExecuteMsg, InstantiateMsg, QueryMsg, QuoteResponse};
use standing::{check_book, standing, Standing};

const CONFIG: Item<Config> = Item::new("config");
/// Deposits held, by DID: a person has one, whatever address they use.
const DEPOSITS: Map<&str, Deposit> = Map::new("deposits");

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error(transparent)]
    Std(#[from] StdError),
    /// The chain could not say who this is. Never taken for "no ME ID".
    #[error(transparent)]
    MeId(#[from] MeIdError),
    #[error("{address} has no active ME ID with a KYC level")]
    NotVerified { address: Addr },
    #[error("send exactly {needed}: the payment history reads {standing:?}")]
    WrongDeposit { needed: Coin, standing: Standing },
    #[error("ME ID {did} already has a deposit here")]
    AlreadyHeld { did: String },
    #[error("no deposit is held for ME ID {did}")]
    NoDeposit { did: String },
    #[error("only the desk may return this before {held_until}")]
    TooEarly { held_until: u64 },
    #[error("returning a deposit takes no money")]
    FundsSent,
}

#[entry_point]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    msg: InstantiateMsg,
) -> StdResult<Response> {
    // A streak of zero would call everyone good, and a reduced deposit above
    // the full one would punish paying on time.
    if msg.policy.streak == 0 {
        return Err(StdError::generic_err("policy.streak must be at least 1"));
    }
    if msg.reduced > msg.full {
        return Err(StdError::generic_err("reduced must not be above full"));
    }
    let config = Config {
        desk: info.sender,
        book: deps.api.addr_validate(&msg.book)?,
        denom: msg.denom,
        full: msg.full,
        reduced: msg.reduced,
        policy: msg.policy,
        hold_secs: msg.hold_secs,
    };
    check_book(&deps.querier, &config.book, &config.denom)
        .map_err(|e| StdError::generic_err(format!("{} is not Tab's book: {e}", config.book)))?;
    CONFIG.save(deps.storage, &config)?;
    Ok(Response::new())
}

#[entry_point]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response, ContractError> {
    match msg {
        ExecuteMsg::PlaceDeposit {} => place_deposit(deps, env, info),
        ExecuteMsg::ReturnDeposit { did } => return_deposit(deps, env, info, did),
    }
}

fn place_deposit(deps: DepsMut, env: Env, info: MessageInfo) -> Result<Response, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    // Quoted again here, in the transaction that takes the money: a history can
    // turn bad between the quote and the signature.
    let quote = quote(&deps.querier, &config, &info.sender)?;
    let did = quote.did;
    ensure!(
        !DEPOSITS.has(deps.storage, &did),
        ContractError::AlreadyHeld { did }
    );
    let amount = quote.deposit.amount;
    let paid = match info.funds.as_slice() {
        [] => amount.is_zero(),
        [coin] => *coin == quote.deposit,
        _ => false,
    };
    ensure!(
        paid,
        ContractError::WrongDeposit {
            needed: quote.deposit,
            standing: quote.standing,
        }
    );
    let held_until = env.block.time.seconds().saturating_add(config.hold_secs);
    DEPOSITS.save(
        deps.storage,
        &did,
        &Deposit {
            payer: info.sender,
            amount,
            held_until,
        },
    )?;
    Ok(Response::new()
        .add_attribute("action", "place_deposit")
        .add_attribute("did", did)
        .add_attribute("amount", amount)
        .add_attribute("standing", format!("{:?}", quote.standing)))
}

fn return_deposit(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
) -> Result<Response, ContractError> {
    ensure!(info.funds.is_empty(), ContractError::FundsSent);
    let config = CONFIG.load(deps.storage)?;
    let Some(deposit) = DEPOSITS.may_load(deps.storage, &did)? else {
        return Err(ContractError::NoDeposit { did });
    };
    let held_until = deposit.held_until;
    ensure!(
        info.sender == config.desk || env.block.time.seconds() >= held_until,
        ContractError::TooEarly { held_until }
    );
    DEPOSITS.remove(deps.storage, &did);
    let mut response = Response::new()
        .add_attribute("action", "return_deposit")
        .add_attribute("did", did)
        .add_attribute("amount", deposit.amount);
    // The bank refuses to send zero, so a waived deposit sends nothing.
    if !deposit.amount.is_zero() {
        response = response.add_message(BankMsg::Send {
            to_address: deposit.payer.into(),
            amount: coins(deposit.amount.u128(), config.denom),
        });
    }
    Ok(response)
}

/// What the person at `address` would pay now.
fn quote(
    querier: &QuerierWrapper,
    config: &Config,
    address: &Addr,
) -> Result<QuoteResponse, ContractError> {
    let id = match lookup(querier, address.as_str())? {
        Lookup::Found(id) if id.active && id.kyc_level > 0 => id,
        _ => {
            return Err(ContractError::NotVerified {
                address: address.clone(),
            })
        }
    };
    let standing = standing(
        querier,
        &config.book,
        &config.denom,
        &id.did,
        &config.policy,
    );
    // Good is the only way to the smaller deposit; everything else, a history
    // that cannot be read included, pays in full and is served all the same.
    let amount = match standing {
        Standing::Good => config.reduced,
        _ => config.full,
    };
    Ok(QuoteResponse {
        did: id.did,
        deposit: Coin {
            denom: config.denom.clone(),
            amount,
        },
        standing,
    })
}

#[entry_point]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> StdResult<Binary> {
    let config = CONFIG.load(deps.storage)?;
    match msg {
        QueryMsg::Config {} => to_json_binary(&config),
        QueryMsg::Quote { address } => {
            let address = deps.api.addr_validate(&address)?;
            let quote = quote(&deps.querier, &config, &address)
                .map_err(|e| StdError::generic_err(e.to_string()))?;
            to_json_binary(&quote)
        }
        QueryMsg::Deposit { did } => to_json_binary(&DepositResponse {
            deposit: DEPOSITS.may_load(deps.storage, &did)?,
        }),
    }
}
