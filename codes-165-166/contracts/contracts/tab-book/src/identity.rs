//! Live ME ID reads for owners.
//!
//! An owner is recognised by their main address plus a live `Did` read that
//! still names their DID. A read that fails other than "not found" aborts the
//! message (`ContractError::MeId`), so an outage never refuses anyone.

use cosmwasm_std::{Addr, QuerierWrapper};
use me_id::{Lookup, MeIdCache, MeIdError, Tier};

use crate::error::ContractError;

/// The owner's tier from a live read, or `None` when their main address no
/// longer holds an ME ID for this DID.
pub fn owner_tier(
    cache: &mut MeIdCache,
    querier: &QuerierWrapper,
    did: &str,
    main: &Addr,
) -> Result<Option<Tier>, MeIdError> {
    Ok(match cache.get(querier, main.as_str())? {
        Lookup::Found(id) if id.did == did => Some(id.tier()),
        _ => None,
    })
}

/// The owner's live tier, which must be 1 or 2.
pub fn require_eligible_owner(
    cache: &mut MeIdCache,
    querier: &QuerierWrapper,
    did: &str,
    main: &Addr,
) -> Result<Tier, ContractError> {
    match owner_tier(cache, querier, did, main)? {
        None => Err(ContractError::NoMeId {
            address: main.to_string(),
        }),
        Some(Tier::Refused) => Err(ContractError::MeIdNotEligible {
            address: main.to_string(),
        }),
        Some(tier) => Ok(tier),
    }
}
