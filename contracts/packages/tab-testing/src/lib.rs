//! The test chain for Tab's contracts: [`me_testing`]'s, with Tab's custom
//! message type ([`tab_types::MeMsg`]) filled in.
//!
//! `me-testing` is the published crate that behaves like ME Network (ME ID
//! reads, `multi_send`, blocked module accounts, wasmd 0.43's event rules,
//! `me1...` addresses). It depends on no Tab crate, so it keeps its own copy of
//! the blocked accounts and of the denom rule; `tests/parity.rs` holds those
//! to `tab-types`, whose copies run on chain.
//!
//! ```no_run
//! use tab_testing::{MeChain, UMEC};
//! let mut chain = MeChain::new();
//! let alice = chain.people.level_two.clone();
//! chain.dids.deactivate(&alice); // change an ID mid-test
//! assert_eq!(chain.balance(&alice, UMEC), 1_000 * tab_testing::MEC);
//! ```
//!
//! Every contract test in this workspace builds on this crate; it is never
//! compiled into a contract.
#![forbid(unsafe_code)]

pub use me_testing::{
    blocked_error, check_wasmd_events, genesis_block, kyc_level_name, CheckedWasm, DidFixture,
    DidRecord, DidStargate, DidTable, MeApi, MeBank, People, BLOCK_SECS, CHAIN_ID,
    DID_NOT_FOUND_ERROR, DID_QUERY_PATH, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, ME_PREFIX,
    OTHER_REGION, STARTING_MEC, UMEC,
};

use cosmwasm_std::{Addr, Coin};
use tab_types::MeMsg;

/// The application type every Tab test uses.
pub type MeApp = me_testing::MeApp<MeMsg>;
/// A [`MeApp`] with the people registered in the ME ID table and funded.
pub type MeChain = me_testing::MeChain<MeMsg>;
/// The module that runs [`MeMsg::MultiSend`].
pub type MeMsgModule = me_testing::MultiSendModule<MeMsg>;
/// The value of that stateless type, so that a test wiring its own app writes
/// `.with_custom(MeMsgModule)`.
#[allow(non_upper_case_globals)]
pub const MeMsgModule: MeMsgModule = MeMsgModule::new();

/// Builds a [`MeApp`] answering ME ID reads from `dids`, with `funded` balances.
pub fn me_app(dids: &DidTable, funded: &[(Addr, Vec<Coin>)]) -> MeApp {
    me_testing::me_app(dids, funded)
}

/// Compiles and runs the code in the READMEs of the two published crates.
/// It is here because `me-id` and `me-testing` do not depend on each other,
/// and their examples use both.
#[cfg(doctest)]
mod readmes {
    #[doc = include_str!("../../me-id/README.md")]
    mod me_id {}
    #[doc = include_str!("../../me-testing/README.md")]
    mod me_testing {}
}
