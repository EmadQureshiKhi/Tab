//! Conversions and splits. Every result rounds against whoever asked:
//! shares and cash out round down, cash to a service rounds down, the Bond a
//! service must keep rounds up. Products are taken in 256 bits, so nothing
//! overflows before the final division.

use cosmwasm_std::{Decimal, StdError, StdResult, Uint128, Uint256};
use tab_types::vault::VaultParams;

fn narrow(value: Uint256) -> StdResult<Uint128> {
    Uint128::try_from(value).map_err(|_| StdError::generic_err("amount does not fit 128 bits"))
}

/// `a * b / c`, rounded down. `c` must be above zero.
pub fn mul_div_floor(a: Uint128, b: Uint128, c: Uint128) -> StdResult<Uint128> {
    if c.is_zero() {
        return Err(StdError::generic_err("division by zero"));
    }
    narrow(a.full_mul(b) / Uint256::from(c))
}

/// `a * b / c`, rounded up. `c` must be above zero.
pub fn mul_div_ceil(a: Uint128, b: Uint128, c: Uint128) -> StdResult<Uint128> {
    if c.is_zero() {
        return Err(StdError::generic_err("division by zero"));
    }
    let c = Uint256::from(c);
    let product = a.full_mul(b);
    let floor = product / c;
    if floor * c == product {
        narrow(floor)
    } else {
        narrow(floor + Uint256::one())
    }
}

/// `amount * bps / 10000`, rounded down.
pub fn bps_floor(amount: Uint128, bps: u16) -> StdResult<Uint128> {
    mul_div_floor(amount, Uint128::from(bps), Uint128::new(10_000))
}

/// `amount * bps / 10000`, rounded up.
pub fn bps_ceil(amount: Uint128, bps: u16) -> StdResult<Uint128> {
    mul_div_ceil(amount, Uint128::from(bps), Uint128::new(10_000))
}

/// The pool's side of a conversion: its assets and every share (in
/// balances, locked, or queued). Every share is fully backed, worth exactly
/// `assets / shares`, so the last lender can always be filled.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Price {
    pub assets: Uint128,
    pub shares: Uint128,
}

impl Price {
    pub fn new(total_assets: Uint128, total_shares: Uint128) -> Self {
        Price {
            assets: total_assets,
            shares: total_shares,
        }
    }

    /// Shares a deposit of `cash` buys, rounded down: one for one before the
    /// first share exists. Fails while shares exist and every asset is lost
    /// (they are worth nothing, and no price can be given).
    pub fn shares_for(&self, cash: Uint128) -> StdResult<Uint128> {
        if self.shares.is_zero() {
            return Ok(cash);
        }
        if self.assets.is_zero() {
            return Err(StdError::generic_err("the vault's assets are all lost"));
        }
        mul_div_floor(cash, self.shares, self.assets)
    }

    /// Cash `shares` are worth, rounded down.
    pub fn cash_for(&self, shares: Uint128) -> StdResult<Uint128> {
        if self.shares.is_zero() {
            return Ok(Uint128::zero());
        }
        mul_div_floor(shares, self.assets, self.shares)
    }

    pub fn decimal(&self) -> Decimal {
        if self.shares.is_zero() {
            Decimal::one()
        } else {
            Decimal::from_ratio(self.assets, self.shares)
        }
    }
}

/// What one advance of `face` pays and keeps.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Terms {
    /// `advance_bps` of face, rounded down.
    pub advance: Uint128,
    /// `discount_bps` of face, rounded up.
    pub discount: Uint128,
    /// Paid to the service now: `advance - discount`.
    pub paid: Uint128,
    /// Owed to the service later: `face - advance`.
    pub holdback: Uint128,
}

/// The terms of an advance of `face`, or `None` when it would pay nothing.
pub fn terms(face: Uint128, params: &VaultParams) -> StdResult<Option<Terms>> {
    let advance = bps_floor(face, params.advance_bps)?;
    let discount = bps_ceil(face, params.discount_bps)?;
    if advance <= discount {
        return Ok(None);
    }
    Ok(Some(Terms {
        advance,
        discount,
        paid: advance - discount,
        holdback: face - advance,
    }))
}

/// How an amount `part` of a position's face divides into principal,
/// discount and holdback. `principal + discount + holdback == part`.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Split {
    pub principal: Uint128,
    pub discount: Uint128,
    pub holdback: Uint128,
}

/// Splits `part` (at most `face`) of a position with `face = principal +
/// discount + holdback` in proportion. Principal rounds up and discount down,
/// and holdback takes the rest, so rounding favours the lenders over the
/// service; the whole face splits exactly, so the last part always clears
/// the position. Proof that holdback stays within `0..=holdback` for a part
/// below face: `p = ceil(P*x/F) < P*x/F + 1` and `d = floor(D*x/F) > D*x/F - 1`
/// give `x - p - d` strictly between `H*x/F - 1` and `H*x/F + 1`, hence in
/// `0..=H` as an integer.
pub fn split(
    part: Uint128,
    face: Uint128,
    principal: Uint128,
    discount: Uint128,
    holdback: Uint128,
) -> StdResult<Split> {
    if part >= face {
        return Ok(Split {
            principal,
            discount,
            holdback,
        });
    }
    let p = mul_div_ceil(principal, part, face)?.min(principal);
    let d = mul_div_floor(discount, part, face)?.min(discount);
    let h = part
        .checked_sub(p)
        .and_then(|rest| rest.checked_sub(d))
        .map_err(|_| StdError::generic_err("split out of range"))?
        .min(holdback);
    Ok(Split {
        principal: p,
        discount: d,
        holdback: h,
    })
}

/// The Bond a service must keep free so its exposure stays within cover:
/// `exposure * 10000 / bond_cover_bps`, rounded up.
pub fn required_bond(exposure: Uint128, bond_cover_bps: u16) -> StdResult<Uint128> {
    if exposure.is_zero() {
        return Ok(Uint128::zero());
    }
    mul_div_ceil(
        exposure,
        Uint128::new(10_000),
        Uint128::from(bond_cover_bps),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params() -> VaultParams {
        VaultParams {
            advance_bps: 8_000,
            discount_bps: 150,
            bond_cover_bps: 9_500,
            did_cap_bps: 500,
            treasury_share_bps: 1_000,
            write_down_windows: 3,
            min_hold_secs: 0,
        }
    }

    #[test]
    fn mul_div_rounds_both_ways() {
        let (a, b, c) = (Uint128::new(10), Uint128::new(3), Uint128::new(4));
        assert_eq!(mul_div_floor(a, b, c).unwrap(), Uint128::new(7));
        assert_eq!(mul_div_ceil(a, b, c).unwrap(), Uint128::new(8));
        assert_eq!(
            mul_div_ceil(Uint128::new(8), b, c).unwrap(),
            Uint128::new(6)
        );
        assert!(mul_div_floor(a, b, Uint128::zero()).is_err());
        // A product beyond 128 bits still divides.
        let big = Uint128::MAX;
        assert_eq!(mul_div_floor(big, big, big).unwrap(), big);
    }

    #[test]
    fn advance_terms_round_against_the_service() {
        // 1 MEC of face: 0.8 MEC advanced, 0.015 discount, 0.785 paid, 0.2 held back.
        let t = terms(Uint128::new(100_000_000), &params())
            .unwrap()
            .unwrap();
        assert_eq!(t.advance, Uint128::new(80_000_000));
        assert_eq!(t.discount, Uint128::new(1_500_000));
        assert_eq!(t.paid, Uint128::new(78_500_000));
        assert_eq!(t.holdback, Uint128::new(20_000_000));
        // 101 units: advance 80 (down from 80.8), discount 2 (up from 1.515).
        let t = terms(Uint128::new(101), &params()).unwrap().unwrap();
        assert_eq!(
            (t.advance, t.discount, t.paid, t.holdback),
            (80u128.into(), 2u128.into(), 78u128.into(), 21u128.into())
        );
        // Too small to pay anything.
        assert_eq!(terms(Uint128::new(1), &params()).unwrap(), None);
    }

    #[test]
    fn splits_add_up_and_never_leave_range() {
        let (p, d, h) = (Uint128::new(785), Uint128::new(15), Uint128::new(200));
        let face = p + d + h;
        for part in 0..=1_000u128 {
            let s = split(Uint128::new(part), face, p, d, h).unwrap();
            assert_eq!(s.principal + s.discount + s.holdback, Uint128::new(part));
            assert!(s.principal <= p && s.discount <= d && s.holdback <= h);
        }
        // Odd shapes.
        let s = split(
            Uint128::new(1),
            Uint128::new(3),
            Uint128::new(2),
            Uint128::zero(),
            Uint128::new(1),
        )
        .unwrap();
        assert_eq!(s.principal + s.holdback, Uint128::new(1));
    }

    #[test]
    fn the_first_deposit_is_one_to_one_and_conversions_round_down() {
        let p = Price::new(Uint128::zero(), Uint128::zero());
        assert_eq!(p.shares_for(Uint128::new(9)).unwrap(), Uint128::new(9));
        assert_eq!(p.decimal(), Decimal::one());
        // 1.001 per share: 7 units buy 6 shares, 7 shares pay 7.
        let p = Price::new(Uint128::new(1_001_000), Uint128::new(1_000_000));
        assert_eq!(p.shares_for(Uint128::new(7)).unwrap(), Uint128::new(6));
        assert_eq!(p.cash_for(Uint128::new(7)).unwrap(), Uint128::new(7));
        assert_eq!(
            p.cash_for(Uint128::new(1_000)).unwrap(),
            Uint128::new(1_001)
        );
        // Every asset lost: no price for a deposit, shares worth nothing.
        let p = Price::new(Uint128::zero(), Uint128::new(5));
        assert!(p.shares_for(Uint128::new(7)).is_err());
        assert_eq!(p.cash_for(Uint128::new(5)).unwrap(), Uint128::zero());
    }

    #[test]
    fn required_bond_rounds_up() {
        assert_eq!(
            required_bond(Uint128::zero(), 9_500).unwrap(),
            Uint128::zero()
        );
        assert_eq!(
            required_bond(Uint128::new(95), 9_500).unwrap(),
            Uint128::new(100)
        );
        assert_eq!(
            required_bond(Uint128::new(96), 9_500).unwrap(),
            Uint128::new(102)
        );
    }
}
