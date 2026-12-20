//! Reads from tab-registry and tab-bond, and the vault hook message.
//!
//! The book sends only queries declared in `tab-types`: the registry's
//! `billing` (which never fails for an unknown service) and `config`, and the
//! bond's `free_sum` and `free`. Of a Bond the book reads what counts toward
//! credit: the bond's `credit` (the free Bond, plus a requested withdrawal
//! during the bond's credit grace), or `free` from a bond before 0.4.0,
//! which has no `credit`. It reads the answers into the local types
//! below rather than the `tab-types` responses: those deny unknown fields, and
//! a field added to a sibling contract's answer must never stop metering or
//! settlement. Each local type keeps only the fields the book uses, and a
//! field that may be missing (`paused`) defaults to false.

use std::collections::BTreeMap;

use cosmwasm_std::{
    to_json_binary, Addr, Coin, CosmosMsg, QuerierWrapper, StdResult, Uint128, WasmMsg,
};
use serde::Deserialize;
use tab_types::bond::{self, MAX_FREE_SUM_SERVICES};
use tab_types::registry::{self, MAX_BILLING_TOOLS};
use tab_types::vault::VaultExecuteMsg;
use tab_types::MeMsg;

/// The parts of a registry service the book uses.
#[derive(Clone, Debug, Deserialize)]
pub struct Service {
    pub owner: Addr,
    /// The owner's ME ID; absent or empty reads as unknown.
    #[serde(default)]
    pub owner_did: String,
    pub operator: Addr,
    pub settlement_window_secs: u64,
    pub dispute_window_secs: u64,
    /// `permissionless` or `curated`; read as text so a new tier never breaks parsing.
    pub tier: String,
}

impl Service {
    pub fn curated(&self) -> bool {
        self.tier == "curated"
    }

    /// The owner's ME ID, `None` when the registry gives none.
    pub fn owner(&self) -> Option<String> {
        Some(self.owner_did.clone()).filter(|d| !d.is_empty())
    }
}

#[derive(Deserialize)]
struct ToolPriceAnswer {
    unit_price: Option<Uint128>,
}

#[derive(Deserialize)]
struct BillingAnswer {
    service: Option<Service>,
    collection: Option<Addr>,
    prices: Vec<ToolPriceAnswer>,
    /// Set by curation in the registry; absent means not paused.
    #[serde(default)]
    paused: bool,
}

#[derive(Deserialize)]
struct RegistryConfigAnswer {
    curation: Addr,
    timelock_secs: u64,
    /// Every Tab contract the registry knows; absent means none listed.
    #[serde(default)]
    tab_contracts: Vec<Addr>,
    /// Least delay of a migration; absent from a registry before 0.2.0.
    #[serde(default)]
    migrate_delay_secs: Option<u64>,
}

#[derive(Deserialize)]
struct FreeEntryAnswer {
    service_id: String,
    free: Uint128,
    #[serde(default)]
    credit: Option<Uint128>,
}

#[derive(Deserialize)]
struct FreeSumAnswer {
    entries: Vec<FreeEntryAnswer>,
}

#[derive(Deserialize)]
struct FreeAnswer {
    free: Uint128,
    #[serde(default)]
    credit: Option<Uint128>,
}

/// One service and denom as the registry answers it, prices by tool.
#[derive(Clone, Debug)]
pub struct Billing {
    pub service: Option<Service>,
    pub collection: Option<Addr>,
    pub prices: BTreeMap<String, Option<Uint128>>,
    pub paused: bool,
}

/// The registry's billing answer for `service_id` in `denom` with `tools`,
/// asked in pages of at most 20 tools. Call it only with a valid service id,
/// denom and tools.
pub fn billing(
    querier: &QuerierWrapper,
    registry: &Addr,
    service_id: &str,
    denom: &str,
    tools: &[String],
) -> StdResult<Billing> {
    let mut out = Billing {
        service: None,
        collection: None,
        prices: BTreeMap::new(),
        paused: false,
    };
    let empty: [String; 0] = [];
    let mut pages: Vec<&[String]> = tools.chunks(MAX_BILLING_TOOLS).collect();
    if pages.is_empty() {
        pages.push(&empty);
    }
    for page in pages {
        let answer: BillingAnswer = querier.query_wasm_smart(
            registry,
            &registry::QueryMsg::Billing {
                service_id: service_id.to_string(),
                denom: denom.to_string(),
                tools: page.to_vec(),
            },
        )?;
        out.service = answer.service;
        out.collection = answer.collection;
        out.paused = answer.paused;
        for (tool, price) in page.iter().zip(answer.prices) {
            out.prices.insert(tool.clone(), price.unit_price);
        }
    }
    Ok(out)
}

/// The registry's curation, timelock and list of Tab contracts, read live.
pub struct RegistryConfig {
    pub curation: Addr,
    pub timelock_secs: u64,
    pub tab_contracts: Vec<Addr>,
    pub migrate_delay_secs: Option<u64>,
}

pub fn registry_config(querier: &QuerierWrapper, registry: &Addr) -> StdResult<RegistryConfig> {
    let answer: RegistryConfigAnswer =
        querier.query_wasm_smart(registry, &registry::QueryMsg::Config {})?;
    Ok(RegistryConfig {
        curation: answer.curation,
        timelock_secs: answer.timelock_secs,
        tab_contracts: answer.tab_contracts,
        migrate_delay_secs: answer.migrate_delay_secs,
    })
}

/// The Bond of each service in `denom` that counts toward credit (absent
/// services are zero).
pub fn free_bonds(
    querier: &QuerierWrapper,
    bond_contract: &Addr,
    service_ids: &[String],
    denom: &str,
) -> StdResult<BTreeMap<String, Uint128>> {
    let mut out = BTreeMap::new();
    for page in service_ids.chunks(MAX_FREE_SUM_SERVICES) {
        let answer: FreeSumAnswer = querier.query_wasm_smart(
            bond_contract,
            &bond::QueryMsg::FreeSum {
                service_ids: page.to_vec(),
                denom: denom.to_string(),
            },
        )?;
        for entry in answer.entries {
            out.insert(entry.service_id, entry.credit.unwrap_or(entry.free));
        }
    }
    Ok(out)
}

/// The Bond of one service in `denom` that counts toward credit.
pub fn free_bond(
    querier: &QuerierWrapper,
    bond_contract: &Addr,
    service_id: &str,
    denom: &str,
) -> StdResult<Uint128> {
    let answer: FreeAnswer = querier.query_wasm_smart(
        bond_contract,
        &bond::QueryMsg::Free {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
        },
    )?;
    Ok(answer.credit.unwrap_or(answer.free))
}

#[derive(Deserialize)]
struct BondConfigAnswer {
    notice_secs: u64,
}

/// The bond's withdrawal notice: the book's vault waits as long as the bond's.
pub fn bond_notice(querier: &QuerierWrapper, bond_contract: &Addr) -> StdResult<u64> {
    let answer: BondConfigAnswer =
        querier.query_wasm_smart(bond_contract, &bond::QueryMsg::Config {})?;
    Ok(answer.notice_secs)
}

/// The vault's `on_dispute_release` hook carrying the escrow of financed delivery `seq`.
pub fn on_dispute_release(
    vault: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    seq: u64,
    amount: Uint128,
) -> StdResult<CosmosMsg<MeMsg>> {
    Ok(CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: vault.to_string(),
        msg: to_json_binary(&VaultExecuteMsg::OnDisputeRelease {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            seq,
        })?,
        funds: vec![Coin {
            denom: denom.to_string(),
            amount,
        }],
    }))
}

/// The vault's `on_settlement` hook carrying `amount` of `denom`.
pub fn on_settlement(
    vault: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    through_seq: u64,
    amount: Uint128,
) -> StdResult<CosmosMsg<MeMsg>> {
    Ok(CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: vault.to_string(),
        msg: to_json_binary(&VaultExecuteMsg::OnSettlement {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            through_seq,
        })?,
        funds: vec![Coin {
            denom: denom.to_string(),
            amount,
        }],
    }))
}
