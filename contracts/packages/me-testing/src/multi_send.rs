//! ME Network's one custom message, `multi_send`, run the way the chain runs it.
//!
//! me-hub decodes a contract's custom message from its JSON
//! (`app/keepers/wasm_me_msg.go`), and knows one:
//!
//! ```json
//! {"multi_send": {"amount": [{"denom": "umec", "amount": "3"}],
//!                 "output": [{"address": "me1...", "amount": [{"denom": "umec", "amount": "3"}]}]}}
//! ```
//!
//! [`MultiSendModule`] also reads the JSON, so a contract keeps its own type for
//! the message: whatever serialises to that shape works here if it works there,
//! and any other custom message fails here as it does there.
//!
//! The chain turns it into one bank `MsgMultiSend` with the contract as its
//! single input. This module applies the same rules before moving funds:
//! an empty output list is a no-op; otherwise every coin list must be
//! non-empty, positive, sorted by denom without duplicates and use valid
//! denoms, every address must be valid, normalised and not a blocked module
//! account, and the input must equal the sum of the outputs. Any failure fails
//! the whole message, and with it the transaction. Funds then move as one bank
//! send per output.

use std::collections::BTreeMap;
use std::marker::PhantomData;

use anyhow::{bail, Context};
use cosmwasm_std::{
    Addr, Api, BankMsg, Binary, BlockInfo, Coin, CustomMsg, CustomQuery, Empty, Querier, Storage,
    Uint128,
};
use cw_multi_test::{AppResponse, CosmosRouter, Module};
use serde::de::DeserializeOwned;
use serde::Deserialize;

use crate::accounts::is_blocked_module_account;
use crate::bank::blocked_error;

/// The module, for contracts whose custom message is `C`: `Empty` for a
/// contract that sends none. Stateless.
pub struct MultiSendModule<C>(PhantomData<C>);

impl<C> MultiSendModule<C> {
    /// The module.
    pub const fn new() -> Self {
        Self(PhantomData)
    }
}

impl<C> Default for MultiSendModule<C> {
    fn default() -> Self {
        Self::new()
    }
}

/// The custom message as the chain reads it: fields it does not know are
/// ignored, and a missing list is an empty one.
#[derive(Deserialize)]
struct MeMsg {
    multi_send: Option<MultiSend>,
}

#[derive(Deserialize)]
struct MultiSend {
    #[serde(default)]
    amount: Vec<Coin>,
    #[serde(default)]
    output: Vec<Output>,
}

#[derive(Deserialize)]
struct Output {
    #[serde(default)]
    address: String,
    #[serde(default)]
    amount: Vec<Coin>,
}

/// Cosmos SDK denom rule: `[a-zA-Z][a-zA-Z0-9/:._-]{2,127}`.
pub fn is_valid_denom(denom: &str) -> bool {
    let bytes = denom.as_bytes();
    (3..=128).contains(&bytes.len())
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b':' | b'.' | b'_' | b'-'))
}

fn check_coins(coins: &[Coin], what: &str) -> anyhow::Result<()> {
    if coins.is_empty() {
        bail!("{what}: no coins");
    }
    for coin in coins {
        if coin.amount.is_zero() {
            bail!("{what}: {}{}: invalid coins", coin.amount, coin.denom);
        }
        if !is_valid_denom(&coin.denom) {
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

impl<C> Module for MultiSendModule<C>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    type ExecT = C;
    type QueryT = Empty;
    type SudoT = Empty;

    fn execute<ExecC, QueryC>(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        block: &BlockInfo,
        sender: Addr,
        msg: C,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        let json = serde_json::to_string(&msg)?;
        let msg: MeMsg = serde_json::from_str(&json)
            .with_context(|| format!("the chain cannot read this custom message: {json}"))?;
        let Some(MultiSend { amount, output }) = msg.multi_send else {
            bail!(
                "unknown variant of MeMsg (ME Network's one custom message is multi_send): {json}"
            );
        };
        if output.is_empty() {
            return Ok(AppResponse::default());
        }
        check_coins(&amount, "input")?;
        let mut outputs_sum = BTreeMap::new();
        for out in &output {
            api.addr_validate(&out.address)
                .with_context(|| format!("invalid output address {}", out.address))?;
            if is_blocked_module_account(api, &out.address) {
                bail!("{}", blocked_error(&out.address));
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

#[cfg(test)]
mod tests {
    use super::is_valid_denom;

    #[test]
    fn denoms_follow_the_sdk_rule() {
        for good in ["umec", "uusdt", "ibc/E811D85E0380", &"u".repeat(128)] {
            assert!(is_valid_denom(good), "{good}");
        }
        for bad in ["", "um", "1mec", "u mec", "umec!", &"u".repeat(129)] {
            assert!(!is_valid_denom(bad), "{bad:?}");
        }
    }
}
