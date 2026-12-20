//! Tab book on ME Network: owners, agents, metered deliveries, settlement,
//! credit, delinquency and disputes. The interface is `tab_types::book`.
//!
//! - `owners`: owners, agents, authorisations and delegates.
//! - `metering`: `record_deliveries`, the agent-signed claims and the reject codes.
//! - `settlement`: `settle`, `settle_batch`, `prepay`, delinquency, the limit
//!   cache and the vault hooks.
//! - `disputes`: escrowed disputes and their deadlines.
//! - `cover`: the cover pool, which pays a service for a tab its person did
//!   not pay; the person still owes it.
//! - `vault`: the vault address, proposed by curation and accepted after a delay.
//! - `terms`: the terms curation changes through the registry's timelock.
//! - `queries`: every query in the interface.
//!
//! Curation is never stored here: every curation-only action reads it live
//! from the registry. Answers from the registry and bond are read into
//! lenient local types, so a field added there never breaks the book.
//!
//! Invariants (each has a test in `tests/`):
//! - the book's bank balance in each denom equals the dispute escrow in it
//!   plus money held for the vault plus the cover pool, because settlement
//!   and prepay forward every other coin in the same message;
//! - a tab's `open` is the sum of `amount` over its unsettled `Open`
//!   deliveries, and a person's open total is the sum over their tabs;
//! - an agent's spending never exceeds its cap, and an authorisation's
//!   `spent` never exceeds its `max`;
//! - a delivery's amount is its units times the registry price in that block;
//! - every delivery of a delinquent person is refused;
//! - settling, prepaying, revoking, freezing and disputing never read ME ID.
#![forbid(unsafe_code)]
pub mod contract;
pub mod cover;
mod credit;
pub mod disputes;
mod emit;
pub mod error;
mod external;
mod identity;
pub mod metering;
pub mod owners;
pub mod queries;
pub mod settlement;
pub mod state;
mod terms;
pub mod vault;

pub use crate::error::ContractError;

#[cfg(test)]
mod fee_tests;
#[cfg(test)]
mod migrate_tests;
