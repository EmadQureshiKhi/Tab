//! Independent review of tab-book 0.6.0: probes written from the code, each
//! stating the rule it expects. A failing test here is a finding.

mod common;

use common::*;
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::ExecuteMsg;
use tab_types::registry::ServiceTier;

fn claim_msg(service_id: &str) -> ExecuteMsg {
    ExecuteMsg::ClaimCover {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
    }
}

fn mark_msg(service_id: &str, seq: u64) -> ExecuteMsg {
    ExecuteMsg::MarkDelinquent {
        did: DID_TWO.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
    }
}

/// Credit growth never counts a settlement with a service the person owns
/// (`tab_limit`, `person_did`), because a person paying themselves vouches
/// for nothing. The cover pool should follow the same rule: a curated
/// service whose owner's ME ID is the delinquent person's own must not be
/// paid from the pool, which other people's fees fill, for the person's own
/// unpaid tab. Today `claim_cover` checks only the tier, so the person runs
/// up a tab at their own curated service, never settles, and their service
/// takes up to the baseline per tab (in total up to their limit) from the
/// pool.
#[test]
fn a_person_draws_no_cover_through_a_curated_service_they_own() {
    let (mut t, a) = Book::ready();
    let funder = t.chain.account("team");
    t.chain.fund(&funder, MEC, UMEC);
    t.ok_with(&funder, ExecuteMsg::FundCover {}, &umec(MEC));

    // A second curated, bonded service, registered by the person themselves.
    t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
    t.set_service_owner_did(SERVICE_B, ServiceTier::Curated, DID_TWO);
    t.authorise(&a, SERVICE_B, 10 * MEC);
    let seq = t.deliver_ok(&a, SERVICE_B, 5);
    t.advance(SETTLEMENT_WINDOW + 1);
    let keeper = t.chain.account("keeper");
    t.ok(&keeper, mark_msg(SERVICE_B, seq));

    let operator = t.operators[SERVICE_B].clone();
    let claimed = t.exec(&operator, &claim_msg(SERVICE_B), &[]);
    assert_eq!(
        contract_err(
            claimed.expect_err(
                "the pool paid the person's own service for the person's own unpaid tab"
            )
        ),
        ContractError::CoverOwnService {
            service_id: SERVICE_B.into()
        }
    );
    assert_eq!(t.cover_pool(UMEC), MEC);
    t.check_invariants();
}
