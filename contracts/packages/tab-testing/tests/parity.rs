//! `me-testing` is published and depends on no Tab crate, so it keeps its own
//! copy of two rules that Tab's contracts also run on chain, from `tab-types`.
//! These tests hold the copies together.

use cosmwasm_std::{coins, CosmosMsg};
use cw_multi_test::Executor;
use tab_testing::{MeApi, MeChain, MEC, UMEC};
use tab_types::accounts::{
    is_blocked_module_account, module_account_canonical, BLOCKED_MODULE_ACCOUNTS,
};
use tab_types::multi_send::is_valid_denom;
use tab_types::{MeMsg, MultiSendOutput};

#[test]
fn the_blocked_module_accounts_are_the_same() {
    assert_eq!(BLOCKED_MODULE_ACCOUNTS, me_testing::BLOCKED_MODULE_ACCOUNTS);
    let api = MeApi::new();
    for name in BLOCKED_MODULE_ACCOUNTS {
        let canonical = module_account_canonical(name);
        assert_eq!(canonical, me_testing::module_account_canonical(name));
        let address = cosmwasm_std::Api::addr_humanize(&api, &canonical).unwrap();
        assert!(is_blocked_module_account(&api, address.as_str()));
        assert!(me_testing::is_blocked_module_account(
            &api,
            address.as_str()
        ));
    }
    for other in [api.account("a person").as_str(), "me1invalid", ""] {
        assert!(!is_blocked_module_account(&api, other));
        assert!(!me_testing::is_blocked_module_account(&api, other));
    }
}

#[test]
fn the_denom_rule_is_the_same() {
    // Every ASCII character in first and later place, and every length around the limits.
    let mut denoms = vec![String::new()];
    for c in 0..=127u8 {
        denoms.push(format!("{}bc", c as char));
        denoms.push(format!("ab{}", c as char));
    }
    denoms.extend([1, 2, 3, 127, 128, 129].map(|n| "u".repeat(n)));
    denoms.push("um\u{e9}c".into());
    let mut valid = 0;
    for denom in &denoms {
        let ours = is_valid_denom(denom);
        assert_eq!(ours, me_testing::is_valid_denom(denom), "{denom:?}");
        valid += usize::from(ours);
    }
    assert!(valid > 50 && valid < denoms.len());
}

/// `me-testing` reads the custom message from its JSON, so this holds the type
/// Tab's contracts send to that shape.
#[test]
fn the_chain_reads_tabs_message_type() {
    let mut chain = MeChain::new();
    let from = chain.people.level_two.clone();
    let to = chain.account("payee");
    chain
        .app
        .execute(
            from,
            CosmosMsg::Custom(MeMsg::MultiSend {
                amount: coins(MEC, UMEC),
                output: vec![MultiSendOutput {
                    address: to.to_string(),
                    amount: coins(MEC, UMEC),
                }],
            }),
        )
        .unwrap();
    assert_eq!(chain.balance(&to, UMEC), MEC);
}
