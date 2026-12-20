//! Why `record_deliveries` refused one item.
//!
//! A refused item is skipped with a `tab_delivery_rejected` event carrying its
//! index and code, and the rest of the batch still applies. Numbers are stable:
//! never renumber or reuse one; add new codes at the end.
//!
//! tab-book checks an item in ascending code order and reports the first
//! failure, so the same item always gets the same code.
//! The order follows the roles: the agent, its owner and the person; the
//! service and its price; the claim; caps, authorisation and limit; and two
//! input checks at the end, which in practice are caught earlier by the price
//! lookup (an unaccepted denom has no price) but stay distinct for clarity.
//! Codes added later (a paused service) come after those, in number order,
//! except one: 24 (an owner's ME ID could not be read) is checked where the ME
//! ID is read, after 4 and before 5, because 5 to 23 need that read.

use std::fmt;

/// One refusal reason. Serialised in events as its number (`code`) and name (`reason`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u16)]
pub enum RejectCode {
    /// No agent is registered at this address.
    AgentUnknown = 1,
    /// The agent was revoked by its owner, and the claim was not issued
    /// before the revocation (claims issued before it are recorded while fresh).
    AgentRevoked = 2,
    /// The agent's expiry has passed.
    AgentExpired = 3,
    /// The agent's owner is frozen, and the claim was not issued before the
    /// freeze (claims issued before it are recorded while fresh).
    OwnerFrozen = 4,
    /// The owner's main address has no ME ID any more (code 111 on the live read).
    OwnerNoMeId = 5,
    /// The owner's ME ID is not active, or its KYC level reads as 0.
    OwnerInactive = 6,
    /// The person has an unsettled delinquent delivery, which blocks every agent they run.
    PersonDelinquent = 7,
    /// The registry has no such service.
    ServiceUnknown = 8,
    /// The registry has no price for this tool in this denom.
    PriceUnknown = 9,
    /// The registry price differs from the price the agent signed (`expected_unit_price`).
    PriceChangedMidCall = 10,
    /// `issued_at` is older than the claim max age (300 s).
    ClaimStale = 11,
    /// `issued_at` is further ahead of block time than `CLAIM_MAX_FUTURE_SECS`.
    ClaimFromFuture = 12,
    /// The nonce is not above the last nonce used by this agent with this service.
    NonceNotIncreasing = 13,
    /// The claim names a delegate key that is unknown, revoked or expired for this agent.
    DelegateUnknownOrExpired = 14,
    /// The signature does not verify against the agent's or the delegate's
    /// key, or the item's request hash is not 32 bytes.
    SignatureInvalid = 15,
    /// The owner's cap for this agent and denom has no room for the amount.
    CapExceeded = 16,
    /// The agent never authorised this service and denom, or the service is
    /// no longer among the person's counterparties in it.
    AuthorisationMissing = 17,
    /// The agent's authorisation for this service and denom has expired.
    AuthorisationExpired = 18,
    /// The agent's authorisation for this service and denom has no room for the amount.
    AuthorisationExceeded = 19,
    /// After prepaid credit, the shortfall plus the person's open total in this denom
    /// does not fit their credit limit (also used when the amount does not fit in 128 bits).
    LimitExceeded = 20,
    /// `units` is zero.
    ZeroUnits = 21,
    /// The service does not accept this denom (no collection address for it).
    DenomNotAccepted = 22,
    /// Curation paused the service in the registry: it records no new
    /// deliveries (nor authorisations or prepaid calls), while settling and
    /// disputes still work.
    ServicePaused = 23,
    /// The owner's ME ID could not be read for this item: the chain answered
    /// with an error other than "not found", or with a record that cannot be
    /// read exactly. Nothing is recorded or charged and the nonce stays
    /// unused, so the service may send the item again while the claim is
    /// fresh; the rest of the batch still applies. (A read that cannot run
    /// at all, a system error, still fails the whole message.) Checked after
    /// 4 and before 5.
    OwnerMeIdUnreadable = 24,
}

impl RejectCode {
    /// Every code, in number order (the check order but for 24, see above).
    pub const ALL: [RejectCode; 24] = [
        RejectCode::AgentUnknown,
        RejectCode::AgentRevoked,
        RejectCode::AgentExpired,
        RejectCode::OwnerFrozen,
        RejectCode::OwnerNoMeId,
        RejectCode::OwnerInactive,
        RejectCode::PersonDelinquent,
        RejectCode::ServiceUnknown,
        RejectCode::PriceUnknown,
        RejectCode::PriceChangedMidCall,
        RejectCode::ClaimStale,
        RejectCode::ClaimFromFuture,
        RejectCode::NonceNotIncreasing,
        RejectCode::DelegateUnknownOrExpired,
        RejectCode::SignatureInvalid,
        RejectCode::CapExceeded,
        RejectCode::AuthorisationMissing,
        RejectCode::AuthorisationExpired,
        RejectCode::AuthorisationExceeded,
        RejectCode::LimitExceeded,
        RejectCode::ZeroUnits,
        RejectCode::DenomNotAccepted,
        RejectCode::ServicePaused,
        RejectCode::OwnerMeIdUnreadable,
    ];

    /// The stable number.
    pub fn as_u16(self) -> u16 {
        self as u16
    }

    /// The code with this number, if any.
    pub fn from_u16(n: u16) -> Option<RejectCode> {
        Self::ALL.iter().copied().find(|c| c.as_u16() == n)
    }

    /// The stable snake_case name, used as the `reason` attribute and in the TypeScript SDK.
    pub fn name(self) -> &'static str {
        match self {
            RejectCode::AgentUnknown => "agent_unknown",
            RejectCode::AgentRevoked => "agent_revoked",
            RejectCode::AgentExpired => "agent_expired",
            RejectCode::OwnerFrozen => "owner_frozen",
            RejectCode::OwnerNoMeId => "owner_no_me_id",
            RejectCode::OwnerInactive => "owner_inactive",
            RejectCode::PersonDelinquent => "person_delinquent",
            RejectCode::ServiceUnknown => "service_unknown",
            RejectCode::PriceUnknown => "price_unknown",
            RejectCode::PriceChangedMidCall => "price_changed_mid_call",
            RejectCode::ClaimStale => "claim_stale",
            RejectCode::ClaimFromFuture => "claim_from_future",
            RejectCode::NonceNotIncreasing => "nonce_not_increasing",
            RejectCode::DelegateUnknownOrExpired => "delegate_unknown_or_expired",
            RejectCode::SignatureInvalid => "signature_invalid",
            RejectCode::CapExceeded => "cap_exceeded",
            RejectCode::AuthorisationMissing => "authorisation_missing",
            RejectCode::AuthorisationExpired => "authorisation_expired",
            RejectCode::AuthorisationExceeded => "authorisation_exceeded",
            RejectCode::LimitExceeded => "limit_exceeded",
            RejectCode::ZeroUnits => "zero_units",
            RejectCode::DenomNotAccepted => "denom_not_accepted",
            RejectCode::ServicePaused => "service_paused",
            RejectCode::OwnerMeIdUnreadable => "owner_me_id_unreadable",
        }
    }
}

impl fmt::Display for RejectCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.name(), self.as_u16())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_dense_and_stable() {
        for (i, code) in RejectCode::ALL.iter().enumerate() {
            assert_eq!(code.as_u16() as usize, i + 1, "{code}");
            assert_eq!(RejectCode::from_u16(code.as_u16()), Some(*code));
        }
        assert_eq!(RejectCode::from_u16(0), None);
        assert_eq!(RejectCode::from_u16(25), None);
        // Pinned, so a renumbering fails loudly.
        assert_eq!(RejectCode::PriceChangedMidCall.as_u16(), 10);
        assert_eq!(RejectCode::SignatureInvalid.as_u16(), 15);
        assert_eq!(RejectCode::LimitExceeded.as_u16(), 20);
        assert_eq!(RejectCode::DenomNotAccepted.as_u16(), 22);
        assert_eq!(RejectCode::ServicePaused.as_u16(), 23);
        assert_eq!(RejectCode::OwnerMeIdUnreadable.as_u16(), 24);
    }

    #[test]
    fn names_are_unique_snake_case() {
        let mut names: Vec<&str> = RejectCode::ALL.iter().map(|c| c.name()).collect();
        assert!(names
            .iter()
            .all(|n| n.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')));
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), RejectCode::ALL.len());
        assert_eq!(RejectCode::CapExceeded.to_string(), "cap_exceeded (16)");
    }
}
