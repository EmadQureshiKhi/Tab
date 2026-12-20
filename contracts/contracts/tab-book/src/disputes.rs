//! Disputes on single deliveries, with the flagged amount in escrow.
//!
//! The owner escrows the delivery's amount, which takes the delivery out of
//! `open`, `due` and the delinquency clock. The service accepts (refund) or
//! contests within the response window; after a contest the owner may
//! escalate to curation within the escalation window; curation rules within
//! the ruling window. `resolve_expired` applies a passed deadline: a silent
//! service means a refund, a silent owner after a contest a release to the
//! service, and a silent curation (0.6.0) splits the escrow in half, an odd
//! base unit to the payer, the half released as a normal release (a
//! financed delivery is refunded instead, as before).
//!
//! No step reads ME ID. A release pays the service's collection address
//! minus the protocol fee, or the vault in full when the delivery was
//! financed (held by the book for the vault if its hook fails). The book's
//! bank balance in each denom equals `ESCROW` plus `HELD_FOR_VAULT` plus
//! `COVER_POOL`.

use cosmwasm_std::{Addr, DepsMut, Env, Event, HexBinary, MessageInfo, Response, SubMsg, Uint128};
use tab_types::book::{DeliveryState, DisputeResolver, DisputeStatus, VaultHookSource};
use tab_types::common::is_hash;
use tab_types::events::{key as k, kind};
use tab_types::MeMsg;

use crate::emit::{flag, hex, Ev};
use crate::error::ContractError;
use crate::external;
use crate::settlement::{fee_of, pay, payee, payout, take_fee};
use crate::state::{
    Config, DisputeRecord, OwnerRecord, AGENT_SPENT, CONFIG, DELIVERIES, DISPUTES, ESCROW, OWNERS,
    PERSON_DISPUTES, PERSON_OPEN, SERVICE_STATS, TABS,
};

type Res = Result<Response<MeMsg>, ContractError>;

/// One delivery, as every dispute message names it.
pub struct Target {
    pub did: String,
    pub service_id: String,
    pub denom: String,
    pub seq: u64,
}

impl Target {
    fn key(&self) -> (&str, &str, (&str, u64)) {
        (&self.did, &self.service_id, (self.denom.as_str(), self.seq))
    }

    fn event(&self, kind: &str) -> Ev {
        Ev::new(kind)
            .a(k::DID, &self.did)
            .a(k::SERVICE_ID, &self.service_id)
            .a(k::DENOM, &self.denom)
            .a(k::SEQ, self.seq.to_string())
    }
}

fn status_name(status: &DisputeStatus) -> &'static str {
    match status {
        DisputeStatus::Open => "open",
        DisputeStatus::Contested => "contested",
        DisputeStatus::Escalated => "escalated",
        DisputeStatus::Refunded => "refunded",
        DisputeStatus::Upheld => "upheld",
        DisputeStatus::Split => "split",
    }
}

fn require_status(dispute: &DisputeRecord, expected: DisputeStatus) -> Result<(), ContractError> {
    if dispute.status != expected {
        return Err(ContractError::DisputeStatus {
            status: status_name(&dispute.status).to_string(),
            expected: status_name(&expected).to_string(),
        });
    }
    Ok(())
}

fn within_deadline(env: &Env, dispute: &DisputeRecord) -> Result<(), ContractError> {
    if env.block.time.seconds() > dispute.deadline {
        return Err(ContractError::DisputeDeadlinePassed {
            deadline: dispute.deadline,
        });
    }
    Ok(())
}

fn load(deps: &DepsMut, target: &Target) -> Result<DisputeRecord, ContractError> {
    DISPUTES
        .may_load(deps.storage, target.key())?
        .ok_or(ContractError::DisputeUnknown { seq: target.seq })
}

/// The sender must be the owner's main address; returns the owner record.
fn require_owner(
    deps: &DepsMut,
    target: &Target,
    sender: &Addr,
) -> Result<OwnerRecord, ContractError> {
    let owner =
        OWNERS
            .may_load(deps.storage, &target.did)?
            .ok_or_else(|| ContractError::OwnerUnknown {
                did: target.did.clone(),
            })?;
    if owner.main != *sender {
        return Err(ContractError::unauthorized(
            "only the owner's main address may do this",
        ));
    }
    Ok(owner)
}

/// The sender must be the service's operator or owner.
fn require_service(
    deps: &DepsMut,
    config: &Config,
    target: &Target,
    sender: &Addr,
) -> Result<(), ContractError> {
    let bill = external::billing(
        &deps.querier,
        &config.registry,
        &target.service_id,
        &target.denom,
        &[],
    )?;
    let service = bill.service.ok_or_else(|| ContractError::ServiceUnknown {
        service_id: target.service_id.clone(),
    })?;
    if *sender != service.operator && *sender != service.owner {
        return Err(ContractError::unauthorized(
            "only the service's operator or owner may answer a dispute",
        ));
    }
    Ok(())
}

/// Moves a dispute and its delivery to a new non-final stage.
fn advance(
    deps: &mut DepsMut,
    target: &Target,
    dispute: &DisputeRecord,
    state: DeliveryState,
) -> Result<(), ContractError> {
    let tab = TABS.load(
        deps.storage,
        (&target.did, &target.service_id, &target.denom),
    )?;
    let mut delivery = DELIVERIES.load(deps.storage, (tab.id, target.seq))?;
    delivery.state = state;
    DELIVERIES.save(deps.storage, (tab.id, target.seq), &delivery)?;
    DISPUTES.save(deps.storage, target.key(), dispute)?;
    Ok(())
}

/// What ending a dispute sends: the payments and vault hooks, who received
/// the escrow, the events of the cover pool's share of the fee, and what
/// went back to the payer.
struct Finished {
    messages: Vec<SubMsg<MeMsg>>,
    to: Addr,
    events: Vec<Event>,
    refunded: Uint128,
}

/// How a dispute ends.
#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    /// The escrow goes back to the payer.
    Refund,
    /// The escrow goes to the service, or to the vault for a financed delivery.
    Release,
    /// Half each, an odd base unit to the payer: an escalated dispute
    /// curation never ruled on.
    Split,
}

/// Ends a dispute with `outcome`. The part refunded goes to the owner's
/// main address and off the spending of the agent that made the delivery;
/// the part released is a normal release (the protocol fee on that part
/// only). `to` is who received the released part, else the owner.
#[allow(clippy::too_many_arguments)]
fn finish(
    deps: &mut DepsMut,
    env: &Env,
    info: &MessageInfo,
    config: &Config,
    target: &Target,
    dispute: &mut DisputeRecord,
    outcome: Outcome,
    by: DisputeResolver,
) -> Result<Finished, ContractError> {
    let amount = dispute.amount;
    let released = match outcome {
        Outcome::Refund => Uint128::zero(),
        Outcome::Release => amount,
        Outcome::Split => amount.multiply_ratio(1u128, 2u128),
    };
    let refunded = amount - released;
    let denom = target.denom.as_str();
    let tab_key = (target.did.as_str(), target.service_id.as_str(), denom);
    let mut tab = TABS.load(deps.storage, tab_key)?;
    let mut delivery = DELIVERIES.load(deps.storage, (tab.id, target.seq))?;
    let mut stats = SERVICE_STATS
        .may_load(deps.storage, &target.service_id)?
        .unwrap_or_default();

    let mut owner = OWNERS.load(deps.storage, &target.did)?;
    let mut payouts = vec![];
    let mut hooks = vec![];
    let mut events = vec![];
    let mut to = owner.main.clone();
    if outcome != Outcome::Release {
        payouts.push(payout(&owner.main, refunded, denom));
        // The agent that made the delivery may spend what came back again.
        give_back(deps, &delivery.agent, denom, refunded)?;
        // The vault that financed the delivery learns of its loss at once.
        if dispute.financed {
            let vault = crate::vault::financing_vault(config, dispute.vault.as_ref())?;
            hooks.push(crate::vault::refund_hook(
                deps.storage,
                &vault,
                &target.did,
                &target.service_id,
                denom,
                target.seq,
            )?);
        }
    }
    if outcome != Outcome::Refund {
        to = if dispute.financed {
            let vault = crate::vault::financing_vault(config, dispute.vault.as_ref())?;
            // A failing vault never locks the escrow: if the hook fails the
            // book holds the money for the vault (`retry_vault_hook`).
            hooks.push(crate::vault::hook(
                deps.storage,
                &vault,
                &target.did,
                &target.service_id,
                denom,
                VaultHookSource::DisputeRelease,
                target.seq,
                released,
            )?);
            vault
        } else {
            let bill = external::billing(
                &deps.querier,
                &config.registry,
                &target.service_id,
                denom,
                &[],
            )?;
            let service = bill
                .service
                .clone()
                .ok_or_else(|| ContractError::ServiceUnknown {
                    service_id: target.service_id.clone(),
                })?;
            let listed = external::registry_config(&deps.querier, &config.registry)?.tab_contracts;
            let to = payee(
                deps.api,
                config,
                &env.contract.address,
                &listed,
                &service,
                bill.collection,
            );
            let fee = fee_of(deps.api, config, &env.contract.address, &listed, released);
            let (to_treasury, funded) = take_fee(deps.storage, config, denom, fee, &info.sender)?;
            payouts.push(to_treasury);
            payouts.push(payout(&to, released - fee, denom));
            events.extend(funded);
            to
        };
    }
    let (state, status) = match outcome {
        Outcome::Refund => {
            stats.lost += 1;
            (DeliveryState::Refunded, DisputeStatus::Refunded)
        }
        Outcome::Release => {
            stats.upheld += 1;
            // Upheld for the service, by curation or by the owner's silence
            // after a contest: the person lost it (see `open_dispute`).
            owner.lost_dispute_at = Some(env.block.time.seconds());
            OWNERS.save(deps.storage, &target.did, &owner)?;
            (DeliveryState::Upheld, DisputeStatus::Upheld)
        }
        Outcome::Split => {
            stats.split += 1;
            (DeliveryState::Split, DisputeStatus::Split)
        }
    };
    delivery.state = state;
    dispute.status = status;
    stats.open = stats.open.saturating_sub(1);
    dispute.resolved_by = Some(by);
    dispute.resolved_at = Some(env.block.time.seconds());
    tab.open_disputes.retain(|seq| *seq != target.seq);

    TABS.save(deps.storage, tab_key, &tab)?;
    DELIVERIES.save(deps.storage, (tab.id, target.seq), &delivery)?;
    DISPUTES.save(deps.storage, target.key(), dispute)?;
    SERVICE_STATS.save(deps.storage, &target.service_id, &stats)?;
    let escrow = ESCROW.may_load(deps.storage, denom)?.unwrap_or_default();
    ESCROW.save(deps.storage, denom, &escrow.checked_sub(amount)?)?;

    let mut messages: Vec<SubMsg<MeMsg>> = pay(deps.api, payouts)?
        .into_iter()
        .map(SubMsg::new)
        .collect();
    messages.append(&mut hooks);
    Ok(Finished {
        messages,
        to,
        events,
        refunded,
    })
}

/// Lowers what `agent` has spent in `denom` by a refund, never below zero,
/// so the refunded amount is within its cap again.
fn give_back(
    deps: &mut DepsMut,
    agent: &Addr,
    denom: &str,
    refunded: Uint128,
) -> Result<(), ContractError> {
    if let Some(spent) = AGENT_SPENT.may_load(deps.storage, (agent, denom))? {
        AGENT_SPENT.save(
            deps.storage,
            (agent, denom),
            &spent.saturating_sub(refunded),
        )?;
    }
    Ok(())
}

pub fn open_dispute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    target: Target,
    reason_hash: HexBinary,
) -> Res {
    let config = CONFIG.load(deps.storage)?;
    if !is_hash(&reason_hash) {
        return Err(ContractError::InvalidHash {});
    }
    let owner = require_owner(&deps, &target, &info.sender)?;
    let tab_key = (
        target.did.as_str(),
        target.service_id.as_str(),
        target.denom.as_str(),
    );
    let mut tab =
        TABS.may_load(deps.storage, tab_key)?
            .ok_or_else(|| ContractError::TabUnknown {
                did: target.did.clone(),
                service_id: target.service_id.clone(),
                denom: target.denom.clone(),
            })?;
    let seq = target.seq;
    if seq == 0 || seq > tab.last_seq {
        return Err(ContractError::DeliveryUnknown { seq });
    }
    if seq <= tab.settled_seq {
        return Err(ContractError::DeliverySettled { seq });
    }
    let mut delivery = DELIVERIES.load(deps.storage, (tab.id, seq))?;
    if delivery.state != DeliveryState::Open {
        return Err(ContractError::DisputeExists { seq });
    }
    let now = env.block.time.seconds();
    if now > delivery.dispute_by {
        return Err(ContractError::DisputeWindowClosed {
            seq,
            dispute_by: delivery.dispute_by,
        });
    }
    // The whole delivery is escrowed: no unsettled delivery was paid from
    // prepaid credit (see `settlement::due_parts`).
    let amount = delivery.amount;
    let paid = if info.funds.is_empty() {
        cosmwasm_std::Uint128::zero()
    } else {
        cw_utils::must_pay(&info, &target.denom)?
    };
    if paid != amount {
        return Err(ContractError::FundsMismatch {
            denom: target.denom.clone(),
            expected: amount,
            got: paid,
        });
    }
    if tab.open_disputes.len() >= config.max_open_disputes as usize {
        return Err(ContractError::TooManyOpenDisputes {
            max: config.max_open_disputes,
        });
    }
    // The cap: disputed value on the person's unsettled deliveries in this
    // denom, this one included, within the cap share of their unsettled
    // charges over all their tabs. A tab with no open dispute may always open
    // one (the escrow already makes disputing worthless to a non-payer),
    // unless the person lost a dispute within the cooldown.
    let lost_recently = owner
        .lost_dispute_at
        .is_some_and(|at| now < at.saturating_add(config.lost_dispute_cooldown_secs));
    let person_key = (target.did.as_str(), target.denom.as_str());
    let mut person = PERSON_DISPUTES
        .may_load(deps.storage, person_key)?
        .unwrap_or_default();
    let person_disputed = person.disputed.checked_add(amount)?;
    if (lost_recently || !tab.open_disputes.is_empty())
        && person_disputed.full_mul(10_000u128) > person.unsettled.full_mul(config.dispute_cap_bps)
    {
        return Err(ContractError::DisputeCapExceeded {
            disputed: person_disputed,
            unsettled: person.unsettled,
            cap_bps: config.dispute_cap_bps,
        });
    }
    person.disputed = person_disputed;
    PERSON_DISPUTES.save(deps.storage, person_key, &person)?;
    let disputed = tab.disputed.checked_add(amount)?;

    delivery.state = DeliveryState::Disputed;
    DELIVERIES.save(deps.storage, (tab.id, seq), &delivery)?;
    tab.open = tab.open.checked_sub(amount)?;
    tab.disputed = disputed;
    tab.open_disputes.push(seq);
    // A dispute with nothing in escrow is never financed.
    let financed = seq <= tab.financed_seq && !amount.is_zero();
    let financed_by = tab.financed_by.clone();
    TABS.save(deps.storage, tab_key, &tab)?;
    let person_key = (target.did.as_str(), target.denom.as_str());
    let person_open = PERSON_OPEN
        .may_load(deps.storage, person_key)?
        .unwrap_or_default();
    PERSON_OPEN.save(deps.storage, person_key, &person_open.checked_sub(amount)?)?;
    let escrow = ESCROW
        .may_load(deps.storage, &target.denom)?
        .unwrap_or_default();
    ESCROW.save(deps.storage, &target.denom, &escrow.checked_add(amount)?)?;
    let mut stats = SERVICE_STATS
        .may_load(deps.storage, &target.service_id)?
        .unwrap_or_default();
    stats.open += 1;
    SERVICE_STATS.save(deps.storage, &target.service_id, &stats)?;

    let deadline = now.saturating_add(config.response_window_secs);
    let dispute = DisputeRecord {
        amount,
        credit: cosmwasm_std::Uint128::zero(),
        opened_at: now,
        reason_hash: reason_hash.clone(),
        contest_hash: None,
        status: DisputeStatus::Open,
        deadline,
        resolved_by: None,
        resolved_at: None,
        financed,
        vault: if financed {
            financed_by.or_else(|| config.vault.clone())
        } else {
            None
        },
    };
    DISPUTES.save(deps.storage, target.key(), &dispute)?;
    Ok(Response::new().add_event(
        target
            .event(kind::DISPUTE_OPENED)
            .a(k::AMOUNT, amount.to_string())
            .a(k::REASON_HASH, hex(&reason_hash))
            .a(k::DEADLINE, deadline.to_string())
            .done(),
    ))
}

pub fn accept_dispute(mut deps: DepsMut, env: Env, info: MessageInfo, target: Target) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let mut dispute = load(&deps, &target)?;
    require_status(&dispute, DisputeStatus::Open)?;
    within_deadline(&env, &dispute)?;
    require_service(&deps, &config, &target, &info.sender)?;
    let done = finish(
        &mut deps,
        &env,
        &info,
        &config,
        &target,
        &mut dispute,
        Outcome::Refund,
        DisputeResolver::Service,
    )?;
    Ok(Response::new()
        .add_submessages(done.messages)
        .add_event(
            target
                .event(kind::DISPUTE_ACCEPTED)
                .a(k::AMOUNT, dispute.amount.to_string())
                .a(k::REFUNDED, done.refunded.to_string())
                .done(),
        )
        .add_events(done.events))
}

pub fn contest_dispute(
    mut deps: DepsMut,
    env: Env,
    info: MessageInfo,
    target: Target,
    reason_hash: HexBinary,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    if !is_hash(&reason_hash) {
        return Err(ContractError::InvalidHash {});
    }
    let mut dispute = load(&deps, &target)?;
    require_status(&dispute, DisputeStatus::Open)?;
    within_deadline(&env, &dispute)?;
    require_service(&deps, &config, &target, &info.sender)?;
    dispute.status = DisputeStatus::Contested;
    dispute.contest_hash = Some(reason_hash.clone());
    dispute.deadline = env
        .block
        .time
        .seconds()
        .saturating_add(config.escalation_window_secs);
    advance(&mut deps, &target, &dispute, DeliveryState::Contested)?;
    Ok(Response::new().add_event(
        target
            .event(kind::DISPUTE_CONTESTED)
            .a(k::REASON_HASH, hex(&reason_hash))
            .a(k::DEADLINE, dispute.deadline.to_string())
            .done(),
    ))
}

pub fn escalate_dispute(mut deps: DepsMut, env: Env, info: MessageInfo, target: Target) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let mut dispute = load(&deps, &target)?;
    require_status(&dispute, DisputeStatus::Contested)?;
    within_deadline(&env, &dispute)?;
    require_owner(&deps, &target, &info.sender)?;
    dispute.status = DisputeStatus::Escalated;
    dispute.deadline = env
        .block
        .time
        .seconds()
        .saturating_add(config.ruling_window_secs);
    advance(&mut deps, &target, &dispute, DeliveryState::Escalated)?;
    Ok(Response::new().add_event(
        target
            .event(kind::DISPUTE_ESCALATED)
            .a(k::DEADLINE, dispute.deadline.to_string())
            .done(),
    ))
}

pub fn rule_dispute(
    mut deps: DepsMut,
    env: Env,
    info: MessageInfo,
    target: Target,
    for_owner: bool,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    // Curation is whoever the registry names now.
    let curation = external::registry_config(&deps.querier, &config.registry)?.curation;
    if info.sender != curation {
        return Err(ContractError::unauthorized("only curation may rule"));
    }
    let mut dispute = load(&deps, &target)?;
    require_status(&dispute, DisputeStatus::Escalated)?;
    within_deadline(&env, &dispute)?;
    let done = finish(
        &mut deps,
        &env,
        &info,
        &config,
        &target,
        &mut dispute,
        if for_owner {
            Outcome::Refund
        } else {
            Outcome::Release
        },
        DisputeResolver::Curation,
    )?;
    Ok(Response::new()
        .add_submessages(done.messages)
        .add_event(
            target
                .event(kind::DISPUTE_RULED)
                .a(k::FOR_OWNER, flag(for_owner))
                .a(k::AMOUNT, dispute.amount.to_string())
                .a(k::TO, &done.to)
                .a(k::REFUNDED, done.refunded.to_string())
                .done(),
        )
        .add_events(done.events))
}

pub fn resolve_expired(mut deps: DepsMut, env: Env, info: MessageInfo, target: Target) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let mut dispute = load(&deps, &target)?;
    // A silent service means a refund and a silent owner after a contest a
    // release. A silent curation splits the escrow, except for a financed
    // delivery, which is refunded: the vault books a refunded delivery as a
    // loss and has no way to book half of one.
    let outcome = match dispute.status {
        DisputeStatus::Open => Outcome::Refund,
        DisputeStatus::Escalated if dispute.financed => Outcome::Refund,
        DisputeStatus::Escalated => Outcome::Split,
        DisputeStatus::Contested => Outcome::Release,
        DisputeStatus::Refunded | DisputeStatus::Upheld | DisputeStatus::Split => {
            return Err(ContractError::DisputeStatus {
                status: status_name(&dispute.status).to_string(),
                expected: "open, contested or escalated".to_string(),
            })
        }
    };
    if env.block.time.seconds() <= dispute.deadline {
        return Err(ContractError::DisputeNotExpired {
            deadline: dispute.deadline,
        });
    }
    let done = finish(
        &mut deps,
        &env,
        &info,
        &config,
        &target,
        &mut dispute,
        outcome,
        DisputeResolver::Deadline,
    )?;
    Ok(Response::new()
        .add_submessages(done.messages)
        .add_event(
            target
                .event(kind::DISPUTE_EXPIRED)
                .a(
                    k::OUTCOME,
                    match outcome {
                        Outcome::Refund => "refunded",
                        Outcome::Release => "upheld",
                        Outcome::Split => "split",
                    },
                )
                .a(k::AMOUNT, dispute.amount.to_string())
                .a(k::TO, &done.to)
                .a(k::REFUNDED, done.refunded.to_string())
                .done(),
        )
        .add_events(done.events))
}
