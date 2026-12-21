//! The cover pool: a share of every protocol fee (and whatever anyone adds
//! with `fund_cover`), kept by the book per denom, that pays a service for a
//! tab its person did not pay.
//!
//! Cover pays only for what the person owes, is late with and can no longer
//! dispute: on a tab marked delinquent, the open deliveries the vault did not
//! finance that are past their `settle_by` (and so past their `dispute_by`).
//! A later claim covers more as more fall due. On one tab the pool holds out
//! at most the denom's tier-two baseline at a time. The person still owes
//! the whole due and stays delinquent as before; their settlements pay the
//! pool back first. A covered tab is not financed until then, so a delivery
//! is paid to the service once: by the person, the vault or the pool.
//!
//! Only a service whose registry tier is curated when it claims may claim:
//! curation vouched for it, so a service anyone can register (one a person
//! registers to pay themselves from the pool) never draws on it. A paused
//! curated service may claim, since it may still be owed. A service whose
//! registry owner is the person whose tab it is never claims for that tab,
//! curated or not, as a settlement with a service the person owns never
//! counts toward their credit.
//!
//! No step reads ME ID. The book's bank balance in each denom equals the
//! dispute escrow plus money held for the vault plus the pool.

use cosmwasm_std::{Deps, DepsMut, Env, MessageInfo, Order, Response, StdResult, Uint128};
use cw_storage_plus::Bound;
use tab_types::book::{CoverPoolResponse, DeliveryState};
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::emit::Ev;
use crate::error::ContractError;
use crate::external;
use crate::settlement::{add_to_pool, load_tab, pay, payee, payout};
use crate::state::{CONFIG, COVER_POOL, DELIVERIES, TABS};

type Res = Result<Response<MeMsg>, ContractError>;

/// `fund_cover`: adds the attached coin to the pool of its denom.
pub fn fund_cover(deps: DepsMut, info: MessageInfo) -> Res {
    let paid = cw_utils::one_coin(&info)?;
    let config = CONFIG.load(deps.storage)?;
    if !config.credit.iter().any(|c| c.denom == paid.denom) {
        return Err(ContractError::DenomWithoutCredit { denom: paid.denom });
    }
    let pool = add_to_pool(deps.storage, &paid.denom, paid.amount)?;
    Ok(Response::new().add_event(
        Ev::new(kind::COVER_FUNDED)
            .a(k::DENOM, &paid.denom)
            .a(k::AMOUNT, paid.amount.to_string())
            .a(k::BY, &info.sender)
            .a(k::POOL, pool.to_string())
            .done(),
    ))
}

/// `claim_cover`: pays the service for a delinquent tab's unpaid deliveries.
pub fn claim_cover(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    denom: String,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let mut tab = load_tab(deps.storage, &did, &service_id, &denom)?;
    if tab.delinquent_seq.is_none() {
        return Err(ContractError::NotDelinquent {});
    }
    let bill = external::billing(&deps.querier, &config.registry, &service_id, &denom, &[])?;
    let service = bill
        .service
        .clone()
        .ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.clone(),
        })?;
    if info.sender != service.operator && info.sender != service.owner {
        return Err(ContractError::unauthorized(
            "only the service's operator or owner may claim cover",
        ));
    }
    if !service.curated() {
        return Err(ContractError::CoverNotCurated { service_id });
    }
    // A person paying themselves vouches for nothing, as for credit growth:
    // the pool, which other people's fees fill, never pays a service the
    // person owns for their own unpaid tab. An unknown owner is not refused.
    if service.owner().as_deref() == Some(did.as_str()) {
        return Err(ContractError::CoverOwnService { service_id });
    }

    // The open deliveries the vault did not finance that are overdue, and
    // so past their dispute window: what the person owes, is late with and
    // can no longer dispute. A disputed one is settled through its dispute,
    // and one not yet due is covered by a later claim.
    let now = env.block.time.seconds();
    let mut unpaid = Uint128::zero();
    for entry in DELIVERIES.prefix(tab.id).range(
        deps.storage,
        Some(Bound::exclusive(tab.settled_seq.max(tab.financed_seq))),
        None,
        Order::Ascending,
    ) {
        let delivery = entry?.1;
        if delivery.state == DeliveryState::Open
            && now > delivery.settle_by.max(delivery.dispute_by)
        {
            unpaid = unpaid.checked_add(delivery.amount)?;
        }
    }
    let baseline = config
        .credit
        .iter()
        .find(|c| c.denom == denom)
        .map_or(Uint128::zero(), |c| c.tier_two.baseline);
    let pool = COVER_POOL
        .may_load(deps.storage, &denom)?
        .unwrap_or_default();
    let amount = unpaid.min(baseline).saturating_sub(tab.covered).min(pool);
    if amount.is_zero() {
        return Err(ContractError::NothingToCover {});
    }

    tab.covered = tab.covered.checked_add(amount)?;
    TABS.save(deps.storage, (&did, &service_id, &denom), &tab)?;
    let pool = pool - amount;
    COVER_POOL.save(deps.storage, &denom, &pool)?;
    let listed = external::registry_config(&deps.querier, &config.registry)?.tab_contracts;
    let to = payee(
        deps.api,
        &config,
        &env.contract.address,
        &listed,
        &service,
        bill.collection,
    );
    Ok(Response::new()
        .add_messages(pay(deps.api, vec![payout(&to, amount, &denom)])?)
        .add_event(
            Ev::new(kind::COVER_PAID)
                .a(k::DID, &did)
                .a(k::SERVICE_ID, &service_id)
                .a(k::DENOM, &denom)
                .a(k::AMOUNT, amount.to_string())
                .a(k::TO, &to)
                .a(k::COVERED, tab.covered.to_string())
                .a(k::POOL, pool.to_string())
                .a(k::BY, &info.sender)
                .done(),
        ))
}

pub fn query_pool(deps: Deps, denom: String) -> StdResult<CoverPoolResponse> {
    let amount = COVER_POOL
        .may_load(deps.storage, &denom)?
        .unwrap_or_default();
    Ok(CoverPoolResponse { denom, amount })
}
