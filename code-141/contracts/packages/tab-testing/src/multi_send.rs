//! A custom-message module that executes [`MeMsg::MultiSend`] the way ME Network does.
//!
//! On chain the message becomes one bank `MsgMultiSend` with the contract as
//! its single input. This module applies the same rules before moving funds:
//! an empty output list is a no-op; otherwise every coin list must be
//! non-empty, positive, sorted by denom without duplicates and use valid
//! denoms, every address must be valid, normalised and not a blocked module
//! account, and the input must equal
//! the sum of the outputs. Any failure fails the whole message, and with it the
//! transaction. Funds then move as one bank send per output.

use std::collections::BTreeMap;

use anyhow::{bail, Context};
use cosmwasm_std::{
    Addr, Api, BankMsg, Binary, BlockInfo, Coin, CustomMsg, CustomQuery, Empty, Querier, Storage,
    Uint128,
};
use cw_multi_test::{AppResponse, CosmosRouter, Module};
use serde::de::DeserializeOwned;
use tab_types::MeMsg;

/// The module. Stateless.
#[derive(Default)]
pub struct MeMsgModule;

fn check_coins(coins: &[Coin], what: &str) -> anyhow::Result<()> {
    if coins.is_empty() {
        bail!("{what}: no coins");
    }
    for coin in coins {
        if coin.amount.is_zero() {
            bail!("{what}: {}{}: invalid coins", coin.amount, coin.denom);
        }
        if !tab_types::multi_send::is_valid_denom(&coin.denom) {
            bail!("{what}: invalid denom: {}", coin.denom);
        }
    }
    if coins.windows(2).any(|pair| pair[0].denom >= pair[1].denom) {
        bail!("{what}: coins are not sorted by denom or repeat a denom");
    }
    Ok(())
}

fn add_all(sum: &mut BTreeMap<String, Uint128>, coins: &[Coin]) -> anyhow::Result<()> {
    for coin in coins {
        let slot = sum.entry(coin.denom.clone()).or_default();
        *slot = slot
            .checked_add(coin.amount)
            .context("output sum overflows")?;
    }
    Ok(())
}

impl Module for MeMsgModule {
    type ExecT = MeMsg;
    type QueryT = Empty;
    type SudoT = Empty;

    fn execute<ExecC, QueryC>(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        block: &BlockInfo,
        sender: Addr,
        msg: MeMsg,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        let MeMsg::MultiSend { amount, output } = msg;
        if output.is_empty() {
            return Ok(AppResponse::default());
        }
        check_coins(&amount, "input")?;
        let mut outputs_sum = BTreeMap::new();
        for out in &output {
            api.addr_validate(&out.address)
                .with_context(|| format!("invalid output address {}", out.address))?;
            if tab_types::accounts::is_blocked_module_account(api, &out.address) {
                bail!("{}", crate::bank::blocked_error(&out.address));
            }
            check_coins(&out.amount, &format!("output {}", out.address))?;
            add_all(&mut outputs_sum, &out.amount)?;
        }
        let mut input_sum = BTreeMap::new();
        add_all(&mut input_sum, &amount)?;
        if input_sum != outputs_sum {
            bail!("sum inputs != sum outputs");
        }

        let mut response = AppResponse::default();
        for out in output {
            let sent = router.execute(
                api,
                storage,
                block,
                sender.clone(),
                BankMsg::Send {
                    to_address: out.address,
                    amount: out.amount,
                }
                .into(),
            )?;
            response.events.extend(sent.events);
        }
        Ok(response)
    }

    fn query(
        &self,
        _api: &dyn Api,
        _storage: &dyn Storage,
        _querier: &dyn Querier,
        _block: &BlockInfo,
        _request: Empty,
    ) -> anyhow::Result<Binary> {
        bail!("ME Network has no custom queries")
    }

    fn sudo<ExecC, QueryC>(
        &self,
        _api: &dyn Api,
        _storage: &mut dyn Storage,
        _router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        _block: &BlockInfo,
        _msg: Empty,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        bail!("no sudo on the custom module")
    }
}
