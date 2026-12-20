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
//!   free Bond below the vault's `required_bond`.
//! - `take`: the vault only, from the free Bond first and then from the amount
//!   pending withdrawal, so requesting a withdrawal never escapes first loss.
//! - The vault is set once, in two steps: the registry's current curation
//!   proposes a contract that answers `required_bond`, and anyone accepts it
//!   twice the notice plus one second later if curation has not changed. The bond keeps no
//!   curation of its own; it reads the registry's live.
//! - Answers from the registry and the vault are read with local shapes that
//!   ignore fields added later (`peers`).
//! - Per (service, denom): `free = staked - withdrawn - taken - pending`, and
//!   the contract's bank balance in a denom is the sum of `free + pending`.
//!
//! Nothing here reads ME ID. The interface is in `tab_types::bond`.

pub mod contract;
pub mod error;
pub mod peers;
pub mod state;

pub use crate::error::ContractError;
