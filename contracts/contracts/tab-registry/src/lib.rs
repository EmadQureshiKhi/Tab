//! `tab-registry`: Tab's service registry on ME Network.
//!
//! - `register_service`: the sender's live ME ID must be active at KYC level 1
//!   or higher (tier 1 or 2); the sender becomes the owner and its DID is
//!   recorded as `owner_did`. The operator may be another key.
//! - Every later change goes through one timelocked queue: the owner queues
//!   price, collection, window and operator changes; curation queues tier and
//!   config changes; anyone applies a change once the block time reaches its
//!   `eta`; the proposer or curation cancels one. A change is validated when
//!   queued and again, against the state then, when applied.
//! - Prices are what tab-book bills by (`billing`), so a price only changes
//!   after the timelock, and only to a positive value in an accepted denom.
//!
//! The interface is in `tab_types::registry`; events in `tab_types::events`.
#![forbid(unsafe_code)]
pub mod contract;
pub mod error;
pub mod query;
pub mod state;
pub mod validate;

pub use crate::error::ContractError;
