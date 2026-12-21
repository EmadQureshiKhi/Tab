//! tab-book's terms that curation changes through the registry's timelock,
//! and the rule each term must meet.
//!
//! Curation queues `registry::Change::SetBookTerms { book, terms }`, where
//! every term is optional (`None` keeps it). When it applies, the registry
//! reads the book's `config`, puts each term the change sets in place of the
//! book's current one, and sends the book every term at once,
//! `book::ExecuteMsg::SetTerms`, in the shape of its instantiate message. The
//! book accepts it only from its registry and checks it exactly as
//! instantiation does, then against the terms it replaces and the registry's
//! live config (see tab-book's `terms` module).
//!
//! [`BookTerms::check`] holds the rule of each term as instantiation states
//! it, so the registry refuses a change that could never apply when it is
//! queued, and again when it applies; the book's own check is the one that
//! counts. Rules over several terms (the shortest dispute window at most the
//! shortest settlement window, the dispute windows under the registry's
//! migrate delay, a treasury that is not a Tab contract) need the book's
//! stored config, so only the book applies them, when the change applies.
//!
//! Adding a term: a field here, a line in [`BookTerms::check`], the field in
//! the registry's lenient `BookConfig` (its read of the book's `config`) and
//! a line in its `whole_terms` (which the compiler asks for once the term is
//! in `book::InstantiateMsg`), and in tab-book's `terms::save` a `changed`
//! line, and the term in the set that makes cached limits recompute if it is
//! a credit term.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::Api;
use thiserror::Error;

use crate::accounts::is_blocked_module_account;
use crate::book::{DenomCredit, MAX_LOST_DISPUTE_COOLDOWN_SECS};
use crate::common::is_valid_denom;

/// Highest `protocol_fee_bps` tab-book accepts, at instantiation and in a
/// terms change: 500 (5%), ten times the launch fee of 50. The fee comes out
/// of a service's share of every payment, deliveries recorded before a
/// change included, so a cap well under the whole share means curation can
/// never take more than a twentieth of what a service earns, and every
/// change is announced a timelock ahead (24 h at least on mainnet). Going
/// higher takes a code upgrade, which waits the registry's migrate delay.
pub const MAX_PROTOCOL_FEE_BPS: u16 = 500;
/// Highest `claim_max_age_secs` tab-book accepts, at instantiation and in a
/// terms change: one hour, twelve times the 300 s every network runs. The
/// claim age is how long after its agent's revocation, or its owner's
/// freeze, a claim issued before it may still be recorded, and how long
/// `remove_counterparty` waits after a revocation, so it must stay short;
/// going higher takes a code upgrade, which waits the registry's migrate
/// delay.
pub const MAX_CLAIM_MAX_AGE_SECS: u64 = 3_600;
/// Highest `dispute_cap_bps`: the whole unsettled value.
pub const MAX_DISPUTE_CAP_BPS: u16 = 10_000;
/// Largest `max_open_disputes`: each tab keeps its open disputes in one list.
pub const MAX_OPEN_DISPUTES_LIMIT: u32 = 64;
/// Most denoms with credit terms, so a credit lookup stays short.
pub const MAX_CREDIT_DENOMS: usize = 16;

/// The terms of tab-book curation can change; each `None` keeps the term.
/// Each term follows the rule instantiation applies to it (see the
/// `book::InstantiateMsg` field of the same name); tab-book checks it again.
#[cw_serde]
#[derive(Default)]
pub struct BookTerms {
    /// Receives the protocol fee from the next payment on: a valid address,
    /// never a blocked module account or a Tab contract.
    pub treasury: Option<String>,
    /// At most [`MAX_PROTOCOL_FEE_BPS`]; applies to every payment from then
    /// on, of deliveries recorded before included.
    pub protocol_fee_bps: Option<u16>,
    /// At most 10000: the share of each protocol fee that fills the cover
    /// pool, from the next payment on.
    pub cover_share_bps: Option<u16>,
    /// From 1 to [`MAX_CLAIM_MAX_AGE_SECS`].
    pub claim_max_age_secs: Option<u64>,
    /// Above zero; applies to each dispute stage that starts from then on.
    pub response_window_secs: Option<u64>,
    /// Above zero; as `response_window_secs`.
    pub escalation_window_secs: Option<u64>,
    /// Above zero; as `response_window_secs`.
    pub ruling_window_secs: Option<u64>,
    /// Above zero and at least `min_dispute_window_secs`; binds deliveries
    /// recorded from then on.
    pub min_settlement_window_secs: Option<u64>,
    /// Above zero; binds deliveries recorded from then on.
    pub min_dispute_window_secs: Option<u64>,
    /// At most [`MAX_DISPUTE_CAP_BPS`]; binds disputes opened from then on.
    pub dispute_cap_bps: Option<u16>,
    /// From 1 to [`MAX_OPEN_DISPUTES_LIMIT`]; binds disputes opened from then on.
    pub max_open_disputes: Option<u32>,
    /// From 1 to `book::MAX_LOST_DISPUTE_COOLDOWN_SECS`; how long a lost
    /// dispute takes a person's cap exemption away, read when a dispute opens.
    pub lost_dispute_cooldown_secs: Option<u64>,
    /// Credit terms per denom: each entry replaces that denom's terms, or
    /// adds the denom, and denoms not listed keep theirs (a ceiling of zero
    /// ends a denom's credit). Each entry has a valid denom listed once, a
    /// baseline at most its ceiling and a `min_bond` above zero. A cached
    /// limit computed before the change is recomputed at its next use.
    pub credit: Option<Vec<DenomCredit>>,
    /// At most 10000, as `tab_limit::validate_params` checks it.
    pub growth_factor_bps: Option<u32>,
    /// A positive multiple of 30, as `tab_limit::validate_params` checks it.
    pub ramp_secs: Option<u64>,
}

/// Why a term is refused; each contract reports it as its own error.
#[derive(Error, Debug, PartialEq)]
pub enum TermsError {
    #[error("invalid {field} address {address:?}")]
    InvalidAddress { field: String, address: String },

    #[error("{address} is a module account the bank refuses to pay")]
    BlockedAddress { address: String },

    #[error("invalid denom {denom:?}")]
    InvalidDenom { denom: String },

    #[error("{reason}")]
    Invalid { reason: String },
}

fn invalid(reason: impl Into<String>) -> TermsError {
    TermsError::Invalid {
        reason: reason.into(),
    }
}

/// `value` is above zero.
fn above_zero(name: &str, value: Option<u64>) -> Result<(), TermsError> {
    match value {
        Some(0) => Err(invalid(format!("{name} must be above zero"))),
        _ => Ok(()),
    }
}

impl BookTerms {
    /// Whether no term is set.
    pub fn is_empty(&self) -> bool {
        *self == BookTerms::default()
    }

    /// Checks each term that is set against its own rule. The rules that
    /// join several terms need the book's stored config, so tab-book applies
    /// them when it sets the terms.
    pub fn check(&self, api: &dyn Api) -> Result<(), TermsError> {
        if let Some(treasury) = &self.treasury {
            let address = api
                .addr_validate(treasury)
                .map_err(|_| TermsError::InvalidAddress {
                    field: "treasury".to_string(),
                    address: treasury.clone(),
                })?;
            if is_blocked_module_account(api, address.as_str()) {
                return Err(TermsError::BlockedAddress {
                    address: address.into_string(),
                });
            }
        }
        if self
            .protocol_fee_bps
            .is_some_and(|f| f > MAX_PROTOCOL_FEE_BPS)
        {
            return Err(invalid(format!(
                "protocol_fee_bps must be at most {MAX_PROTOCOL_FEE_BPS}"
            )));
        }
        if self.cover_share_bps.is_some_and(|c| c > 10_000) {
            return Err(invalid("cover_share_bps must be at most 10000"));
        }
        if self
            .dispute_cap_bps
            .is_some_and(|c| c > MAX_DISPUTE_CAP_BPS)
        {
            return Err(invalid(format!(
                "dispute_cap_bps must be at most {MAX_DISPUTE_CAP_BPS}"
            )));
        }
        if self
            .lost_dispute_cooldown_secs
            .is_some_and(|s| s == 0 || s > MAX_LOST_DISPUTE_COOLDOWN_SECS)
        {
            return Err(invalid(
                "lost_dispute_cooldown_secs must be 1 s to 365 days",
            ));
        }
        if self
            .claim_max_age_secs
            .is_some_and(|s| s == 0 || s > MAX_CLAIM_MAX_AGE_SECS)
        {
            return Err(invalid(format!(
                "claim_max_age_secs must be 1 s to {MAX_CLAIM_MAX_AGE_SECS} s"
            )));
        }
        above_zero("response_window_secs", self.response_window_secs)?;
        above_zero("escalation_window_secs", self.escalation_window_secs)?;
        above_zero("ruling_window_secs", self.ruling_window_secs)?;
        above_zero(
            "min_settlement_window_secs",
            self.min_settlement_window_secs,
        )?;
        above_zero("min_dispute_window_secs", self.min_dispute_window_secs)?;
        if self
            .max_open_disputes
            .is_some_and(|m| m == 0 || m > MAX_OPEN_DISPUTES_LIMIT)
        {
            return Err(invalid(format!(
                "max_open_disputes must be in 1..={MAX_OPEN_DISPUTES_LIMIT}"
            )));
        }
        if let Some(credit) = &self.credit {
            check_credit(credit)?;
        }
        if let Some(growth) = self.growth_factor_bps {
            if growth > tab_limit::BPS {
                return Err(invalid(
                    tab_limit::LimitError::InvalidGrowthFactor {
                        growth_factor_bps: growth,
                    }
                    .to_string(),
                ));
            }
        }
        if let Some(ramp) = self.ramp_secs {
            tab_limit::ramp_step_secs(ramp).map_err(|e| invalid(e.to_string()))?;
        }
        Ok(())
    }
}

/// At most [`MAX_CREDIT_DENOMS`] entries, each with a valid denom listed
/// once, a baseline at most its ceiling and a `min_bond` above zero.
fn check_credit(credit: &[DenomCredit]) -> Result<(), TermsError> {
    if credit.len() > MAX_CREDIT_DENOMS {
        return Err(invalid(format!(
            "at most {MAX_CREDIT_DENOMS} denoms with credit terms"
        )));
    }
    for (i, entry) in credit.iter().enumerate() {
        if !is_valid_denom(&entry.denom) {
            return Err(TermsError::InvalidDenom {
                denom: entry.denom.clone(),
            });
        }
        if credit[..i].iter().any(|e| e.denom == entry.denom) {
            return Err(invalid(format!(
                "denom {} has two credit entries",
                entry.denom
            )));
        }
        if entry.tier_two.baseline > entry.tier_two.ceiling {
            return Err(invalid(format!(
                "the baseline of {} is above its ceiling",
                entry.denom
            )));
        }
        if entry.min_bond.is_zero() {
            return Err(invalid(format!(
                "the min_bond of {} must be above zero",
                entry.denom
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::{to_json_string, Uint128};
    use cw_multi_test::MockApiBech32;
    use tab_limit::CreditTerms;

    use super::*;

    fn entry(denom: &str, baseline: u128, ceiling: u128, min_bond: u128) -> DenomCredit {
        DenomCredit {
            denom: denom.into(),
            tier_two: CreditTerms {
                baseline: Uint128::new(baseline),
                ceiling: Uint128::new(ceiling),
            },
            min_counterparty_contribution: None,
            min_bond: Uint128::new(min_bond),
        }
    }

    fn api() -> MockApiBech32 {
        MockApiBech32::new("me")
    }

    fn refused(terms: BookTerms) -> TermsError {
        terms.check(&api()).unwrap_err()
    }

    #[test]
    fn every_term_is_optional_and_an_empty_change_is_empty() {
        assert!(BookTerms::default().is_empty());
        assert_eq!(BookTerms::default().check(&api()), Ok(()));
        let fee = BookTerms {
            protocol_fee_bps: Some(0),
            ..Default::default()
        };
        assert!(!fee.is_empty());
        assert_eq!(
            to_json_string(&fee).unwrap(),
            r#"{"treasury":null,"protocol_fee_bps":0,"cover_share_bps":null,"claim_max_age_secs":null,"response_window_secs":null,"escalation_window_secs":null,"ruling_window_secs":null,"min_settlement_window_secs":null,"min_dispute_window_secs":null,"dispute_cap_bps":null,"max_open_disputes":null,"lost_dispute_cooldown_secs":null,"credit":null,"growth_factor_bps":null,"ramp_secs":null}"#
        );
        // A client may leave out every term it does not set.
        let parsed: BookTerms = cosmwasm_std::from_json(r#"{"ramp_secs":60}"#).unwrap();
        assert_eq!(
            parsed,
            BookTerms {
                ramp_secs: Some(60),
                ..Default::default()
            }
        );
    }

    #[test]
    fn each_term_is_held_to_its_own_rule() {
        let api = api();
        let good = BookTerms {
            treasury: Some(api.addr_make("treasury").into_string()),
            protocol_fee_bps: Some(MAX_PROTOCOL_FEE_BPS),
            cover_share_bps: Some(10_000),
            claim_max_age_secs: Some(MAX_CLAIM_MAX_AGE_SECS),
            response_window_secs: Some(1),
            escalation_window_secs: Some(1),
            ruling_window_secs: Some(1),
            min_settlement_window_secs: Some(1),
            min_dispute_window_secs: Some(1),
            dispute_cap_bps: Some(MAX_DISPUTE_CAP_BPS),
            max_open_disputes: Some(MAX_OPEN_DISPUTES_LIMIT),
            lost_dispute_cooldown_secs: Some(MAX_LOST_DISPUTE_COOLDOWN_SECS),
            credit: Some(vec![entry("umec", 0, 0, 1), entry("uusdt", 5, 5, 1)]),
            growth_factor_bps: Some(10_000),
            ramp_secs: Some(30),
        };
        assert_eq!(good.check(&api), Ok(()));
        let cases: Vec<BookTerms> = vec![
            BookTerms {
                protocol_fee_bps: Some(MAX_PROTOCOL_FEE_BPS + 1),
                ..Default::default()
            },
            BookTerms {
                cover_share_bps: Some(10_001),
                ..Default::default()
            },
            BookTerms {
                dispute_cap_bps: Some(MAX_DISPUTE_CAP_BPS + 1),
                ..Default::default()
            },
            BookTerms {
                lost_dispute_cooldown_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                lost_dispute_cooldown_secs: Some(MAX_LOST_DISPUTE_COOLDOWN_SECS + 1),
                ..Default::default()
            },
            BookTerms {
                claim_max_age_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                claim_max_age_secs: Some(MAX_CLAIM_MAX_AGE_SECS + 1),
                ..Default::default()
            },
            BookTerms {
                response_window_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                escalation_window_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                ruling_window_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                min_settlement_window_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                min_dispute_window_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                max_open_disputes: Some(0),
                ..Default::default()
            },
            BookTerms {
                max_open_disputes: Some(MAX_OPEN_DISPUTES_LIMIT + 1),
                ..Default::default()
            },
            BookTerms {
                credit: Some(vec![entry("umec", 2, 1, 1)]),
                ..Default::default()
            },
            BookTerms {
                credit: Some(vec![entry("umec", 0, 1, 0)]),
                ..Default::default()
            },
            BookTerms {
                credit: Some(vec![entry("umec", 0, 1, 1), entry("umec", 0, 2, 1)]),
                ..Default::default()
            },
            BookTerms {
                credit: Some(
                    (0..=MAX_CREDIT_DENOMS)
                        .map(|i| entry(&format!("ud{i}"), 0, 1, 1))
                        .collect(),
                ),
                ..Default::default()
            },
            BookTerms {
                growth_factor_bps: Some(10_001),
                ..Default::default()
            },
            BookTerms {
                ramp_secs: Some(0),
                ..Default::default()
            },
            BookTerms {
                ramp_secs: Some(31),
                ..Default::default()
            },
        ];
        for terms in cases {
            assert!(
                matches!(refused(terms.clone()), TermsError::Invalid { .. }),
                "{terms:?}"
            );
        }
        assert_eq!(
            refused(BookTerms {
                credit: Some(vec![entry("u", 0, 1, 1)]),
                ..Default::default()
            }),
            TermsError::InvalidDenom { denom: "u".into() }
        );
        assert!(matches!(
            refused(BookTerms {
                treasury: Some("not an address".into()),
                ..Default::default()
            }),
            TermsError::InvalidAddress { .. }
        ));
    }

    #[test]
    fn a_blocked_module_account_is_never_the_treasury() {
        let api = api();
        let blocked = cosmwasm_std::Api::addr_humanize(
            &api,
            &crate::accounts::module_account_canonical("fee_collector"),
        )
        .unwrap();
        assert_eq!(
            BookTerms {
                treasury: Some(blocked.to_string()),
                ..Default::default()
            }
            .check(&api),
            Err(TermsError::BlockedAddress {
                address: blocked.into_string()
            })
        );
    }
}
