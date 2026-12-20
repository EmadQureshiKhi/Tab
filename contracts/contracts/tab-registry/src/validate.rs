//! Validation shared by registration, queueing and applying a change, so a
//! change is checked by exactly the rules a registration is.

use std::collections::BTreeSet;

use cosmwasm_std::{Addr, Api, Deps};
use tab_types::accounts::is_blocked_module_account;
use tab_types::common::{is_valid_denom, is_valid_tool};
use tab_types::registry::{
    Collection, CollectionInfo, Price, PriceUpdate, MAX_COLLECTIONS, MAX_MIGRATE_DELAY_SECS,
    MAX_PRICES_PER_MESSAGE, MAX_TIMELOCK_SECS, SETTLEMENT_WINDOW_CEILING_SECS,
};

use crate::error::ContractError;

/// A valid, normalised address, or `InvalidAddress` naming the field.
pub fn addr(api: &dyn Api, field: &str, address: &str) -> Result<Addr, ContractError> {
    api.addr_validate(address)
        .map_err(|_| ContractError::InvalidAddress {
            field: field.to_string(),
            address: address.to_string(),
        })
}

/// A valid address that is a contract, or `NotAContract` naming the field.
pub fn contract(deps: Deps, field: &str, address: &str) -> Result<Addr, ContractError> {
    let address = addr(deps.api, field, address)?;
    if deps.querier.query_wasm_contract_info(&address).is_err() {
        return Err(ContractError::NotAContract {
            field: field.to_string(),
            address: address.into_string(),
        });
    }
    Ok(address)
}

/// 1 to 8 collections with distinct valid denoms and valid addresses the bank
/// will pay, none of them in `forbidden` (the registry and the Tab contracts);
/// returned sorted by denom.
pub fn collections(
    api: &dyn Api,
    collections: &[Collection],
    forbidden: &[Addr],
) -> Result<Vec<CollectionInfo>, ContractError> {
    if collections.is_empty() || collections.len() > MAX_COLLECTIONS {
        return Err(ContractError::CollectionCount {
            got: collections.len(),
            max: MAX_COLLECTIONS,
        });
    }
    let mut out = Vec::with_capacity(collections.len());
    for collection in collections {
        if !is_valid_denom(&collection.denom) {
            return Err(ContractError::InvalidDenom {
                denom: collection.denom.clone(),
            });
        }
        let address = addr(api, "collection", &collection.address)?;
        if is_blocked_module_account(api, address.as_str()) {
            return Err(ContractError::BlockedCollection {
                address: address.into_string(),
            });
        }
        if forbidden.contains(&address) {
            return Err(ContractError::CollectionIsTabContract {
                address: address.into_string(),
            });
        }
        out.push(CollectionInfo {
            denom: collection.denom.clone(),
            address,
        });
    }
    out.sort_by(|a, b| a.denom.cmp(&b.denom));
    if let Some(pair) = out.windows(2).find(|pair| pair[0].denom == pair[1].denom) {
        return Err(ContractError::DuplicateDenom {
            denom: pair[0].denom.clone(),
        });
    }
    Ok(out)
}

/// `0 < dispute <= settlement <= max`.
pub fn windows(settlement: u64, dispute: u64, max: u64) -> Result<(), ContractError> {
    if dispute == 0 || dispute > settlement || settlement > max {
        return Err(ContractError::InvalidWindows {
            settlement,
            dispute,
            max,
        });
    }
    Ok(())
}

/// 1 to `MAX_TIMELOCK_SECS`.
pub fn timelock(secs: u64) -> Result<(), ContractError> {
    if secs == 0 || secs > MAX_TIMELOCK_SECS {
        return Err(ContractError::InvalidTimelock {
            got: secs,
            max: MAX_TIMELOCK_SECS,
        });
    }
    Ok(())
}

/// A timelock floor from 1 to the timelock it is set with.
pub fn min_timelock(floor: u64, timelock: u64) -> Result<(), ContractError> {
    if floor == 0 || floor > timelock {
        return Err(ContractError::InvalidMinTimelock {
            got: floor,
            timelock,
        });
    }
    Ok(())
}

/// A new timelock: 1 to `MAX_TIMELOCK_SECS`, and never below the floor.
pub fn timelock_change(secs: u64, floor: u64) -> Result<(), ContractError> {
    timelock(secs)?;
    if secs < floor {
        return Err(ContractError::TimelockBelowFloor {
            got: secs,
            min: floor,
        });
    }
    Ok(())
}

/// 1 to `MAX_MIGRATE_DELAY_SECS`.
pub fn migrate_delay(secs: u64) -> Result<(), ContractError> {
    if secs == 0 || secs > MAX_MIGRATE_DELAY_SECS {
        return Err(ContractError::InvalidMigrateDelay {
            got: secs,
            max: MAX_MIGRATE_DELAY_SECS,
        });
    }
    Ok(())
}

/// 1 to `SETTLEMENT_WINDOW_CEILING_SECS`.
pub fn max_settlement_window(secs: u64) -> Result<(), ContractError> {
    if secs == 0 || secs > SETTLEMENT_WINDOW_CEILING_SECS {
        return Err(ContractError::InvalidMaxSettlementWindow {
            got: secs,
            max: SETTLEMENT_WINDOW_CEILING_SECS,
        });
    }
    Ok(())
}

fn accepts(collections: &[CollectionInfo], denom: &str) -> bool {
    collections.iter().any(|c| c.denom == denom)
}

/// Checks one price entry's tool, denom and uniqueness, and, when it sets a
/// price, that the price is above zero in an accepted denom.
fn entry<'a>(
    seen: &mut BTreeSet<(&'a str, &'a str)>,
    collections: &[CollectionInfo],
    tool: &'a str,
    denom: &'a str,
    unit_price: Option<cosmwasm_std::Uint128>,
) -> Result<(), ContractError> {
    if !is_valid_tool(tool) {
        return Err(ContractError::InvalidTool {
            tool: tool.to_string(),
        });
    }
    if !is_valid_denom(denom) {
        return Err(ContractError::InvalidDenom {
            denom: denom.to_string(),
        });
    }
    if !seen.insert((tool, denom)) {
        return Err(ContractError::DuplicatePrice {
            tool: tool.to_string(),
            denom: denom.to_string(),
        });
    }
    if let Some(price) = unit_price {
        if price.is_zero() {
            return Err(ContractError::ZeroPrice {
                tool: tool.to_string(),
                denom: denom.to_string(),
            });
        }
        if !accepts(collections, denom) {
            return Err(ContractError::DenomNotAccepted {
                denom: denom.to_string(),
            });
        }
    }
    Ok(())
}

/// The price list of a registration: 0 to 64 entries, distinct (tool, denom),
/// each above zero in an accepted denom.
pub fn prices(prices: &[Price], collections: &[CollectionInfo]) -> Result<(), ContractError> {
    if prices.len() > MAX_PRICES_PER_MESSAGE {
        return Err(ContractError::TooManyPrices {
            got: prices.len(),
            max: MAX_PRICES_PER_MESSAGE,
        });
    }
    let mut seen = BTreeSet::new();
    for price in prices {
        entry(
            &mut seen,
            collections,
            &price.tool,
            &price.denom,
            Some(price.unit_price),
        )?;
    }
    Ok(())
}

/// A `set_prices` change: 1 to 64 entries, distinct (tool, denom); a price that
/// is set must be above zero in an accepted denom.
pub fn price_updates(
    updates: &[PriceUpdate],
    collections: &[CollectionInfo],
) -> Result<(), ContractError> {
    if updates.is_empty() {
        return Err(ContractError::NoPrices);
    }
    if updates.len() > MAX_PRICES_PER_MESSAGE {
        return Err(ContractError::TooManyPrices {
            got: updates.len(),
            max: MAX_PRICES_PER_MESSAGE,
        });
    }
    let mut seen = BTreeSet::new();
    for update in updates {
        entry(
            &mut seen,
            collections,
            &update.tool,
            &update.denom,
            update.unit_price,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::MockApi;
    use cosmwasm_std::Uint128;

    use super::*;

    fn umec() -> Vec<CollectionInfo> {
        vec![CollectionInfo {
            denom: "umec".into(),
            address: Addr::unchecked("me1collect"),
        }]
    }

    #[test]
    fn window_bounds() {
        assert!(windows(300, 240, 300).is_ok());
        assert!(windows(300, 300, 300).is_ok());
        assert!(windows(1, 1, 1).is_ok());
        assert!(windows(300, 0, 300).is_err());
        assert!(windows(300, 301, 400).is_err());
        assert!(windows(301, 240, 300).is_err());
    }

    #[test]
    fn timelock_floor_bounds() {
        assert!(min_timelock(1, 1).is_ok() && min_timelock(60, 120).is_ok());
        assert!(min_timelock(120, 120).is_ok());
        assert_eq!(
            min_timelock(0, 120),
            Err(ContractError::InvalidMinTimelock {
                got: 0,
                timelock: 120
            })
        );
        assert_eq!(
            min_timelock(121, 120),
            Err(ContractError::InvalidMinTimelock {
                got: 121,
                timelock: 120
            })
        );
        assert!(timelock_change(60, 60).is_ok() && timelock_change(MAX_TIMELOCK_SECS, 60).is_ok());
        assert_eq!(
            timelock_change(59, 60),
            Err(ContractError::TimelockBelowFloor { got: 59, min: 60 })
        );
        assert!(matches!(
            timelock_change(MAX_TIMELOCK_SECS + 1, 60),
            Err(ContractError::InvalidTimelock { .. })
        ));
    }

    #[test]
    fn timelock_and_ceiling_bounds() {
        assert!(timelock(1).is_ok() && timelock(MAX_TIMELOCK_SECS).is_ok());
        assert!(timelock(0).is_err() && timelock(MAX_TIMELOCK_SECS + 1).is_err());
        assert!(max_settlement_window(SETTLEMENT_WINDOW_CEILING_SECS).is_ok());
        assert!(max_settlement_window(0).is_err());
        assert!(max_settlement_window(SETTLEMENT_WINDOW_CEILING_SECS + 1).is_err());
    }

    #[test]
    fn removals_need_no_accepted_denom_but_sets_do() {
        let remove = PriceUpdate {
            tool: "search".into(),
            denom: "uusdt".into(),
            unit_price: None,
        };
        assert_eq!(price_updates(&[remove.clone()], &umec()), Ok(()));
        let set = PriceUpdate {
            unit_price: Some(Uint128::new(5)),
            ..remove
        };
        assert_eq!(
            price_updates(&[set], &umec()),
            Err(ContractError::DenomNotAccepted {
                denom: "uusdt".into()
            })
        );
    }

    #[test]
    fn a_set_and_a_removal_of_one_pair_is_a_duplicate() {
        let updates = [
            PriceUpdate {
                tool: "search".into(),
                denom: "umec".into(),
                unit_price: Some(Uint128::new(5)),
            },
            PriceUpdate {
                tool: "search".into(),
                denom: "umec".into(),
                unit_price: None,
            },
        ];
        assert_eq!(
            price_updates(&updates, &umec()),
            Err(ContractError::DuplicatePrice {
                tool: "search".into(),
                denom: "umec".into()
            })
        );
    }

    #[test]
    fn collections_sort_by_denom() {
        let api = MockApi::default().with_prefix("me");
        let a = api.addr_make("a").into_string();
        let b = api.addr_make("b").into_string();
        let out = collections(
            &api,
            &[
                Collection {
                    denom: "uusdt".into(),
                    address: a,
                },
                Collection {
                    denom: "umec".into(),
                    address: b.clone(),
                },
            ],
            &[],
        )
        .unwrap();
        assert_eq!(
            out.iter().map(|c| c.denom.as_str()).collect::<Vec<_>>(),
            ["umec", "uusdt"]
        );
        let forbidden = [Addr::unchecked(b.clone())];
        assert_eq!(
            collections(
                &api,
                &[Collection {
                    denom: "umec".into(),
                    address: b.clone(),
                }],
                &forbidden,
            ),
            Err(ContractError::CollectionIsTabContract { address: b })
        );
    }
}
