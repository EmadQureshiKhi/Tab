//! The bank, refusing to pay module accounts as ME Network's does.
//!
//! me-hub v2.0.20 gives the bank keeper every module account as a blocked
//! address ([`crate::BLOCKED_MODULE_ACCOUNTS`]), so a send to one fails, and a
//! `multi_send` with such an output fails as a whole.

use anyhow::bail;
use cosmwasm_std::{
    Addr, Api, BankMsg, BankQuery, Binary, BlockInfo, Coin, CustomMsg, CustomQuery, Querier,
    Storage,
};
use cw_multi_test::{AppResponse, Bank, BankKeeper, BankSudo, CosmosRouter, Module};
use serde::de::DeserializeOwned;

use crate::accounts::is_blocked_module_account;

/// `BankKeeper` plus ME Network's blocked module accounts.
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
            if is_blocked_module_account(api, to_address) {
                bail!("{}", blocked_error(to_address));
            }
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
