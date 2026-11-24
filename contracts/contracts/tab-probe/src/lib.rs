//! `tab-probe`: a small contract that measures ME Network before Tab depends on it.
//!
//! - `whoami {}` reads the sender's ME ID live and emits it as attributes.
//! - `whois {address}` returns the parsed lookup; `did_raw {address}` returns
//!   the chain's raw answer or its error text verbatim, so the exact code-111
//!   text can be read on any network with a free query.
//! - Gas tests: `verify_sig` (one secp256k1 check), `multi_send` (one ME
//!   `multi_send` with N outputs), `limit_bench` (one credit-limit computation
//!   over N records, up to 512), `limit_bench_storage` (the same with the
//!   records stored in and read back from contract storage).
#![forbid(unsafe_code)]
pub mod bench;
pub mod contract;
pub mod error;
pub mod msg;
pub mod state;

pub use crate::error::ContractError;
