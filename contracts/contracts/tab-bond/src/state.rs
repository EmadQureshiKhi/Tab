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
    /// How long a requested withdrawal keeps counting toward credit (0.4.0;
    /// absent before, and set by the migration to 0.4.0).
    #[serde(default)]
    pub credit_grace_secs: u64,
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

    /// When the pending amount stops counting toward credit: `grace_secs`
    /// after the request that started its notice. That request was at
    /// `notice_ends - notice_secs`: every request sets `notice_ends` to its
    /// own time plus the notice, which never changes. Before `notice_ends`
    /// whenever `grace_secs < notice_secs`; `None` when nothing is pending.
    pub fn credit_ends(&self, notice_secs: u64, grace_secs: u64) -> Option<u64> {
        self.notice_ends
            .map(|ends| ends.saturating_sub(notice_secs).saturating_add(grace_secs))
    }

    /// What counts toward credit at `now`: the free Bond, plus the pending
    /// amount until [`Position::credit_ends`].
    pub fn credit(
        &self,
        now: u64,
        notice_secs: u64,
        grace_secs: u64,
    ) -> Result<Uint128, OverflowError> {
        let free = self.free()?;
        match self.credit_ends(notice_secs, grace_secs) {
            Some(ends) if now < ends => free.checked_add(self.pending),
            _ => Ok(free),
        }
    }

    pub fn to_response(
        &self,
        denom: &str,
        notice_secs: u64,
        grace_secs: u64,
    ) -> Result<BondPosition, OverflowError> {
        Ok(BondPosition {
            denom: denom.to_string(),
            staked: self.staked,
            withdrawn: self.withdrawn,
            taken: self.taken,
            pending: self.pending,
            notice_ends: self.notice_ends,
            credit_ends: self.credit_ends(notice_secs, grace_secs),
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
        p.notice_ends = Some(842);
        let r = p.to_response("umec", 840, 300).unwrap();
        assert_eq!(
            (
                r.denom.as_str(),
                r.staked.u128(),
                r.withdrawn.u128(),
                r.taken.u128(),
                r.pending.u128(),
                r.notice_ends,
                r.credit_ends,
                r.free.u128()
            ),
            ("umec", 10, 1, 2, 3, Some(842), Some(302), 4)
        );
        assert_eq!(position(10, 0, 0, 0).credit_ends(840, 300), None);
    }

    /// A request at 2 with an 840 s notice and a 300 s grace: the pending
    /// amount counts toward credit until 302 and can be withdrawn from 842.
    #[test]
    fn pending_counts_toward_credit_until_the_grace_ends() {
        let mut p = position(1_000, 0, 0, 400);
        p.notice_ends = Some(842);
        assert_eq!(p.credit(2, 840, 300), Ok(Uint128::new(1_000)));
        assert_eq!(p.credit(301, 840, 300), Ok(Uint128::new(1_000)));
        assert_eq!(p.credit(302, 840, 300), Ok(Uint128::new(600)));
        assert_eq!(p.credit(842, 840, 300), Ok(Uint128::new(600)));
        // No grace: the request cuts credit at once, as before 0.4.0.
        assert_eq!(p.credit(2, 840, 0), Ok(Uint128::new(600)));
        // Nothing pending: credit is the free Bond.
        assert_eq!(
            position(1_000, 0, 0, 0).credit(2, 840, 300),
            Ok(Uint128::new(1_000))
        );
        // A broken position still fails instead of wrapping.
        assert!(position(100, 60, 30, 11).credit(2, 840, 300).is_err());
    }
}
