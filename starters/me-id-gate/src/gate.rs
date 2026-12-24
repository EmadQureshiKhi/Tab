//! Who may pass: the part to copy into a contract of your own.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, QuerierWrapper, StdError, StdResult};
use me_id::{lookup, Lookup, MeId, MeIdError};
use thiserror::Error;

/// The rule a person must meet.
#[cw_serde]
pub struct Gate {
    /// Lowest KYC level that passes, 1 to 5.
    pub min_kyc: u8,
    /// Only people of this region, for example `ken`; left out, any region.
    pub region: Option<String>,
}

/// Why someone does not pass.
#[derive(Error, Debug, PartialEq)]
pub enum GateError {
    #[error("{address} has no ME ID (a person acts from the main address of their ME ID)")]
    NoMeId { address: Addr },
    #[error("ME ID {did} is not active")]
    Inactive { did: String },
    #[error("ME ID {did} is at KYC level {level}, and this needs level {needed}")]
    KycTooLow { did: String, level: u8, needed: u8 },
    #[error("ME ID {did} is of region {region:?}, and this is for {needed:?}")]
    OtherRegion {
        did: String,
        region: String,
        needed: String,
    },
    /// The chain gave no readable answer. That says nothing about the person,
    /// so it stops the transaction and is never taken for "no ME ID".
    #[error(transparent)]
    Unreadable(#[from] MeIdError),
}

impl Gate {
    /// Refuses a rule that would let everyone or no one in by mistake.
    pub fn check(&self) -> StdResult<()> {
        if !(1..=5).contains(&self.min_kyc) {
            return Err(StdError::generic_err("min_kyc must be 1 to 5"));
        }
        if self.region.as_deref() == Some("") {
            return Err(StdError::generic_err(
                "leave region out to let every region in",
            ));
        }
        Ok(())
    }

    /// The live ME ID of `address` if it passes. Call it in every message that
    /// needs a verified person: a level or a status can change at any time.
    pub fn admit(&self, querier: &QuerierWrapper, address: &Addr) -> Result<MeId, GateError> {
        let Lookup::Found(id) = lookup(querier, address.as_str())? else {
            return Err(GateError::NoMeId {
                address: address.clone(),
            });
        };
        if !id.active {
            return Err(GateError::Inactive { did: id.did });
        }
        if id.kyc_level < self.min_kyc {
            return Err(GateError::KycTooLow {
                did: id.did,
                level: id.kyc_level,
                needed: self.min_kyc,
            });
        }
        match &self.region {
            Some(needed) if *needed != id.region_id => Err(GateError::OtherRegion {
                did: id.did,
                region: id.region_id,
                needed: needed.clone(),
            }),
            _ => Ok(id),
        }
    }
}
