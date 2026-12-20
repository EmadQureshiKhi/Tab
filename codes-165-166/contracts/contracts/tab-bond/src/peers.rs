//! The parts of other contracts' answers the bond reads.
//!
//! The interface types in `tab_types` refuse unknown fields, so reading them
//! here would break the bond the day the registry or the vault adds a field to
//! an answer. These local shapes take only what the bond needs and ignore the
//! rest.

use cosmwasm_std::{Addr, Uint128};
use serde::Deserialize;

/// The registry's `config` answer.
#[derive(Deserialize, Debug, PartialEq)]
pub struct RegistryConfig {
    pub curation: Addr,
    pub max_settlement_window_secs: u64,
    /// Least delay of a migration; absent from a registry before 0.2.0.
    #[serde(default)]
    pub migrate_delay_secs: Option<u64>,
}

/// The registry's `billing` answer. Both fields must be present (`null` when
/// empty): `deserialize_with` stops serde reading a missing `Option` as
/// `None`, so a malformed answer fails the call instead of reading as an
/// unknown service.
#[derive(Deserialize, Debug, PartialEq)]
pub struct Billing {
    #[serde(deserialize_with = "Option::deserialize")]
    pub service: Option<BillingService>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub collection: Option<Addr>,
}

/// The service in a `billing` answer.
#[derive(Deserialize, Debug, PartialEq)]
pub struct BillingService {
    pub owner: Addr,
}

/// A vault's `pool` answer, read for `release_vaults`.
#[derive(Deserialize, Debug, PartialEq)]
pub struct VaultPool {
    pub advanced: Uint128,
    #[serde(default)]
    pub clawback: Uint128,
}

/// The vault's `pool` query.
#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultPoolQuery {
    Pool {},
}

/// The vault's `required_bond` answer.
#[derive(Deserialize, Debug, PartialEq)]
pub struct RequiredBond {
    pub required: Uint128,
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::from_json;

    use super::*;

    #[test]
    fn unknown_fields_of_any_shape_are_ignored() {
        let config: RegistryConfig = from_json(
            br#"{"curation":"me1c","timelock_secs":120,"max_settlement_window_secs":300,
                "tab_contracts":["me1b"],"added_later":{"nested":[1,{"x":null}],"n":-3}}"#,
        )
        .unwrap();
        assert_eq!(
            config,
            RegistryConfig {
                curation: Addr::unchecked("me1c"),
                max_settlement_window_secs: 300,
                migrate_delay_secs: None,
            }
        );
        let billing: Billing = from_json(
            br#"{"service":{"service_id":"tab.a","owner":"me1o","tier":"curated","paused":false,
                "collections":[{"denom":"umec","address":"me1x"}],"extra":[]},
                "collection":null,"paused":true,"prices":[]}"#,
        )
        .unwrap();
        assert_eq!(billing.service.unwrap().owner, Addr::unchecked("me1o"));
        assert_eq!(billing.collection, None);
        let unknown: Billing =
            from_json(br#"{"service":null,"collection":null,"prices":[]}"#).unwrap();
        assert!(unknown.service.is_none() && unknown.collection.is_none());
        let required: RequiredBond =
            from_json(br#"{"service_id":"s","denom":"umec","required":"7","since":12}"#).unwrap();
        assert_eq!(required.required, Uint128::new(7));
    }

    #[test]
    fn a_missing_field_is_an_error_not_an_unknown_service() {
        assert!(from_json::<Billing>(br#"{"prices":[]}"#).is_err());
        assert!(from_json::<Billing>(br#"{"collection":null}"#).is_err());
        assert!(from_json::<Billing>(br#"{"service":null}"#).is_err());
        assert!(from_json::<RegistryConfig>(br#"{"curation":"me1c"}"#).is_err());
        assert!(from_json::<RequiredBond>(br#"{}"#).is_err());
    }
}
