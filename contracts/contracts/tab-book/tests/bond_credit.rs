//! What the book reads of a Bond: the bond's `credit` (the free Bond, plus a
//! requested withdrawal during the bond's credit grace), or `free` from a
//! bond before 0.4.0, which answers no `credit`. The limit at delivery, the
//! Bond cap and the `bonded` flag of a settlement all read the same value.

mod common;

use common::*;
use tab_testing::UMEC;
use tab_types::codes::RejectCode;

fn code(reject: RejectCode) -> u16 {
    reject as u16
}

#[test]
fn the_limit_counts_the_bonds_credit_over_its_free_bond() {
    let (mut t, a) = Book::ready();
    // A withdrawal requested in full: nothing free, all of it still credit.
    t.set_free(SERVICE, UMEC, 0);
    t.set_credit(SERVICE, UMEC, Some(10_000_000));
    // 95% of the 0.1 MEC that counts is 95 calls.
    let item = t.item(&a, SERVICE, 96, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    let item = t.item(&a, SERVICE, 95, PRICE, 2);
    assert_eq!(t.record_code(item), 0);
    assert_eq!(t.headroom(DID_TWO).limit.u128(), 95 * PRICE);
    // The grace ends: the bond answers its free Bond as the credit too.
    t.set_credit(SERVICE, UMEC, Some(0));
    let item = t.item(&a, SERVICE, 1, PRICE, 3);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
}

#[test]
fn a_bond_without_credit_is_read_as_its_free_bond() {
    let (mut t, a) = Book::ready();
    t.set_free(SERVICE, UMEC, 10_000_000);
    t.set_credit(SERVICE, UMEC, None);
    let item = t.item(&a, SERVICE, 96, PRICE, 1);
    assert_eq!(t.record_code(item), code(RejectCode::LimitExceeded));
    let item = t.item(&a, SERVICE, 95, PRICE, 2);
    assert_eq!(t.record_code(item), 0);
}

/// A settlement during the grace still counts as bonded: the Bond that
/// counts toward credit is what the minimum Bond is measured against.
#[test]
fn a_settlement_is_bonded_on_the_bonds_credit() {
    let (mut t, a) = Book::ready();
    let owner = t.owner_two();
    t.deliver_ok(&a, SERVICE, 1);
    t.deliver_ok(&a, SERVICE, 1);
    t.advance(5);
    t.set_free(SERVICE, UMEC, 0);
    t.set_credit(SERVICE, UMEC, Some(MIN_BOND));
    t.settle(&owner, DID_TWO, SERVICE, 1, PRICE);
    t.set_credit(SERVICE, UMEC, Some(0));
    t.settle(&owner, DID_TWO, SERVICE, 2, PRICE);
    let history = t.history(DID_TWO);
    assert!(history.records[0].record.bonded);
    assert!(!history.records[1].record.bonded);
}
