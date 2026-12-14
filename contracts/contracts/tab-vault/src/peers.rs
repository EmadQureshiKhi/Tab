//! What the vault reads from tab-registry, tab-book and tab-bond.
//!
//! Answers are read into local shapes that keep only the fields the vault
//! uses and ignore the rest, so a field added to a sibling contract's answer
//! never stops the vault. None of these reads happens inside a tab-book hook.

use cosmwasm_std::{
    coins, to_json_binary, Addr, CosmosMsg, QuerierWrapper, StdResult, Uint128, WasmMsg,
};
use serde::Deserialize;
use tab_types::{bond, book, registry};

#[derive(Deserialize)]
pub struct RegistryConfig {
    pub curation: Addr,
    pub timelock_secs: u64,
    #[serde(default)]
    pub tab_contracts: Vec<Addr>,
}

pub fn registry_config(querier: &QuerierWrapper, registry: &Addr) -> StdResult<RegistryConfig> {
    querier.query_wasm_smart(registry, &registry::QueryMsg::Config {})
}

#[derive(Deserialize, Clone)]
pub struct Service {
    pub owner: Addr,
    pub operator: Addr,
    /// `permissionless` or `curated`; text, so a new tier never breaks parsing.
    pub tier: String,
}

#[derive(Deserialize)]
pub struct Billing {
    #[serde(deserialize_with = "Option::deserialize")]
    pub service: Option<Service>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub collection: Option<Addr>,
    #[serde(default)]
    pub paused: bool,
}

pub fn billing(
    querier: &QuerierWrapper,
    registry: &Addr,
    service_id: &str,
    denom: &str,
) -> StdResult<Billing> {
    querier.query_wasm_smart(
        registry,
        &registry::QueryMsg::Billing {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            tools: vec![],
        },
    )
}

#[derive(Deserialize)]
pub struct VaultSlot {
    #[serde(deserialize_with = "Option::deserialize")]
    pub vault: Option<Addr>,
}

pub fn book_vault(querier: &QuerierWrapper, book: &Addr) -> StdResult<Option<Addr>> {
    let answer: VaultSlot = querier.query_wasm_smart(book, &book::QueryMsg::Config {})?;
    Ok(answer.vault)
}

pub fn bond_vault(querier: &QuerierWrapper, bond: &Addr) -> StdResult<Option<Addr>> {
    let answer: VaultSlot = querier.query_wasm_smart(bond, &bond::QueryMsg::Config {})?;
    Ok(answer.vault)
}

#[derive(Deserialize)]
struct BondVaults {
    #[serde(deserialize_with = "Option::deserialize")]
    vault: Option<Addr>,
    #[serde(default)]
    retiring: Vec<Addr>,
}

/// Whether tab-bond still lets `vault` take: it is the vault, or a replaced
/// one the bond still holds to its requirement.
pub fn bond_honours(querier: &QuerierWrapper, bond: &Addr, vault: &Addr) -> StdResult<bool> {
    let answer: BondVaults = querier.query_wasm_smart(bond, &bond::QueryMsg::Config {})?;
    Ok(answer.vault.as_ref() == Some(vault) || answer.retiring.contains(vault))
}

#[derive(Deserialize)]
pub struct Owner {
    pub frozen: bool,
    pub delinquent_tabs: u32,
}

#[derive(Deserialize)]
struct OwnerAnswer {
    owner: Owner,
}

pub fn owner(querier: &QuerierWrapper, book: &Addr, did: &str) -> StdResult<Owner> {
    let answer: OwnerAnswer = querier.query_wasm_smart(
        book,
        &book::QueryMsg::Owner {
            did: did.to_string(),
        },
    )?;
    Ok(answer.owner)
}

#[derive(Deserialize)]
pub struct Tab {
    pub last_seq: u64,
    pub settled_seq: u64,
    pub financed_seq: u64,
    /// The vault that financed up to `financed_seq` (tab-book 0.5.0); absent
    /// or `None` for a tab financed before, by the vault in force.
    #[serde(default)]
    pub financed_by: Option<Addr>,
}

#[derive(Deserialize)]
struct TabAnswer {
    tab: Tab,
}

pub fn tab(
    querier: &QuerierWrapper,
    book: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
) -> StdResult<Tab> {
    let answer: TabAnswer = querier.query_wasm_smart(
        book,
        &book::QueryMsg::Tab {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
        },
    )?;
    Ok(answer.tab)
}

#[derive(Deserialize)]
pub struct Due {
    pub due: Uint128,
    pub financed: Uint128,
}

pub fn due(
    querier: &QuerierWrapper,
    book: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    through_seq: u64,
) -> StdResult<Due> {
    querier.query_wasm_smart(
        book,
        &book::QueryMsg::Due {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            through_seq,
        },
    )
}

#[derive(Deserialize)]
pub struct Delivery {
    pub seq: u64,
    pub at: u64,
    pub settle_by: u64,
    #[serde(default)]
    pub amount: Uint128,
    #[serde(default)]
    pub from_prepaid: Uint128,
    /// `open`, `disputed`, ...; text so a new state never breaks parsing.
    #[serde(default)]
    pub state: String,
}

#[derive(Deserialize)]
struct DeliveriesAnswer {
    deliveries: Vec<Delivery>,
}

/// Delivery `seq` of a tab, if it exists: one read, however long the tab.
pub fn delivery(
    querier: &QuerierWrapper,
    book: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    seq: u64,
) -> StdResult<Option<Delivery>> {
    let answer: DeliveriesAnswer = querier.query_wasm_smart(
        book,
        &book::QueryMsg::Deliveries {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            start_after: Some(seq.saturating_sub(1)),
            limit: Some(1),
        },
    )?;
    Ok(answer
        .deliveries
        .into_iter()
        .next()
        .filter(|d| d.seq == seq))
}

#[derive(Deserialize)]
pub struct Dispute {
    pub amount: Uint128,
    /// `open`, `contested`, `escalated`, `refunded` or `upheld`.
    pub status: String,
    pub financed: bool,
    /// The vault that financed it (tab-book 0.5.0); absent before.
    #[serde(default)]
    pub vault: Option<Addr>,
}

#[derive(Deserialize)]
struct DisputeAnswer {
    dispute: Dispute,
}

pub fn dispute(
    querier: &QuerierWrapper,
    book: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    seq: u64,
) -> StdResult<Dispute> {
    let answer: DisputeAnswer = querier.query_wasm_smart(
        book,
        &book::QueryMsg::Dispute {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            seq,
        },
    )?;
    Ok(answer.dispute)
}

#[derive(Deserialize)]
struct FreeAnswer {
    free: Uint128,
}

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
    Ok(answer.free)
}

#[derive(Deserialize)]
struct LedgerPosition {
    denom: String,
    free: Uint128,
    pending: Uint128,
}

#[derive(Deserialize)]
struct LedgerAnswer {
    positions: Vec<LedgerPosition>,
}

/// What tab-bond's `take` can pay for a service in `denom`: its free Bond
/// plus the amount pending withdrawal.
pub fn takeable_bond(
    querier: &QuerierWrapper,
    bond_contract: &Addr,
    service_id: &str,
    denom: &str,
) -> StdResult<Uint128> {
    let answer: LedgerAnswer = querier.query_wasm_smart(
        bond_contract,
        &bond::QueryMsg::Ledger {
            service_id: service_id.to_string(),
        },
    )?;
    Ok(answer
        .positions
        .into_iter()
        .filter(|p| p.denom == denom)
        .map(|p| p.free + p.pending)
        .sum())
}

/// tab-book's `set_financed`, carrying what the vault pays the service:
/// the book pays it on in the same message.
pub fn set_financed(
    book: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    through_seq: u64,
    paid: Uint128,
) -> StdResult<CosmosMsg> {
    Ok(CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: book.to_string(),
        msg: to_json_binary(&book::ExecuteMsg::SetFinanced {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            through_seq,
        })?,
        funds: coins(paid.u128(), denom),
    }))
}

/// tab-bond's `take`, paying the vault.
pub fn take(
    bond_contract: &Addr,
    service_id: &str,
    denom: &str,
    amount: Uint128,
    to: &Addr,
) -> StdResult<CosmosMsg> {
    Ok(CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: bond_contract.to_string(),
        msg: to_json_binary(&bond::ExecuteMsg::Take {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            amount,
            to: to.to_string(),
        })?,
        funds: vec![],
    }))
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::from_json;

    use super::*;

    #[test]
    fn answers_with_extra_fields_still_parse() {
        let tab: TabAnswer = from_json(
            br#"{"tab":{"did":"d","service_id":"s","denom":"umec","last_seq":5,"settled_seq":1,
                "open":"9","prepaid":"0","first_delivery_at":null,"delinquent_seq":null,
                "financed_seq":3,"later":{"x":[1]}}}"#,
        )
        .unwrap();
        assert_eq!(
            (tab.tab.last_seq, tab.tab.settled_seq, tab.tab.financed_seq),
            (5, 1, 3)
        );
        let dispute: DisputeAnswer = from_json(
            br#"{"dispute":{"did":"d","service_id":"s","denom":"umec","seq":2,"amount":"7",
                "opened_at":1,"reason_hash":"00","contest_hash":null,"status":"refunded",
                "deadline":3,"resolved_by":"service","resolved_at":4,"financed":true}}"#,
        )
        .unwrap();
        assert_eq!(dispute.dispute.status, "refunded");
        assert!(dispute.dispute.financed);
        let ledger: LedgerAnswer = from_json(
            br#"{"service_id":"s","positions":[{"denom":"umec","staked":"10","withdrawn":"0",
                "taken":"0","pending":"3","notice_ends":5,"free":"7"}]}"#,
        )
        .unwrap();
        assert_eq!(
            ledger.positions[0].free + ledger.positions[0].pending,
            Uint128::new(10)
        );
        let slot: VaultSlot =
            from_json(br#"{"registry":"r","vault":null,"notice_secs":1}"#).unwrap();
        assert!(slot.vault.is_none());
        assert!(from_json::<VaultSlot>(br#"{"registry":"r"}"#).is_err());
        let billing: Billing = from_json(
            br#"{"service":{"service_id":"s","owner":"me1o","operator":"me1p","tier":"curated",
                "settlement_window_secs":300},"collection":"me1c","prices":[]}"#,
        )
        .unwrap();
        assert!(!billing.paused);
        assert_eq!(billing.service.unwrap().tier, "curated");
    }
}
