//! Independent review of contract version 2 on the contracts as deployed:
//! probes written from the code, each stating the rule it expects. A failing
//! test here is a finding.

use cosmwasm_std::Binary;
use tab_tests_integration::*;
use tab_types::book;
use tab_types::registry::{Change, ChangeTarget};

/// tab-book 0.6.0 makes a vault proposal wait at least the registry's
/// migrate delay, "so a vault never arrives sooner than a code upgrade
/// could", and tab-bond 0.4.0's migration drops a proposal still waiting for
/// exactly that reason. tab-book's migration keeps one: a proposal 0.5.0 made
/// (waiting only the longer of twice the bond's notice plus one second and
/// the timelock) while the upgrade was queued keeps its earlier `eta`, and
/// 0.6.0 accepts it before the migrate delay has passed since the proposal.
#[test]
fn a_book_vault_proposal_made_under_0_5_0_waits_the_migrate_delay_after_the_upgrade() {
    let mut world = World::deploy();
    let book = world.book.clone();
    let next_book = world.chain.app.store_code(book_contract());
    let id = world.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: book.to_string(),
            new_code_id: next_book,
            msg: Binary::from(b"{}".to_vec()),
        },
    );

    // While the upgrade waits, the book runs 0.5.0, and curation proposes a
    // vault under 0.5.0's wait.
    world.advance(TIMELOCK);
    let proposed_at = world.now();
    let old_wait = (2 * NOTICE + 1).max(TIMELOCK);
    assert!(
        old_wait < MIGRATE_DELAY,
        "the 0.5.0 wait is the shorter one"
    );
    let vault = world.account("a vault proposed under 0.5.0");
    {
        let curation = world.curation.clone();
        let mut storage = world.chain.app.contract_storage_mut(&book);
        let storage = storage.as_mut();
        // The config as 0.5.0 stored it, without the settings 0.6.0 adds.
        let raw = storage.get(tab_book::state::CONFIG.as_slice()).unwrap();
        let json = String::from_utf8(raw).unwrap();
        let old = json
            .replace(&format!(",\"cover_share_bps\":{COVER_SHARE_BPS}"), "")
            .replace(
                &format!(",\"lost_dispute_cooldown_secs\":{LOST_DISPUTE_COOLDOWN}"),
                "",
            );
        assert_ne!(old, json);
        storage.set(tab_book::state::CONFIG.as_slice(), old.as_bytes());
        tab_book::state::PENDING_VAULT
            .save(
                storage,
                &book::PendingVault {
                    vault: vault.clone(),
                    eta: proposed_at + old_wait,
                    proposed_by: curation,
                },
            )
            .unwrap();
        cw2::set_contract_version(storage, "tab-book", "0.5.0").unwrap();
    }

    // The upgrade lands after the migrate delay.
    world.advance(MIGRATE_DELAY - TIMELOCK);
    world.apply(id).unwrap();
    let info = cw2::query_contract_info(&world.chain.app.wrap(), book.to_string()).unwrap();
    assert_eq!(info.version, "0.6.0");

    // At the old eta, still short of the migrate delay since the proposal.
    let now = world.now();
    world.advance(proposed_at + old_wait - now);
    assert!(world.now() < proposed_at + MIGRATE_DELAY);
    let anyone = world.account("anyone");
    let accepted = world.book_exec(&anyone, &book::ExecuteMsg::AcceptVault {}, &[]);
    assert!(
        accepted.is_err(),
        "a vault arrived {} s after its proposal, under the migrate delay of {MIGRATE_DELAY} s",
        world.now() - proposed_at
    );
}
