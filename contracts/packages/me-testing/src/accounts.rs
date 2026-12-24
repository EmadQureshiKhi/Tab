//! Module accounts ME Network's bank refuses to pay.
//!
//! me-hub v2.0.20 hands every module account in `MaccPerms`
//! (`app/keepers/modules.go`) to the bank keeper as a blocked address, `gov`
//! included. A send to one of them fails, and the transaction with it, so a
//! contract that lets people name the address it will pay should refuse these.

use cosmwasm_std::{Api, CanonicalAddr};
use sha2::{Digest, Sha256};

/// The module accounts of me-hub v2.0.20 (`MaccPerms`), all blocked by the bank.
pub const BLOCKED_MODULE_ACCOUNTS: [&str; 23] = [
    "bonded_stake_tokens_pool",
    "bonded_tokens_pool",
    "bridge_fee_pool",
    "bsc",
    "distribution",
    "evm",
    "evm_vfc_deployer",
    "fee_collector",
    "fixed_deposit_principal_pool",
    "gov",
    "megroup",
    "mint",
    "nft",
    "not_bonded_stake_tokens_pool",
    "not_bonded_tokens_pool",
    "rollapp",
    "sequencer",
    "slashing",
    "stake_tokens_pool",
    "transfer",
    "treasury_pool",
    "tron",
    "wasm",
];

/// The canonical address of a module account: SHA-256 of its name, first 20 bytes.
pub fn module_account_canonical(name: &str) -> CanonicalAddr {
    CanonicalAddr::from(&Sha256::digest(name.as_bytes())[..20])
}

/// Whether `address` is one of the blocked module accounts. An address that
/// does not parse is not blocked here; validate it separately.
pub fn is_blocked_module_account(api: &dyn Api, address: &str) -> bool {
    let Ok(canonical) = api.addr_canonicalize(address) else {
        return false;
    };
    BLOCKED_MODULE_ACCOUNTS
        .iter()
        .any(|name| module_account_canonical(name) == canonical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MeApi;

    /// Three of the addresses `/cosmos/auth/v1beta1/module_accounts` gives.
    #[test]
    fn names_give_the_live_addresses() {
        let api = MeApi::new();
        for (name, address) in [
            ("fee_collector", "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2"),
            ("gov", "me10d07y265gmmuvt4z0w9aw880jnsr700jf37v5y"),
            ("wasm", "me1xds4f0m87ajl3a6az6s2enhxrd0wta48r43r3g"),
        ] {
            assert_eq!(
                api.addr_humanize(&module_account_canonical(name)).unwrap(),
                address
            );
            assert!(is_blocked_module_account(&api, address), "{name}");
        }
    }

    #[test]
    fn people_and_malformed_addresses_are_not_blocked() {
        let api = MeApi::new();
        assert!(!is_blocked_module_account(
            &api,
            api.account("someone").as_str()
        ));
        assert!(!is_blocked_module_account(&api, "me1invalid"));
    }
}
