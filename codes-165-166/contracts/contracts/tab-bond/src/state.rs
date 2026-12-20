use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Addr, OverflowError, Uint128};
use cw_storage_plus::{Item, Map};
use tab_types::bond::{BondPosition, VaultProposal, VaultRemoval};

/// No curation here: the bond reads the registry's current curation live.
#[cw_serde]
pub struct Config {
    pub registry: Addr,
    pub vault: Option<Addr>,
    pub proposed_vault: Option<VaultProposal>,
    pub notice_secs: u64,
    /// Vaults curation replaced that may still have cash out (0.3.0; absent
    /// before, meaning none): the bond keeps their requirement and lets them
    /// take until `release_vaults` finds them empty. At most `MAX_RETIRING`.
    #[serde(default)]
    pub retiring: Vec<Addr>,
    /// A retiring vault curation proposed to remove (0.3.0; absent before).
    #[serde(default)]
    pub proposed_removal: Option<VaultRemoval>,
}

/// One service's Bond in one denom. `staked`, `withdrawn` and `taken` only
/// grow; `pending` moves between free and withdrawn.
#[cw_serde]
#[derive(Default)]
pub struct Position {
    pub staked: Uint128,
    pub withdrawn: Uint128,
    pub taken: Uint128,
    pub pending: Uint128,
    /// When `pending` may be withdrawn; `None` exactly when nothing is pending.
    pub notice_ends: Option<u64>,
}

impl Position {
    /// `staked - withdrawn - taken - pending`. Every write keeps it from
    /// underflowing; an underflow here is a bug and fails the call.
    pub fn free(&self) -> Result<Uint128, OverflowError> {
        self.staked
            .checked_sub(self.withdrawn)?
            .checked_sub(self.taken)?
            .checked_sub(self.pending)
    }

    pub fn to_response(&self, denom: &str) -> Result<BondPosition, OverflowError> {
        Ok(BondPosition {
            denom: denom.to_string(),
            staked: self.staked,
            withdrawn: self.withdrawn,
            taken: self.taken,
            pending: self.pending,
            notice_ends: self.notice_ends,
            free: self.free()?,
        })
    }
}

pub const CONFIG: Item<Config> = Item::new("config");
/// (service id, denom) to position.
pub const BONDS: Map<(&str, &str), Position> = Map::new("bonds");

#[cfg(test)]
mod tests {
    use super::*;

    fn position(staked: u128, withdrawn: u128, taken: u128, pending: u128) -> Position {
        Position {
            staked: Uint128::new(staked),
            withdrawn: Uint128::new(withdrawn),
            taken: Uint128::new(taken),
            pending: Uint128::new(pending),
            notice_ends: None,
        }
    }

    #[test]
    fn free_subtracts_everything_that_left_or_is_leaving() {
        assert_eq!(position(1_000, 300, 200, 100).free(), Ok(Uint128::new(400)));
        assert_eq!(position(1_000, 300, 200, 500).free(), Ok(Uint128::zero()));
        assert_eq!(Position::default().free(), Ok(Uint128::zero()));
        assert_eq!(
            position(u128::MAX, 0, 0, 0).free(),
            Ok(Uint128::new(u128::MAX))
        );
    }

    #[test]
    fn a_broken_position_fails_instead_of_wrapping() {
        assert!(position(100, 60, 30, 11).free().is_err());
        assert!(position(0, 1, 0, 0).free().is_err());
    }

    #[test]
    fn response_carries_every_field() {
        let mut p = position(10, 1, 2, 3);
        p.notice_ends = Some(42);
        let r = p.to_response("umec").unwrap();
        assert_eq!(
            (
                r.denom.as_str(),
                r.staked.u128(),
                r.withdrawn.u128(),
                r.taken.u128(),
                r.pending.u128(),
                r.notice_ends,
                r.free.u128()
            ),
            ("umec", 10, 1, 2, 3, Some(42), 4)
        );
    }
}
