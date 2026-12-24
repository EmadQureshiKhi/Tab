//! The bank, refusing the recipients ME Network's refuses.
//!
//! A stock cw-multi-test bank credits whatever text it is given. On chain a
//! send to anything that is not a valid `me1` address fails, and so does one to
//! a module account: me-hub v2.0.20 gives the bank keeper every one of them as
//! a blocked address ([`crate::BLOCKED_MODULE_ACCOUNTS`]). Either way the whole
//! transaction fails, and a `multi_send` with such an output does as a whole.

use anyhow::bail;
use cosmwasm_std::{
    Addr, Api, BankMsg, BankQuery, Binary, BlockInfo, Coin, CustomMsg, CustomQuery, Querier,
    Storage,
};
use cw_multi_test::{AppResponse, Bank, BankKeeper, BankSudo, CosmosRouter, Module};
use serde::de::DeserializeOwned;

use crate::accounts::is_blocked_module_account;

/// `BankKeeper` plus ME Network's checks on who can be paid.
#[derive(Default)]
pub struct MeBank(pub BankKeeper);

impl MeBank {
    /// A bank with no balances.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets an initial balance, as `BankKeeper::init_balance` does.
    pub fn init_balance(
        &self,
        storage: &mut dyn Storage,
        account: &Addr,
        amount: Vec<Coin>,
    ) -> anyhow::Result<()> {
        self.0.init_balance(storage, account, amount)
    }
}

/// The chain's refusal text for a blocked recipient.
pub fn blocked_error(address: &str) -> String {
    format!("{address} is not allowed to receive funds: unauthorized")
}

/// Refuses a recipient the chain's bank would refuse. `what` is the chain's
/// word for it: `to` in a send, `output` in a `multi_send`.
///
/// An address in capitals is refused as well, though the chain would pay it: a
/// contract that passes one on has skipped `addr_validate`.
pub(crate) fn check_recipient(api: &dyn Api, what: &str, address: &str) -> anyhow::Result<()> {
    if address.trim().is_empty() {
        bail!("invalid {what} address: empty address string is not allowed: invalid address");
    }
    if let Err(error) = api.addr_validate(address) {
        bail!(
            "invalid {what} address: decoding bech32 failed: {error}: {address}: invalid address"
        );
    }
    if is_blocked_module_account(api, address) {
        bail!("{}", blocked_error(address));
    }
    Ok(())
}

impl Module for MeBank {
    type ExecT = BankMsg;
    type QueryT = BankQuery;
    type SudoT = BankSudo;

    fn execute<ExecC, QueryC>(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        block: &BlockInfo,
        sender: Addr,
        msg: BankMsg,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        if let BankMsg::Send { to_address, .. } = &msg {
            check_recipient(api, "to", to_address)?;
        }
        self.0.execute(api, storage, router, block, sender, msg)
    }

    fn query(
        &self,
        api: &dyn Api,
        storage: &dyn Storage,
        querier: &dyn Querier,
        block: &BlockInfo,
        request: BankQuery,
    ) -> anyhow::Result<Binary> {
        self.0.query(api, storage, querier, block, request)
    }

    fn sudo<ExecC, QueryC>(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        block: &BlockInfo,
        msg: BankSudo,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        self.0.sudo(api, storage, router, block, msg)
    }
}

impl Bank for MeBank {}
