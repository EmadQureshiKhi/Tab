//! `tab-rounds`: community payout rounds on ME Network.
//!
//! An AI drafts a split from task records, a quorum of verified approvers
//! approves that exact split, and the contract pays only active ME IDs of the
//! round's region, in MEC, in `multi_send` messages. The interface, the
//! canonical split bytes and the events are in `tab_types::rounds` and
//! `tab_types::events`; the module docs of `tab_types::rounds` state every rule.
//!
//! How this contract keeps them:
//! - Each execute reads a person's ME ID at most once (`me_id::MeIdCache`).
//!   An unreadable ME ID aborts the call and is never taken as "no ID"; refunds
//!   (`close_round`, `cancel_round`) and `fund` read nothing, so getting money
//!   back always works.
//! - A line is pinned to the address and DID it was appended with, both unique
//!   in the split; a payout skips the line (`no_id`) if the address now holds
//!   another DID, so each DID is paid at most once per round.
//! - Approvals are keyed by split version and bound to the exact `split_hash`;
//!   the approval that reaches quorum re-reads every approver who approved.
//! - `processed` counts lines paid or skipped, so a payee whose ME ID cannot be
//!   read holds up only `pay{limit}` at its own line: `pay_lines` pays the rest,
//!   and the capped deadlines bound how long the pool can wait for `close_round`.
//! - The cursor, line states, totals and payment move together: a failed
//!   `multi_send` fails the transaction and nothing changes.
//!
//! Versions: `cw2` records this crate's version. Whenever the stored layout
//! changes (a field of a stored type, a key, a new map), raise the crate's
//! version in its `Cargo.toml` (`version = "x.y.z"` in place of
//! `version.workspace = true`, letting cargo update `Cargo.lock`) and backfill
//! the old layout in `migrate`, matched on the stored version it migrates
//! from. `migrate` already refuses another contract and an older version.
//! 0.1.0 is the first released layout.

pub mod contract;
pub mod error;
pub mod query;
pub mod state;

pub use crate::error::ContractError;
