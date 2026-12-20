//! Module accounts ME Network's bank refuses to pay.
//!
//! me-hub v2.0.20 hands every module account in `MaccPerms`
//! (`app/keepers/modules.go`) to the bank keeper as a blocked address, `gov`
//! included. A bank send or `multi_send` output to one of them fails the whole
//! message, and with it the transaction. A module account's address is the
//! first 20 bytes of SHA-256 of its name.
//!
//! Use [`is_blocked_module_account`] wherever an address will later receive
//! funds: tab-registry refuses such a collection address, tab-rounds such a
//! payee, and [`crate::multi_send`] refuses such an output.

use cosmwasm_std::{Api, CanonicalAddr};
use sha2::{Digest, Sha256};

/// The module accounts of me-hub v2.0.20 (`MaccPerms`), all blocked by the bank.
/// The 23 names match the module accounts listed live on testnet on 2026-12-13.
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
    use cw_multi_test::MockApiBech32;

    use super::*;

    /// Addresses read from `/cosmos/auth/v1beta1/module_accounts` on testnet.
    const LIVE: [(&str, &str); 23] = [
        (
            "bonded_stake_tokens_pool",
            "me1g920yuxdmqtfxg4w8a0j9sgaazfryr2c4uqhkr",
        ),
        (
            "bonded_tokens_pool",
            "me1fl48vsnmsdzcv85q5d2q4z5ajdha8yu3xgyxmq",
        ),
        (
            "bridge_fee_pool",
            "me1s3wh7s48j64xzgsfrdf23sqha6cqm50hm6qtmp",
        ),
        ("bsc", "me1ta6s2l5camafmfnmrfva85vy7hqrzk5s077rps"),
        ("distribution", "me1jv65s3grqf6v6jl3dp4t6c9t9rk99cd85vf4tg"),
        ("evm", "me1vqu8rska6swzdmnhf90zuv0xmelej4lq7pgakl"),
        (
            "evm_vfc_deployer",
            "me1hmmq6k63kpuy07pzws750gyq8kkrd893a9ft75",
        ),
        ("fee_collector", "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2"),
        (
            "fixed_deposit_principal_pool",
            "me1vjzw3u4zj2jnhwe7j972370w39xye3e3euvx6a",
        ),
        ("gov", "me10d07y265gmmuvt4z0w9aw880jnsr700jf37v5y"),
        ("megroup", "me1d2yxartr6y3jddwcp3358y64kqlqwp9g50mu7f"),
        ("mint", "me1m3h30wlvsf8llruxtpukdvsy0km2kum8mz239h"),
        ("nft", "me1hr93qzcjspaa32px0qqywlh9hf9a8plguttl9s"),
        (
            "not_bonded_stake_tokens_pool",
            "me14gcccn42ucahkf32nkug0t284y78hrmxfm0rly",
        ),
        (
            "not_bonded_tokens_pool",
            "me1tygms3xhhs3yv487phx3dw4a95jn7t7ljgchd5",
        ),
        ("rollapp", "me1mk7pw34ypusacm29m92zshgxee3yreum3furm6"),
        ("sequencer", "me13khtvp20yphkmc2uc43tmsngswh88al7fa69yd"),
        ("slashing", "me1xxh3p9vvg3xpnd4uw8yzkp7rpnfyvc0hfpp94d"),
        (
            "stake_tokens_pool",
            "me1gmpxkchcdgfq995zye5efwzfw86zfa4vcxms9l",
        ),
        ("transfer", "me1yl6hdjhmkf37639730gffanpzndzdpmhavmq45"),
        ("treasury_pool", "me1quarn305vjusjaqxzdm8du09w63gjx3602z5zh"),
        ("tron", "me18m8sq96nvs86tzsx64g4lfss8z9y79ez7scr08"),
        ("wasm", "me1xds4f0m87ajl3a6az6s2enhxrd0wta48r43r3g"),
    ];

    #[test]
    fn derived_addresses_match_the_live_chain() {
        let api = MockApiBech32::new("me");
        for (name, address) in LIVE {
            assert_eq!(
                api.addr_humanize(&module_account_canonical(name)).unwrap(),
                address,
                "{name}"
            );
            assert!(is_blocked_module_account(&api, address), "{name}");
        }
        assert_eq!(LIVE.len(), BLOCKED_MODULE_ACCOUNTS.len());
    }

    #[test]
    fn ordinary_and_invalid_addresses_are_not_blocked() {
        let api = MockApiBech32::new("me");
        assert!(!is_blocked_module_account(
            &api,
            "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m"
        ));
        assert!(!is_blocked_module_account(&api, "me1invalid"));
    }
}
