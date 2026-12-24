//! A wasm module that fails a contract call the way wasmd 0.43 does.
//!
//! cw-multi-test 1.2.0 checks attribute keys but allows empty attribute values
//! and two-character custom event types. wasmd 0.43 (`x/wasm/keeper/events.go`)
//! fails the whole transaction for either:
//! - an attribute value, in the `wasm` event or any custom event, that is
//!   empty after trimming ("Empty attribute value");
//! - a custom event type of two bytes or fewer after trimming ("Event type too short");
//! - an attribute key that is empty after trimming or starts with `_`
//!   (cw-multi-test checks these too).
//!
//! [`CheckedWasm`] wraps the stock `WasmKeeper` and applies these rules to every
//! execute and sudo, sub-messages included, so a contract that would revert on
//! chain fails its tests too. [`crate::me_app`] always uses it.

use anyhow::bail;
use cosmwasm_std::{
    Addr, Api, Binary, BlockInfo, CustomMsg, Empty, Event, Querier, Record, Storage, WasmMsg,
    WasmQuery,
};
use cw_multi_test::{
    AppResponse, Contract, ContractData, CosmosRouter, Wasm, WasmKeeper, WasmSudo,
};
use serde::de::DeserializeOwned;

/// `WasmKeeper` plus wasmd 0.43's event rules, for contracts whose custom
/// message is `C`.
pub struct CheckedWasm<C>(pub WasmKeeper<C, Empty>);

/// Applies wasmd 0.43's event rules to the contract-made events of a response.
pub fn check_wasmd_events(events: &[Event]) -> anyhow::Result<()> {
    for event in events {
        let custom = match event.ty.as_str() {
            "wasm" => None,
            ty => match ty.strip_prefix("wasm-") {
                Some(custom) => Some(custom),
                // Events made by the chain itself (execute, instantiate, transfer...).
                None => continue,
            },
        };
        if let Some(ty) = custom {
            if ty.trim().len() <= 2 {
                bail!(
                    "wasmd 0.43 refuses the event: Event type too short: '{}'",
                    ty.trim()
                );
            }
        }
        for attr in &event.attributes {
            let key = attr.key.trim();
            if key == "_contract_address" {
                continue;
            }
            if key.is_empty() {
                bail!(
                    "wasmd 0.43 refuses the event {}: Empty attribute key. Value: {}",
                    event.ty,
                    attr.value
                );
            }
            if key.starts_with('_') {
                bail!("wasmd 0.43 refuses the event {}: Attribute key starts with reserved prefix _: '{key}'", event.ty);
            }
            if attr.value.trim().is_empty() {
                bail!(
                    "wasmd 0.43 refuses the event {}: Empty attribute value. Key: {key}",
                    event.ty
                );
            }
        }
    }
    Ok(())
}

impl<C> Wasm<C, Empty> for CheckedWasm<C>
where
    C: CustomMsg + DeserializeOwned + 'static,
{
    fn execute(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = C, QueryC = Empty>,
        block: &BlockInfo,
        sender: Addr,
        msg: WasmMsg,
    ) -> anyhow::Result<AppResponse> {
        let response = self.0.execute(api, storage, router, block, sender, msg)?;
        check_wasmd_events(&response.events)?;
        Ok(response)
    }

    fn query(
        &self,
        api: &dyn Api,
        storage: &dyn Storage,
        querier: &dyn Querier,
        block: &BlockInfo,
        request: WasmQuery,
    ) -> anyhow::Result<Binary> {
        self.0.query(api, storage, querier, block, request)
    }

    fn sudo(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        router: &dyn CosmosRouter<ExecC = C, QueryC = Empty>,
        block: &BlockInfo,
        msg: WasmSudo,
    ) -> anyhow::Result<AppResponse> {
        let response = self.0.sudo(api, storage, router, block, msg)?;
        check_wasmd_events(&response.events)?;
        Ok(response)
    }

    fn store_code(&mut self, creator: Addr, code: Box<dyn Contract<C, Empty>>) -> u64 {
        self.0.store_code(creator, code)
    }

    fn store_code_with_id(
        &mut self,
        creator: Addr,
        code_id: u64,
        code: Box<dyn Contract<C, Empty>>,
    ) -> anyhow::Result<u64> {
        self.0.store_code_with_id(creator, code_id, code)
    }

    fn duplicate_code(&mut self, code_id: u64) -> anyhow::Result<u64> {
        self.0.duplicate_code(code_id)
    }

    fn contract_data(&self, storage: &dyn Storage, address: &Addr) -> anyhow::Result<ContractData> {
        self.0.contract_data(storage, address)
    }

    fn dump_wasm_raw(&self, storage: &dyn Storage, address: &Addr) -> Vec<Record> {
        self.0.dump_wasm_raw(storage, address)
    }

    fn contract_namespace(&self, contract: &Addr) -> Vec<u8> {
        self.0.contract_namespace(contract)
    }

    fn contract_storage<'a>(
        &self,
        storage: &'a dyn Storage,
        address: &Addr,
    ) -> Box<dyn Storage + 'a> {
        self.0.contract_storage(storage, address)
    }

    fn contract_storage_mut<'a>(
        &self,
        storage: &'a mut dyn Storage,
        address: &Addr,
    ) -> Box<dyn Storage + 'a> {
        self.0.contract_storage_mut(storage, address)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wasm_event(key: &str, value: &str) -> Event {
        Event::new("wasm")
            .add_attribute("_contract_address", "me1c")
            .add_attribute(key, value)
    }

    #[test]
    fn rules() {
        assert!(check_wasmd_events(&[wasm_event("k", "v")]).is_ok());
        assert!(check_wasmd_events(&[wasm_event("k", "")]).is_err());
        assert!(check_wasmd_events(&[wasm_event("k", " \t")]).is_err());
        assert!(check_wasmd_events(&[wasm_event(" ", "v")]).is_err());
        assert!(check_wasmd_events(&[wasm_event("_x", "v")]).is_err());
        assert!(check_wasmd_events(&[Event::new("wasm-abc").add_attribute("k", "v")]).is_ok());
        assert!(check_wasmd_events(&[Event::new("wasm-ab").add_attribute("k", "v")]).is_err());
        // Chain-made events are not the contract's to get right.
        assert!(check_wasmd_events(&[Event::new("transfer").add_attribute("memo", "")]).is_ok());
    }
}
