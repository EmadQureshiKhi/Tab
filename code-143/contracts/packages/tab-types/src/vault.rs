//! The parts of `tab-vault` (phase two) that other contracts call. The vault's
//! own instantiate, deposit, redeem and advance messages come with the vault;
//! its full `ExecuteMsg` and `QueryMsg` must contain these variants with these
//! exact shapes.
//!
//! - tab-book calls `on_settlement` with the financed part of a settlement as
//!   funds, in the same message as the settlement, and `on_dispute_release`
//!   with the escrow of a financed delivery a dispute released to the service.
//! - tab-bond queries `required_bond` before any withdrawal.
//! - In the other direction the vault calls tab-book's `set_financed` and
//!   tab-bond's `take`, which accept only the vault's address.

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::Uint128;

#[cw_serde]
pub enum VaultExecuteMsg {
    /// A person settled deliveries the vault financed, up to `through_seq`
    /// (never beyond the tab's `financed_seq`). Sent by tab-book only, with the
    /// financed amount attached in `denom`.
    OnSettlement {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    /// A dispute on financed delivery `seq` ended for the service; its escrow,
    /// the full delivery amount, is attached in `denom`. Sent by tab-book only.
    OnDisputeRelease {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum VaultQueryMsg {
    /// The Bond a service must keep free in `denom` while the vault has
    /// exposure to it; zero when none.
    #[returns(RequiredBondResponse)]
    RequiredBond { service_id: String, denom: String },
}

#[cw_serde]
pub struct RequiredBondResponse {
    pub service_id: String,
    pub denom: String,
    pub required: Uint128,
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::to_json_string;

    use super::*;

    #[test]
    fn hook_json_shapes() {
        let msg = VaultExecuteMsg::OnSettlement {
            did: "2612120000001".into(),
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
            through_seq: 9,
        };
        assert_eq!(
            to_json_string(&msg).unwrap(),
            r#"{"on_settlement":{"did":"2612120000001","service_id":"tab.demo.a","denom":"umec","through_seq":9}}"#
        );
        let release = VaultExecuteMsg::OnDisputeRelease {
            did: "2612120000001".into(),
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
            seq: 4,
        };
        assert_eq!(
            to_json_string(&release).unwrap(),
            r#"{"on_dispute_release":{"did":"2612120000001","service_id":"tab.demo.a","denom":"umec","seq":4}}"#
        );
        let query = VaultQueryMsg::RequiredBond {
            service_id: "tab.demo.a".into(),
            denom: "umec".into(),
        };
        assert_eq!(
            to_json_string(&query).unwrap(),
            r#"{"required_bond":{"service_id":"tab.demo.a","denom":"umec"}}"#
        );
    }
}
