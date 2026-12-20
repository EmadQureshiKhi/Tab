//! Turns payout lines into [`MeMsg::MultiSend`] messages the bank will accept.
//!
//! A bank `MsgMultiSend` fails as a whole on one bad output (an invalid
//! address, a blocked module account, a zero coin, inputs not equal to
//! outputs), and that failure reverts the whole transaction. So before
//! anything is sent this module:
//! 1. validates the denom and address of every line, zero amounts included,
//!    refusing non-normalised forms and blocked module accounts;
//! 2. drops zero amounts;
//! 3. merges lines for the same address (per denom);
//! 4. splits the outputs into chunks of at most `max_chunk`;
//! 5. sets each message's `amount` to the exact per-denom sum of its outputs.
//!
//! Output order is the order addresses first appear, so the result is deterministic.

use std::collections::BTreeMap;

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Api, Coin, Uint128};
use thiserror::Error;

use crate::{MeMsg, MultiSendOutput};

/// Outputs per message to start from; measure before raising it.
pub const DEFAULT_MAX_CHUNK: usize = 100;

/// One payment to make.
#[cw_serde]
pub struct Payout {
    /// Bech32 address of the recipient.
    pub address: String,
    /// What to send.
    pub amount: Coin,
}

/// Why a batch could not be built. Each one would otherwise fail on chain.
#[derive(Error, Debug, PartialEq)]
pub enum MultiSendError {
    /// The recipient address is not a valid, normalised address on this chain.
    #[error("invalid payout address {address:?}: {reason}")]
    InvalidAddress { address: String, reason: String },
    /// The recipient is a module account the bank refuses to pay.
    #[error("payout address {address} is a blocked module account")]
    BlockedRecipient { address: String },
    /// The denom does not match the Cosmos SDK denom rules.
    #[error("invalid denom {denom:?}")]
    InvalidDenom { denom: String },
    /// `max_chunk` was zero.
    #[error("max_chunk must be at least 1")]
    ZeroChunk,
    /// A merged amount or a message total does not fit in 128 bits.
    #[error("payout total overflows")]
    Overflow,
}

/// Builds the messages that pay `payouts`, at most `max_chunk` outputs each.
///
/// Returns an empty list when nothing is left to pay after zero amounts are dropped.
pub fn multi_send(
    api: &dyn Api,
    payouts: impl IntoIterator<Item = Payout>,
    max_chunk: usize,
) -> Result<Vec<MeMsg>, MultiSendError> {
    if max_chunk == 0 {
        return Err(MultiSendError::ZeroChunk);
    }

    let mut order: Vec<String> = Vec::new();
    let mut merged: BTreeMap<String, BTreeMap<String, Uint128>> = BTreeMap::new();
    for payout in payouts {
        if !is_valid_denom(&payout.amount.denom) {
            return Err(MultiSendError::InvalidDenom {
                denom: payout.amount.denom,
            });
        }
        let address = api
            .addr_validate(&payout.address)
            .map_err(|e| MultiSendError::InvalidAddress {
                address: payout.address.clone(),
                reason: e.to_string(),
            })?
            .into_string();
        if crate::accounts::is_blocked_module_account(api, &address) {
            return Err(MultiSendError::BlockedRecipient { address });
        }
        if payout.amount.amount.is_zero() {
            continue;
        }
        let coins = merged.entry(address.clone()).or_insert_with(|| {
            order.push(address);
            BTreeMap::new()
        });
        let slot = coins.entry(payout.amount.denom).or_default();
        *slot = slot
            .checked_add(payout.amount.amount)
            .map_err(|_| MultiSendError::Overflow)?;
    }

    order
        .chunks(max_chunk)
        .map(|addresses| {
            let mut total: BTreeMap<String, Uint128> = BTreeMap::new();
            let mut output = Vec::with_capacity(addresses.len());
            for address in addresses {
                let coins = &merged[address];
                for (denom, amount) in coins {
                    let slot = total.entry(denom.clone()).or_default();
                    *slot = slot
                        .checked_add(*amount)
                        .map_err(|_| MultiSendError::Overflow)?;
                }
                output.push(MultiSendOutput {
                    address: address.clone(),
                    amount: to_coins(coins),
                });
            }
            Ok(MeMsg::MultiSend {
                amount: to_coins(&total),
                output,
            })
        })
        .collect()
}

fn to_coins(map: &BTreeMap<String, Uint128>) -> Vec<Coin> {
    map.iter()
        .map(|(denom, amount)| Coin {
            denom: denom.clone(),
            amount: *amount,
        })
        .collect()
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

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::MockApi;
    use cosmwasm_std::{coin, Addr};

    use super::*;

    fn api() -> MockApi {
        MockApi::default().with_prefix("me")
    }

    fn addr(name: &str) -> Addr {
        api().addr_make(name)
    }

    fn pay(who: &Addr, amount: u128, denom: &str) -> Payout {
        Payout {
            address: who.to_string(),
            amount: coin(amount, denom),
        }
    }

    fn outputs(msg: &MeMsg) -> &[MultiSendOutput] {
        let MeMsg::MultiSend { output, .. } = msg;
        output
    }

    fn total(msg: &MeMsg) -> &[Coin] {
        let MeMsg::MultiSend { amount, .. } = msg;
        amount
    }

    // ---------------------------------------------------------- review fixes

    #[test]
    fn nit_zero_lines_are_validated_before_being_dropped() {
        let bad_address = Payout {
            address: "ME1NOTNORMALISED".into(),
            amount: coin(0, "umec"),
        };
        assert!(matches!(
            multi_send(&api(), [bad_address], 100),
            Err(MultiSendError::InvalidAddress { .. })
        ));
        let bad_denom = pay(&addr("a"), 0, "u");
        assert!(matches!(
            multi_send(&api(), [bad_denom], 100),
            Err(MultiSendError::InvalidDenom { .. })
        ));
    }

    #[test]
    fn m4_blocked_module_accounts_are_refused() {
        // The fee collector's module account on ME Network.
        let fee_collector = "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2";
        let result = multi_send(
            &cw_multi_test::MockApiBech32::new("me"),
            [Payout {
                address: fee_collector.into(),
                amount: coin(1, "umec"),
            }],
            100,
        );
        assert_eq!(
            result,
            Err(MultiSendError::BlockedRecipient {
                address: fee_collector.into()
            })
        );
    }

    #[test]
    fn one_line_one_message() {
        let a = addr("a");
        let msgs = multi_send(&api(), [pay(&a, 5, "umec")], 100).unwrap();
        assert_eq!(
            msgs,
            vec![MeMsg::MultiSend {
                amount: vec![coin(5, "umec")],
                output: vec![MultiSendOutput {
                    address: a.to_string(),
                    amount: vec![coin(5, "umec")],
                }],
            }]
        );
    }

    #[test]
    fn drops_zero_amounts() {
        let (a, b) = (addr("a"), addr("b"));
        let msgs = multi_send(&api(), [pay(&a, 0, "umec"), pay(&b, 3, "umec")], 100).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(outputs(&msgs[0]).len(), 1);
        assert_eq!(outputs(&msgs[0])[0].address, b.as_str());
    }

    #[test]
    fn all_zero_means_no_message() {
        let a = addr("a");
        assert!(multi_send(&api(), [pay(&a, 0, "umec")], 100)
            .unwrap()
            .is_empty());
        assert!(multi_send(&api(), Vec::<Payout>::new(), 100)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn merges_duplicates_in_first_seen_order() {
        let (a, b) = (addr("a"), addr("b"));
        let msgs = multi_send(
            &api(),
            [pay(&b, 1, "umec"), pay(&a, 2, "umec"), pay(&b, 4, "umec")],
            100,
        )
        .unwrap();
        let out = outputs(&msgs[0]);
        assert_eq!(out.len(), 2);
        assert_eq!(
            (out[0].address.as_str(), &out[0].amount),
            (b.as_str(), &vec![coin(5, "umec")])
        );
        assert_eq!(
            (out[1].address.as_str(), &out[1].amount),
            (a.as_str(), &vec![coin(2, "umec")])
        );
        assert_eq!(total(&msgs[0]), &[coin(7, "umec")]);
    }

    #[test]
    fn several_denoms_are_merged_and_sorted() {
        let (a, b) = (addr("a"), addr("b"));
        let msgs = multi_send(
            &api(),
            [
                pay(&a, 1, "uusdt"),
                pay(&a, 2, "umec"),
                pay(&b, 3, "uusdt"),
                pay(&a, 4, "uusdt"),
            ],
            100,
        )
        .unwrap();
        let out = outputs(&msgs[0]);
        assert_eq!(out[0].amount, vec![coin(2, "umec"), coin(5, "uusdt")]);
        assert_eq!(out[1].amount, vec![coin(3, "uusdt")]);
        assert_eq!(total(&msgs[0]), &[coin(2, "umec"), coin(8, "uusdt")]);
    }

    #[test]
    fn chunks_and_each_total_is_exact() {
        let payouts: Vec<Payout> = (0..250u128)
            .map(|i| pay(&addr(&format!("p{i}")), i + 1, "umec"))
            .collect();
        let msgs = multi_send(&api(), payouts, 100).unwrap();
        assert_eq!(
            msgs.iter().map(|m| outputs(m).len()).collect::<Vec<_>>(),
            vec![100, 100, 50]
        );
        let mut grand = 0u128;
        for msg in &msgs {
            let sum: u128 = outputs(msg).iter().map(|o| o.amount[0].amount.u128()).sum();
            assert_eq!(total(msg), &[coin(sum, "umec")]);
            grand += sum;
        }
        assert_eq!(grand, (1..=250u128).sum::<u128>());
    }

    #[test]
    fn duplicates_merge_before_chunking() {
        let a = addr("a");
        let payouts: Vec<Payout> = (0..5).map(|_| pay(&a, 1, "umec")).collect();
        let msgs = multi_send(&api(), payouts, 2).unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(outputs(&msgs[0])[0].amount, vec![coin(5, "umec")]);
    }

    #[test]
    fn refuses_invalid_and_non_normalised_addresses() {
        let a = addr("a");
        for bad in ["", "me", &a.as_str().to_uppercase()] {
            let err = multi_send(
                &api(),
                [Payout {
                    address: bad.to_string(),
                    amount: coin(1, "umec"),
                }],
                100,
            )
            .unwrap_err();
            assert!(
                matches!(err, MultiSendError::InvalidAddress { .. }),
                "{bad}: {err}"
            );
        }
    }

    #[test]
    fn refuses_invalid_denoms() {
        let a = addr("a");
        for bad in ["", "u", "um", "1mec", "u mec", "umec!", &"u".repeat(129)] {
            let err = multi_send(&api(), [pay(&a, 1, bad)], 100).unwrap_err();
            assert_eq!(
                err,
                MultiSendError::InvalidDenom {
                    denom: bad.to_string()
                }
            );
        }
        for good in [
            "umec",
            "uusdt",
            "ibc/E811D85E0380",
            "factory/me1x/sub.denom-1",
            &"u".repeat(128),
        ] {
            assert!(is_valid_denom(good), "{good}");
        }
    }

    #[test]
    fn refuses_zero_chunk() {
        assert_eq!(
            multi_send(&api(), Vec::<Payout>::new(), 0).unwrap_err(),
            MultiSendError::ZeroChunk
        );
    }

    #[test]
    fn refuses_overflow() {
        let (a, b) = (addr("a"), addr("b"));
        assert_eq!(
            multi_send(&api(), [pay(&a, u128::MAX, "umec"), pay(&a, 1, "umec")], 10).unwrap_err(),
            MultiSendError::Overflow
        );
        assert_eq!(
            multi_send(&api(), [pay(&a, u128::MAX, "umec"), pay(&b, 1, "umec")], 10).unwrap_err(),
            MultiSendError::Overflow
        );
        // Split across chunks, the same lines fit.
        assert_eq!(
            multi_send(&api(), [pay(&a, u128::MAX, "umec"), pay(&b, 1, "umec")], 1)
                .unwrap()
                .len(),
            2
        );
    }
}
