//! Reads a person's payment history from Tab's book and decides whether it is
//! a good one. The part to copy into a contract of your own.
//!
//! Tab is post-paid: a service delivers first and the person pays later. Its
//! book keeps one record for each payment, with whether it was on time, under
//! the person's ME ID number (DID).
//!
//! Everything here fails closed. Only a history that was read in full and
//! meets the policy is [`Standing::Good`]; no history, and one that cannot be
//! read, are answers of their own, and neither is good.

use std::collections::VecDeque;

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, QuerierWrapper, StdError, StdResult, Uint128};
use serde::{Deserialize, Serialize};

/// What makes a history good.
#[cw_serde]
pub struct Policy {
    /// How many of the latest payments must all have been on time; at least 1.
    pub streak: u32,
    /// What those payments must add up to, in base units, so that a few
    /// one-unit payments do not buy a good name.
    pub min_total: Uint128,
}

/// What a person's history says.
#[cw_serde]
pub enum Standing {
    /// The latest payments meet the policy and nothing is overdue.
    Good,
    /// No payment that counts.
    NoHistory,
    /// Payments that count, but fewer or smaller than the policy asks for.
    TooLittle,
    /// One of the latest payments was late.
    PaidLate,
    /// A tab is overdue now.
    Delinquent,
    /// The book did not give an answer this contract can read.
    Unreadable,
}

// The two questions this contract asks the book, spelled as the book expects.

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum BookQuery<'a> {
    Owner {
        did: &'a str,
    },
    History {
        did: &'a str,
        denom: &'a str,
        start_after: Option<u32>,
        limit: u32,
    },
}

// The answers, with only the fields used here. These are plain structs and not
// `#[cw_serde]` ones on purpose: `cw_serde` refuses fields it does not know,
// and the book adds fields as it grows. Version 1 of the book (ME mainnet when
// this was written) and version 2 (testnet) differ in just that way.

#[derive(Deserialize)]
struct OwnerAnswer {
    owner: Owner,
}

#[derive(Deserialize)]
struct Owner {
    /// Tabs marked overdue and not paid since.
    delinquent_tabs: u32,
}

#[derive(Deserialize)]
struct HistoryAnswer {
    records: Vec<Entry>,
}

#[derive(Deserialize)]
struct Entry {
    index: u32,
    record: Payment,
}

#[derive(Deserialize)]
struct Payment {
    amount: Uint128,
    /// Whether it was paid inside the service's settlement window.
    on_time: bool,
    /// Whether the service was one Tab's curators had approved.
    curated: bool,
    /// Whether the service had a Bond at stake.
    bonded: bool,
    /// The ME ID of the service's owner. Only version 2 has it, and there it
    /// is null in records older than that version.
    #[serde(default)]
    owner_did: Option<String>,
}

/// Most entries the book gives in one answer.
const PAGE: u32 = 100;
/// The book keeps a person's last 512 payments in each denom, so six pages
/// read them all.
const MAX_PAGES: u32 = 6;

/// The standing of the person with ME ID number `did`, from their payments in
/// `denom`. It never fails: what cannot be read is [`Standing::Unreadable`].
pub fn standing(
    querier: &QuerierWrapper,
    book: &Addr,
    denom: &str,
    did: &str,
    policy: &Policy,
) -> Standing {
    read(querier, book, denom, did, policy).unwrap_or(Standing::Unreadable)
}

/// Fails unless `book` answers as Tab's book does. For `instantiate`, so that
/// a wrong address is found then and not by the first person refused.
pub fn check_book(querier: &QuerierWrapper, book: &Addr, denom: &str) -> StdResult<()> {
    history_page(querier, book, denom, "0", None).map(|_| ())
}

fn read(
    querier: &QuerierWrapper,
    book: &Addr,
    denom: &str,
    did: &str,
    policy: &Policy,
) -> StdResult<Standing> {
    // The payments first: for someone the book has never seen they are an empty
    // list, while the `owner` query is an error, and a contract cannot tell one
    // query error from another (the chain replaces the text with a code).
    let latest = latest_payments(querier, book, denom, did, policy.streak as usize)?;
    if latest.is_empty() {
        return Ok(Standing::NoHistory);
    }
    let answer: OwnerAnswer = querier.query_wasm_smart(book, &BookQuery::Owner { did })?;
    if answer.owner.delinquent_tabs > 0 {
        return Ok(Standing::Delinquent);
    }
    if latest.iter().any(|payment| !payment.on_time) {
        return Ok(Standing::PaidLate);
    }
    let mut total = Uint128::zero();
    for payment in &latest {
        total = total.checked_add(payment.amount)?;
    }
    if latest.len() < policy.streak as usize || total < policy.min_total {
        return Ok(Standing::TooLittle);
    }
    Ok(Standing::Good)
}

/// The person's latest payments that count, at most `streak` of them. The book
/// lists the oldest first, so this reads to the end.
fn latest_payments(
    querier: &QuerierWrapper,
    book: &Addr,
    denom: &str,
    did: &str,
    streak: usize,
) -> StdResult<VecDeque<Payment>> {
    let mut latest = VecDeque::new();
    let mut start_after = None;
    for _ in 0..MAX_PAGES {
        let records = history_page(querier, book, denom, did, start_after)?;
        let last_page = records.len() < PAGE as usize;
        start_after = records.last().map(|entry| entry.index);
        for Entry { record, .. } in records {
            if counts(&record, did) {
                latest.push_back(record);
                if latest.len() > streak {
                    latest.pop_front();
                }
            }
        }
        if last_page {
            return Ok(latest);
        }
    }
    // More than the book keeps today. What was not read could be the latest
    // payments, and those may be late ones, so this is not an answer.
    Err(StdError::generic_err("the history is longer than expected"))
}

/// Whether a payment says anything about the person: it went to a service the
/// curators approved, with a Bond at stake, that is not the person's own. Tab's
/// own credit limit asks the same of a payment. Version 1 of the book does
/// not name the service's owner, so there the first two are the whole guard
/// against people paying themselves.
fn counts(payment: &Payment, did: &str) -> bool {
    payment.curated && payment.bonded && payment.owner_did.as_deref() != Some(did)
}

fn history_page(
    querier: &QuerierWrapper,
    book: &Addr,
    denom: &str,
    did: &str,
    start_after: Option<u32>,
) -> StdResult<Vec<Entry>> {
    let query = BookQuery::History {
        did,
        denom,
        start_after,
        limit: PAGE,
    };
    let answer: HistoryAnswer = querier.query_wasm_smart(book, &query)?;
    Ok(answer.records)
}
