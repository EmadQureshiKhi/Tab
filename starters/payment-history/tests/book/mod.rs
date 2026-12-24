//! A stand-in for Tab's book: it stores answers as JSON text and gives them
//! back as the real one does, in the shape of version 1 (ME mainnet when this
//! was written) or version 2 (testnet).

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{
    Binary, Deps, DepsMut, Empty, Env, MessageInfo, Order, Response, StdError, StdResult,
};
use cw_storage_plus::{Bound, Item, Map};

/// The answer to `owner`, by DID.
const OWNERS: Map<&str, String> = Map::new("owners");
/// The settlement records, by DID and place in the ring of 512.
const RECORDS: Map<(&str, u32), String> = Map::new("records");
/// The place of each person's oldest record: above 0 once the ring has wrapped.
const OLDEST: Map<&str, u32> = Map::new("oldest");
/// When set, every query fails, or is answered with this text.
const FAULT: Item<Fault> = Item::new("fault");

#[cw_serde]
pub enum Fault {
    Error,
    Answer(String),
}

#[cw_serde]
pub enum BookExecute {
    Set {
        did: String,
        owner: String,
        records: Vec<String>,
        oldest: u32,
    },
    Break(Fault),
}

/// The two queries, field for field as in the book's own `QueryMsg`. `cw_serde`
/// refuses unknown fields, so a misspelt question fails here too.
#[cw_serde]
pub enum BookQuery {
    Owner {
        did: String,
    },
    History {
        did: String,
        denom: String,
        start_after: Option<u32>,
        limit: Option<u32>,
    },
}

pub fn instantiate(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
    Ok(Response::new())
}

pub fn execute(deps: DepsMut, _: Env, _: MessageInfo, msg: BookExecute) -> StdResult<Response> {
    match msg {
        BookExecute::Set {
            did,
            owner,
            records,
            oldest,
        } => {
            OWNERS.save(deps.storage, &did, &owner)?;
            OLDEST.save(deps.storage, &did, &oldest)?;
            RECORDS.prefix(&did).clear(deps.storage, None);
            for (i, record) in records.iter().enumerate() {
                RECORDS.save(deps.storage, (&did, i as u32), record)?;
            }
        }
        BookExecute::Break(fault) => FAULT.save(deps.storage, &fault)?,
    }
    Ok(Response::new())
}

pub fn query(deps: Deps, _: Env, msg: BookQuery) -> StdResult<Binary> {
    match FAULT.may_load(deps.storage)? {
        Some(Fault::Error) => return Err(StdError::generic_err("the book is broken")),
        Some(Fault::Answer(text)) => return Ok(Binary::from(text.into_bytes())),
        None => (),
    }
    let text = match msg {
        BookQuery::Owner { did } => OWNERS.may_load(deps.storage, &did)?.ok_or_else(|| {
            StdError::generic_err(format!("no owner is registered for DID {did}"))
        })?,
        BookQuery::History {
            did,
            denom,
            start_after,
            limit,
        } => {
            // Only MEC has records here.
            let did = if denom == "umec" { did } else { String::new() };
            // Oldest first, starting again at place 0 after the ring's last
            // place, each page after the one named and of 100 at most.
            let oldest = OLDEST.may_load(deps.storage, &did)?.unwrap_or_default();
            let place = |from, to| {
                RECORDS
                    .prefix(&did)
                    .range(deps.storage, from, to, Order::Ascending)
            };
            let records = place(Some(Bound::inclusive(oldest)), None)
                .chain(place(None, Some(Bound::exclusive(oldest))))
                .collect::<StdResult<Vec<_>>>()?;
            let skip = match start_after {
                None => 0,
                Some(after) => records
                    .iter()
                    .position(|(i, _)| *i == after)
                    .map_or(records.len(), |at| at + 1),
            };
            let page: Vec<String> = records
                .iter()
                .skip(skip)
                .take(limit.unwrap_or(30).min(100) as usize)
                .map(|(i, record)| format!(r#"{{"index":{i},"record":{record}}}"#))
                .collect();
            format!(r#"{{"records":[{}]}}"#, page.join(","))
        }
    };
    Ok(Binary::from(text.into_bytes()))
}
