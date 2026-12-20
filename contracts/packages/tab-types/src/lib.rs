//! The interfaces of every Tab contract: messages, responses, the metering
//! claim format, events and reject codes (one module per contract, listed at
//! the end of this file), plus [`MeMsg`], ME Network's one custom CosmWasm
//! message, and [`multi_send`], which builds valid batches of it.
#![forbid(unsafe_code)]
pub mod multi_send;

pub use multi_send::{multi_send, MultiSendError, Payout, DEFAULT_MAX_CHUNK};

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Coin, CosmosMsg, CustomMsg};

/// ME Network's custom message.
///
/// The chain turns `multi_send` into one bank `MsgMultiSend` whose single input
/// is the sending contract with `amount`, and whose outputs are `output`.
/// JSON: `{"multi_send":{"amount":[{"denom","amount"}],"output":[{"address","amount":[{"denom","amount"}]}]}}`.
///
/// Bank rules apply to the whole message: `amount` must equal the sum of the
/// outputs, every coin must be positive and every address valid, or the whole
/// transaction fails. An empty `output` list is a no-op on chain.
/// Build it with [`multi_send`] rather than by hand.
#[cw_serde]
pub enum MeMsg {
    /// Pay several addresses from the contract in one bank message.
    MultiSend {
        /// Total leaving the contract, one coin per denom, sorted by denom.
        amount: Vec<Coin>,
        /// Who receives what.
        output: Vec<MultiSendOutput>,
    },
}

/// One recipient of a [`MeMsg::MultiSend`].
#[cw_serde]
pub struct MultiSendOutput {
    /// Bech32 `me1...` address.
    pub address: String,
    /// Coins for this address, one per denom, sorted by denom.
    pub amount: Vec<Coin>,
}

impl CustomMsg for MeMsg {}

impl From<MeMsg> for CosmosMsg<MeMsg> {
    fn from(msg: MeMsg) -> Self {
        CosmosMsg::Custom(msg)
    }
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::{coin, from_json, to_json_string};

    use super::*;

    #[test]
    fn json_matches_the_chain_shape() {
        let msg = MeMsg::MultiSend {
            amount: vec![coin(30, "umec")],
            output: vec![
                MultiSendOutput {
                    address: "me1a".into(),
                    amount: vec![coin(10, "umec")],
                },
                MultiSendOutput {
                    address: "me1b".into(),
                    amount: vec![coin(20, "umec")],
                },
            ],
        };
        assert_eq!(
            to_json_string(&msg).unwrap(),
            r#"{"multi_send":{"amount":[{"denom":"umec","amount":"30"}],"output":[{"address":"me1a","amount":[{"denom":"umec","amount":"10"}]},{"address":"me1b","amount":[{"denom":"umec","amount":"20"}]}]}}"#
        );
    }

    #[test]
    fn json_round_trips_and_rejects_unknown_variants() {
        let text = r#"{"multi_send":{"amount":[],"output":[]}}"#;
        let msg: MeMsg = from_json(text).unwrap();
        assert_eq!(to_json_string(&msg).unwrap(), text);
        assert!(from_json::<MeMsg>(r#"{"send":{}}"#).is_err());
    }

    #[test]
    fn wraps_as_a_custom_cosmos_msg() {
        let msg = MeMsg::MultiSend {
            amount: vec![],
            output: vec![],
        };
        assert_eq!(CosmosMsg::from(msg.clone()), CosmosMsg::Custom(msg));
    }
}

// Interfaces, one module per contract, plus the shared parts.
pub mod accounts;
pub mod bond;
pub mod book;
pub mod book_terms;
pub mod claim;
pub mod codes;
pub mod common;
pub mod events;
pub mod registry;
pub mod rounds;
pub mod vault;
