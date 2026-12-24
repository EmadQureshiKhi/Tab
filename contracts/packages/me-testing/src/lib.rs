//! A test chain for contracts on ME Network: a cw-multi-test 1.2 `App` that
//! behaves like ME Hub where a stock one does not.
//!
//! - [`DidStargate`] answers the ME ID query, `/metaearth.did.Query/Did`, from a
//!   [`DidTable`], with the proto-JSON a contract sees on chain and the chain's
//!   exact error texts for "no ME ID" (code 111) and for invalid input.
//! - [`MeApi`] gives bech32 `me1...` addresses and refuses non-normalised ones.
//! - [`MeBank`] refuses to pay an address that is not valid and ME's blocked
//!   module accounts.
//! - [`CheckedWasm`] fails a contract call whose events wasmd 0.43 would refuse
//!   (an empty attribute value, a custom event type of two characters or
//!   fewer), so every contract test runs with the chain's event rules.
//! - [`MultiSendModule`] runs ME Network's one custom message, a bank
//!   `multi_send`, whatever type your contract spells it with.
//! - [`MeChain`] wires them together with a set of people covering every
//!   identity case, each funded with MEC.
//!
//! ```
//! use me_testing::{MeChain, MEC, UMEC};
//!
//! let mut chain: MeChain = MeChain::new();
//! let alice = chain.people.level_two.clone();
//! assert_eq!(chain.balance(&alice, UMEC), 1_000 * MEC);
//!
//! chain.dids.deactivate(&alice); // her ME ID is suspended
//! chain.advance(3_600); // an hour passes
//! ```
//!
//! `MeChain` alone is a chain for contracts that send no custom message (they
//! return a plain `Response`). For one that does, name its message type:
//! `MeChain<YourMsg>`.
//!
//! Depend on this crate under `[dev-dependencies]` only: it is for tests and
//! must never be compiled into a contract.
#![forbid(unsafe_code)]
mod accounts;
mod api;
mod bank;
mod checked;
mod did;
mod multi_send;

pub use accounts::{is_blocked_module_account, module_account_canonical, BLOCKED_MODULE_ACCOUNTS};
pub use api::{MeApi, ME_PREFIX};
pub use bank::{blocked_error, MeBank};
pub use checked::{check_wasmd_events, CheckedWasm};
/// The cw-multi-test this chain is built on, so a test uses the same version:
/// `use me_testing::cw_multi_test::{ContractWrapper, Executor};`.
pub use cw_multi_test;
pub use did::{
    kyc_level_name, DidFixture, DidRecord, DidStargate, DidTable, DID_NOT_FOUND_ERROR,
    DID_QUERY_PATH, INVALID_ADDRESS_ERROR,
};
pub use multi_send::{is_valid_denom, MultiSendModule};

use cosmwasm_std::testing::MockStorage;
use cosmwasm_std::{coins, Addr, BlockInfo, Coin, CustomMsg, Empty, Timestamp};
use cw_multi_test::{
    App, AppBuilder, BankSudo, DistributionKeeper, GovFailingModule, IbcFailingModule,
    MockAddressGenerator, StakeKeeper, WasmKeeper,
};
use serde::de::DeserializeOwned;

/// MEC base denom.
pub const UMEC: &str = "umec";
/// One MEC in umec (8 decimals).
pub const MEC: u128 = 100_000_000;
/// Testnet chain id.
pub const CHAIN_ID: &str = "mechain_400-1";
/// Region of the people's home community.
pub const HOME_REGION: &str = "ken";
/// A region other than [`HOME_REGION`].
pub const OTHER_REGION: &str = "nga";
/// Seconds per block on ME Network, rounded.
pub const BLOCK_SECS: u64 = 5;
/// MEC each person starts with.
pub const STARTING_MEC: u128 = 1_000;

/// The application type. `C` is the custom message your contracts send,
/// `Empty` for none.
pub type MeApp<C = Empty> = App<
    MeBank,
    MeApi,
    MockStorage,
    MultiSendModule<C>,
    CheckedWasm<C>,
    StakeKeeper,
    DistributionKeeper,
    IbcFailingModule,
    GovFailingModule,
    DidStargate,
>;

/// The people: one address per identity case.
#[derive(Clone, Debug)]
pub struct People {
    /// Active, KYC level 2, home region. Has a bound sub-account.
    pub level_two: Addr,
    /// The EVM-form sub-account of `level_two`: the chain does not resolve it (code 111).
    pub sub_account: Addr,
    /// A second active level-2 person in the home region.
    pub level_two_b: Addr,
    /// Active, KYC level 1, home region.
    pub level_one: Addr,
    /// Inactive (suspended), KYC level 2.
    pub inactive: Addr,
    /// Active, KYC level 2, but in [`OTHER_REGION`].
    pub wrong_region: Addr,
    /// No ME ID at all: code 111.
    pub no_id: Addr,
    /// Reading this address fails with an error that is not code 111, as an
    /// outage would: a contract must stop, not take it for "no ME ID".
    pub query_error: Addr,
}

impl People {
    /// Everyone, for funding.
    pub fn all(&self) -> Vec<&Addr> {
        vec![
            &self.level_two,
            &self.sub_account,
            &self.level_two_b,
            &self.level_one,
            &self.inactive,
            &self.wrong_region,
            &self.no_id,
            &self.query_error,
        ]
    }
}

/// The fixed first block of every test chain.
pub fn genesis_block() -> BlockInfo {
    BlockInfo {
        height: 5_800_000,
        time: Timestamp::from_seconds(1_797_120_000),
        chain_id: CHAIN_ID.to_string(),
    }
}

/// Builds an [`MeApp`] answering ME ID reads from `dids`, with `funded` balances.
pub fn me_app<C>(dids: &DidTable, funded: &[(Addr, Vec<Coin>)]) -> MeApp<C>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    AppBuilder::new_custom()
        .with_bank(MeBank::new())
        .with_api(MeApi::new())
        .with_custom(MultiSendModule::new())
        // Contract addresses are bech32 `me1...`, 32 bytes, as on chain.
        .with_wasm(CheckedWasm(
            WasmKeeper::<C, Empty>::new().with_address_generator(MockAddressGenerator),
        ))
        .with_stargate(DidStargate::new(dids.clone()))
        .with_block(genesis_block())
        .build(|router, _api, storage| {
            for (addr, amount) in funded {
                router
                    .bank
                    .init_balance(storage, addr, amount.clone())
                    .expect("initial balance");
            }
        })
}

/// An [`MeApp`] with the people registered in the ME ID table and funded.
///
/// `C` is the custom message your contracts send, `Empty` for none.
pub struct MeChain<C = Empty>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    /// The application.
    pub app: MeApp<C>,
    /// The ME ID table the chain answers from; change it at any time.
    pub dids: DidTable,
    /// The people.
    pub people: People,
}

impl<C> Default for MeChain<C>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    fn default() -> Self {
        Self::new()
    }
}

impl<C> MeChain<C>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    /// A chain with the people, each person holding [`STARTING_MEC`] MEC.
    pub fn new() -> Self {
        let api = MeApi::new();
        let people = People {
            level_two: api.account("level-two"),
            sub_account: api.account("level-two-evm"),
            level_two_b: api.account("level-two-b"),
            level_one: api.account("level-one"),
            inactive: api.account("inactive"),
            wrong_region: api.account("wrong-region"),
            no_id: api.account("no-id"),
            query_error: api.account("query-error"),
        };
        let dids = DidTable::new();
        dids.found(
            &people.level_two,
            DidRecord::active("2612120000001", 2, HOME_REGION)
                .with_sub_account(&people.sub_account),
        );
        dids.found(
            &people.level_two_b,
            DidRecord::active("2612120000002", 2, HOME_REGION),
        );
        dids.found(
            &people.level_one,
            DidRecord::active("2612120000003", 1, HOME_REGION),
        );
        dids.found(
            &people.inactive,
            DidRecord::active("2612120000004", 2, HOME_REGION).inactive(),
        );
        dids.found(
            &people.wrong_region,
            DidRecord::active("2612120000005", 2, OTHER_REGION),
        );
        dids.not_found(&people.no_id);
        dids.not_found(&people.sub_account);
        dids.fail(&people.query_error, INVALID_ADDRESS_ERROR);

        let funded: Vec<(Addr, Vec<Coin>)> = people
            .all()
            .into_iter()
            .map(|a| (a.clone(), coins(STARTING_MEC * MEC, UMEC)))
            .collect();
        let app = me_app(&dids, &funded);
        Self { app, dids, people }
    }

    /// A fresh 20-byte account address for `name`, with no ME ID unless one is set.
    pub fn account(&self, name: &str) -> Addr {
        self.app.api().account(name)
    }

    /// Mints `amount` of `denom` to `to`.
    pub fn fund(&mut self, to: &Addr, amount: u128, denom: &str) {
        self.app
            .sudo(
                BankSudo::Mint {
                    to_address: to.to_string(),
                    amount: coins(amount, denom),
                }
                .into(),
            )
            .expect("mint");
    }

    /// Balance of `who` in `denom`.
    pub fn balance(&self, who: &Addr, denom: &str) -> u128 {
        self.app
            .wrap()
            .query_balance(who, denom)
            .expect("balance query")
            .amount
            .u128()
    }

    /// Moves time forward by `secs`, and height by one block per [`BLOCK_SECS`].
    pub fn advance(&mut self, secs: u64) {
        self.app.update_block(|block| {
            block.time = block.time.plus_seconds(secs);
            block.height += (secs / BLOCK_SECS).max(1);
        });
    }
}
