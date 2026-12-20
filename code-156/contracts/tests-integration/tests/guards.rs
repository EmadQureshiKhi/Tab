//! Paying and getting money back always work: across a lapsed ME ID, a frozen
//! owner and a service curation paused through the timelock.

use tab_testing::{MEC, UMEC};
use tab_tests_integration::*;
use tab_types::book::ExecuteMsg;
use tab_types::registry::{Change, ChangeTarget};

#[test]
fn settling_works_when_the_id_lapses_the_owner_freezes_or_curation_pauses_the_service() {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let a = agent("guard agent");
    world.add_agent(&owner, DID_A, &a, 10 * MEC);
    world.authorise(&a, SERVICE_A, 10 * MEC);
    world.authorise(&a, SERVICE_B, 10 * MEC);
    world.deliver_ok(&a, SERVICE_A, 2);
    world.deliver_ok(&a, SERVICE_B, 2);

    // The owner's ME ID lapses: new charges stop, settling still works.
    world.chain.dids.deactivate(&owner);
    assert_eq!(world.deliver(&a, SERVICE_A, 1), 6, "owner_inactive");
    world.settle_all(&owner, DID_A, SERVICE_A);
    world
        .chain
        .dids
        .update(&owner, |r| r.status = "DID_STATUS_ACTIVE".into());

    // A frozen owner: every agent stops, anyone may still settle.
    world.book_ok(&owner, ExecuteMsg::Freeze { did: None }, &[]);
    assert_eq!(world.deliver(&a, SERVICE_B, 1), 4, "owner_frozen");
    let friend = world.account("friend");
    world.chain.fund(&friend, MEC, UMEC);
    world.settle_all(&friend, DID_A, SERVICE_B);
    world.book_ok(&owner, ExecuteMsg::Unfreeze {}, &[]);

    // Curation pauses tab.demo.a, after the full timelock like every change.
    world.deliver_ok(&a, SERVICE_A, 1);
    let id = world.curate_queue(
        ChangeTarget::Service {
            service_id: SERVICE_A.into(),
        },
        Change::SetPaused { paused: true },
    );
    assert_eq!(
        world.deliver(&a, SERVICE_A, 1),
        0,
        "not paused before the timelock"
    );
    world.advance(TIMELOCK);
    world.apply(id).unwrap();
    assert!(world.service(SERVICE_A).paused);
    assert_eq!(world.deliver(&a, SERVICE_A, 1), 23, "service_paused");
    world.chain.fund(&a.addr, MEC, UMEC);
    let err = world.book_err(
        &a.addr,
        ExecuteMsg::Prepay {
            service_id: SERVICE_A.into(),
            reference: "x402:paused".into(),
        },
        &cosmwasm_std::coins(1_000_000, UMEC),
    );
    assert!(
        matches!(err, tab_book::ContractError::ServicePaused { .. }),
        "{err:?}"
    );
    world.settle_all(&owner, DID_A, SERVICE_A);
    assert_eq!(world.tab(DID_A, SERVICE_A).open.u128(), 0);
    // Another service keeps metering.
    world.deliver_ok(&a, SERVICE_B, 1);
}
