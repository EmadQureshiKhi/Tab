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
//! - Merkle mode stores no lines: `seal_tree` keeps a root, a count and a
//!   total, and `claim` hashes each claimed line itself (never taking a leaf
//!   hash from the caller), checks its proof against the root, keeps a claim
//!   set by leaf index, a paid-DID set and a paid-address set (one payment
//!   per address and per DID per round), and refuses any claim that would
//!   take `paid + skipped` past the sealed total (itself at most the pool),
//!   so `close_round` can always return `pool - paid`.
//!
//! Versions: `cw2` records this crate's version. Whenever the stored layout
//! changes (a field of a stored type, a key, a new map), raise the crate's
//! version in its `Cargo.toml` (`version = "x.y.z"` in place of
//! `version.workspace = true`, letting cargo update `Cargo.lock`) and backfill
//! the old layout in `migrate`, matched on the stored version it migrates
//! from. `migrate` already refuses another contract and an older version.
//! 0.1.0 is the first released layout; 0.2.0 kept it. 0.3.0 adds a round's
//! `mode` and `root` with defaults (`lines`, none), so rounds stored earlier
//! read unchanged and `migrate` rewrites nothing, plus the `claims`,
//! `paid_dids` and `paid_addresses` maps, which only Merkle-mode rounds write.
//! 0.4.0 adds a round's `tree_version`, `return_rule` and `funders` (absent:
//! none, `refund_to`, 0, so a round stored by 0.3.0 keeps its version 1 tree
//! and its return rule) and the `contributions` map, which only rounds created
//! from 0.4.0 on write; `migrate` takes 0.3.0 or later and rewrites nothing.
//!
//! - Version 2 trees: `seal_tree` checks that the root commits to the stated
//!   total over the given top hash, and `claim` checks the sums along each
//!   proof (`tab_merkle::v2`), so no set of claims pays past the total.
//! - Pro rata returns: `create_round` and `fund` record each contribution (at
//!   most `MAX_FUNDERS`), and `close_round` and `cancel_round` return the
//!   unspent pool to the contributors in proportion, remainders to the
//!   creator's `refund_to`, in one `multi_send`, reading no ME ID.
#![forbid(unsafe_code)]
pub mod contract;
pub mod error;
pub mod query;
pub mod state;

pub use crate::error::ContractError;
