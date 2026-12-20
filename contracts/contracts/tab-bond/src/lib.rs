//! `tab-bond`: service Bonds on ME Network.
//!
//! A Bond only caps credit (tab-book reads `free_sum`) and is never slashed,
//! except that the vault may `take` from the free Bond of a service whose tab
//! it financed and lost on.
//!
//! - `deposit`: anyone, with one coin, for a registered service in a denom it
//!   accepts (read from the registry's `billing`).
//! - `request_withdraw`, `cancel_withdraw`, `withdraw`: the service owner as the
//!   registry records it. A request moves an amount from free to pending and
//!   (re)starts the notice; `withdraw` pays it once the notice has passed.
//!   Both the request and the withdrawal are refused when they would leave the
//!   free Bond below what the vaults require: `required_bond` summed over the
//!   vault and every retiring vault, each answer and the sum capped at the
//!   Bond. A vault that does not answer counts as requiring nothing for a
//!   request, and for a withdrawal after one more notice; the others' answers
//!   always count. A vault that answers holds at most the whole Bond, while it
//!   answers.
//! - `propose_removal`, `remove_vault`: curation stops holding services to a
//!   retiring vault: one notice after proposing it when a named service and
//!   denom show it does not answer as a vault must (its answer fails or is
//!   above that Bond), otherwise after the registry's migrate delay. The
//!   removal is in force without anyone's call once its delay passes.
//! - A retiring vault that reports nothing advanced and nothing owed back is
//!   released by `release_vaults` and before every withdrawal request and
//!   withdrawal.
//! - `take`: the vault only, from the free Bond first and then from the amount
//!   pending withdrawal, so requesting a withdrawal never escapes first loss.
//! - The vault is set, and may be replaced, in two steps: the registry's current curation
//!   proposes a contract that answers `required_bond`, and anyone accepts it
//!   the longer of twice the notice plus one second and the registry's
//!   migrate delay later, if curation has not changed. The bond keeps no
//!   curation of its own; it reads the registry's live.
//! - A requested withdrawal keeps counting toward credit (`credit` in `free`
//!   and `free_sum`, what tab-book reads) for `credit_grace_secs` after the
//!   request, shorter than the notice; the vault's cover reads `free`.
//! - Answers from the registry and the vault are read with local shapes that
//!   ignore fields added later (`peers`).
//! - Per (service, denom): `free = staked - withdrawn - taken - pending`, and
//!   the contract's bank balance in a denom is the sum of `free + pending`.
//!
//! Nothing here reads ME ID. The interface is in `tab_types::bond`.
#![forbid(unsafe_code)]
pub mod contract;
pub mod error;
pub mod peers;
pub mod state;

pub use crate::error::ContractError;
