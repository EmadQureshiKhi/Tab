use std::collections::BTreeSet;

#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    to_json_binary, Addr, Api, BankMsg, Coin, CosmosMsg, DepsMut, Env, Event, HexBinary,
    MessageInfo, Order, QuerierWrapper, Response, StdError, StdResult, Storage, Uint128,
};
use me_id::{Lookup, MeIdCache, Tier};
use tab_merkle::{self as merkle, v2, Hash, LeafLine, MAX_TREE_LINES};
use tab_types::accounts::is_blocked_module_account;
use tab_types::common::{
    is_hash, is_valid_denom, is_valid_region, is_valid_text, MigrateMsg, TITLE_MAX_LEN,
};
use tab_types::events::{self, key, kind, or_none};
use tab_types::rounds::{
    split_hash, Approval, Approver, ClaimInput, ClaimResult, Contribution, ExecuteMsg,
    InstantiateMsg, Line, LineInput, LineState, PayResult, ReturnRule, RoundInfo, RoundMode,
    RoundStatus, SkipReason, DEFAULT_MIN_KYC, MAX_APPROVERS, MAX_APPROVE_WINDOW_SECS,
    MAX_CLAIMS_PER_CALL, MAX_DID_LEN, MAX_FUNDERS, MAX_LINES, MAX_LINES_PER_APPEND,
    MAX_PAY_PER_CALL, MAX_PAY_WINDOW_SECS, MIN_PAY_WINDOW_SECS, MIN_QUORUM,
};
use tab_types::{MeMsg, Payout};

use crate::error::ContractError;
use crate::state::{
    Config, APPROVALS, CLAIMS, CONFIG, CONTRIBUTIONS, LINES, NEXT_ROUND_ID, PAID_ADDRESSES,
    PAID_DIDS, PAYEE_ADDRESSES, PAYEE_DIDS, ROUNDS,
};

const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Highest KYC level ME ID knows.
const MAX_KYC: u8 = 5;

/// The oldest stored version `migrate` takes: the version live on every
/// network when 0.4.0 was written. Older layouts read under 0.3.0's rules
/// and are migrated to 0.3.0 first.
const OLDEST_MIGRATABLE: (u64, u64, u64) = (0, 3, 0);

type ExecResult = Result<Response<MeMsg>, ContractError>;

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(deps: DepsMut, _env: Env, info: MessageInfo, msg: InstantiateMsg) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    if msg.max_chunk == 0 {
        return Err(ContractError::ZeroChunk);
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    CONFIG.save(
        deps.storage,
        &Config {
            max_chunk: msg.max_chunk,
        },
    )?;
    NEXT_ROUND_ID.save(deps.storage, &1)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("max_chunk", msg.max_chunk.to_string()))
}

/// Migrates only a tab-rounds contract, never to an older version, and only
/// from [`OLDEST_MIGRATABLE`] or later.
#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(deps: DepsMut, _env: Env, _msg: MigrateMsg) -> ExecResult {
    let stored = cw2::get_contract_version(deps.storage)?;
    if stored.contract != CONTRACT_NAME {
        return Err(ContractError::MigrateWrongContract {
            contract: stored.contract,
        });
    }
    let old = parse_version(&stored.version)?;
    if old > parse_version(CONTRACT_VERSION)? {
        return Err(ContractError::MigrateDowngrade {
            from: stored.version,
            to: CONTRACT_VERSION.to_string(),
        });
    }
    if old < OLDEST_MIGRATABLE {
        let (major, minor, patch) = OLDEST_MIGRATABLE;
        return Err(ContractError::MigrateUnsupported {
            from: stored.version,
            oldest: format!("{major}.{minor}.{patch}"),
        });
    }
    // The layout never changes without a version bump, so at the same version
    // the config must still read with this code's layout. 0.4.0 adds to a
    // round `tree_version` (absent reads as none: a tree sealed before is
    // version 1), `return_rule` (absent reads as `refund_to`, today's rule
    // for every round created before) and `funders` (absent reads as 0), and
    // the `contributions` map, which only rounds created from 0.4.0 on write;
    // so a round stored by 0.3.0 reads, claims, pays and returns its pool
    // exactly as before, and nothing is rewritten.
    if stored.version == CONTRACT_VERSION && CONFIG.load(deps.storage).is_err() {
        return Err(ContractError::MigrateLayout {
            version: stored.version,
        });
    }
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "migrate")
        .add_attribute("from_version", stored.version)
        .add_attribute("version", CONTRACT_VERSION))
}

/// `major.minor.patch` as numbers, so versions compare in order.
pub(crate) fn parse_version(version: &str) -> Result<(u64, u64, u64), ContractError> {
    let invalid = || ContractError::InvalidVersion {
        version: version.to_string(),
    };
    let numbers: Vec<u64> = version
        .split('.')
        .map(|part| part.parse::<u64>().map_err(|_| invalid()))
        .collect::<Result<_, _>>()?;
    match numbers[..] {
        [major, minor, patch] => Ok((major, minor, patch)),
        _ => Err(invalid()),
    }
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(deps: DepsMut, env: Env, info: MessageInfo, msg: ExecuteMsg) -> ExecResult {
    match msg {
        ExecuteMsg::CreateRound {
            region,
            min_kyc,
            denom,
            approvers,
            quorum,
            approve_by,
            pay_by,
            refund_to,
            title,
            purpose_hash,
            mode,
        } => create_round(
            deps,
            env,
            info,
            NewRound {
                region,
                min_kyc,
                denom,
                approvers,
                quorum,
                approve_by,
                pay_by,
                refund_to,
                title,
                purpose_hash,
                mode: mode.unwrap_or_default(),
            },
        ),
        ExecuteMsg::Fund { round_id } => fund(deps, env, info, round_id),
        ExecuteMsg::ProposeSplit {
            round_id,
            records_hash,
            draft_hash,
        } => propose_split(deps, env, info, round_id, records_hash, draft_hash),
        ExecuteMsg::AppendLines { round_id, lines } => {
            append_lines(deps, env, info, round_id, lines)
        }
        ExecuteMsg::SealSplit { round_id } => seal_split(deps, env, info, round_id),
        ExecuteMsg::SealTree {
            round_id,
            root,
            line_count,
            total,
            tree_version,
            top_hash,
        } => seal_tree(
            deps,
            env,
            info,
            SealedTree {
                round_id,
                root,
                line_count,
                total,
                tree_version,
                top_hash,
            },
        ),
        ExecuteMsg::ApproveSplit {
            round_id,
            split_hash,
        } => approve_split(deps, env, info, round_id, split_hash),
        ExecuteMsg::RevokeApproval { round_id } => revoke_approval(deps, info, round_id),
        ExecuteMsg::Pay { round_id, limit } => pay(deps, env, info, round_id, limit),
        ExecuteMsg::PayLines { round_id, indices } => pay_lines(deps, env, info, round_id, indices),
        ExecuteMsg::Claim { round_id, claims } => claim(deps, env, info, round_id, claims),
        ExecuteMsg::CloseRound { round_id } => close_round(deps, env, info, round_id),
        ExecuteMsg::CancelRound { round_id } => cancel_round(deps, info, round_id),
    }
}

// ---------------------------------------------------------------------- helpers

/// The fields of `create_round`.
struct NewRound {
    region: String,
    min_kyc: Option<u8>,
    denom: String,
    approvers: Vec<String>,
    quorum: u32,
    approve_by: u64,
    pay_by: u64,
    refund_to: String,
    title: String,
    purpose_hash: HexBinary,
    mode: RoundMode,
}

/// The fields of `seal_tree`.
struct SealedTree {
    round_id: u64,
    root: HexBinary,
    line_count: u32,
    total: Uint128,
    tree_version: Option<u32>,
    top_hash: Option<HexBinary>,
}

pub(crate) fn load_round(storage: &dyn Storage, round_id: u64) -> Result<RoundInfo, ContractError> {
    ROUNDS
        .may_load(storage, round_id)?
        .ok_or(ContractError::RoundNotFound { round_id })
}

fn status_name(status: &RoundStatus) -> &'static str {
    match status {
        RoundStatus::Open => "open",
        RoundStatus::Drafting => "drafting",
        RoundStatus::Sealed => "sealed",
        RoundStatus::Approved => "approved",
        RoundStatus::Closed => "closed",
        RoundStatus::Cancelled => "cancelled",
    }
}

fn invalid_status(action: &str, round: &RoundInfo) -> ContractError {
    ContractError::InvalidStatus {
        action: action.to_string(),
        status: status_name(&round.status).to_string(),
    }
}

/// Open, drafting or sealed: quorum not reached and the round still running.
fn before_quorum(round: &RoundInfo) -> bool {
    matches!(
        round.status,
        RoundStatus::Open | RoundStatus::Drafting | RoundStatus::Sealed
    )
}

/// Refuses `action` on a round of another mode.
fn require_mode(action: &str, round: &RoundInfo, mode: RoundMode) -> Result<(), ContractError> {
    if round.mode == mode {
        Ok(())
    } else {
        Err(ContractError::WrongMode {
            action: action.to_string(),
            mode: round.mode.name().to_string(),
        })
    }
}

fn require_creator(round: &RoundInfo, sender: &Addr) -> Result<(), ContractError> {
    if round.creator == *sender {
        Ok(())
    } else {
        Err(ContractError::NotCreator)
    }
}

/// Approvals, drafting and funding are open while block time is before `approve_by`.
fn require_approval_window(round: &RoundInfo, now: u64) -> Result<(), ContractError> {
    if now < round.approve_by {
        Ok(())
    } else {
        Err(ContractError::ApprovalWindowClosed {
            approve_by: round.approve_by,
        })
    }
}

/// `pay` and `pay_lines` run after quorum while block time is before `pay_by`.
fn require_pay_window(action: &str, round: &RoundInfo, now: u64) -> Result<(), ContractError> {
    if round.status != RoundStatus::Approved {
        return Err(invalid_status(action, round));
    }
    if now >= round.pay_by {
        return Err(ContractError::PayWindowClosed {
            pay_by: round.pay_by,
        });
    }
    Ok(())
}

fn require_hash(hash: &HexBinary, field: &str) -> Result<(), ContractError> {
    if is_hash(hash) {
        Ok(())
    } else {
        Err(ContractError::InvalidHash {
            field: field.to_string(),
        })
    }
}

/// A valid, normalised address that the bank will pay.
fn payable_address(api: &dyn Api, input: &str) -> Result<Addr, ContractError> {
    let address = api
        .addr_validate(input)
        .map_err(|e| ContractError::InvalidAddress {
            address: input.to_string(),
            reason: e.to_string(),
        })?;
    if is_blocked_module_account(api, address.as_str()) {
        return Err(ContractError::BlockedRecipient {
            address: address.into_string(),
        });
    }
    Ok(address)
}

/// The DID of a creator or approver: an active ME ID at KYC level 1 or more, in any region.
fn verified_did(
    ids: &mut MeIdCache,
    querier: &QuerierWrapper,
    address: &Addr,
) -> Result<String, ContractError> {
    match ids.get(querier, address.as_str())? {
        Lookup::NotFound => Err(ContractError::NoMeId {
            address: address.to_string(),
        }),
        Lookup::Found(id) if !id.active => Err(ContractError::MeIdInactive {
            address: address.to_string(),
        }),
        Lookup::Found(id) if id.tier() == Tier::Refused => Err(ContractError::KycTooLow {
            address: address.to_string(),
            level: id.kyc_level,
            min: 1,
        }),
        Lookup::Found(id) => Ok(id.did.clone()),
    }
}

/// Why a payee cannot be paid in `round`, checked in this order: no ME ID,
/// inactive, another region (compared exactly), KYC level below `min_kyc`.
/// `None` when eligible.
fn skip_reason(lookup: &Lookup, round: &RoundInfo) -> Option<SkipReason> {
    match lookup {
        Lookup::NotFound => Some(SkipReason::NoId),
        Lookup::Found(id) if !id.active => Some(SkipReason::Inactive),
        Lookup::Found(id) if id.region_id != round.region => Some(SkipReason::Region),
        Lookup::Found(id) if id.kyc_level < round.min_kyc => Some(SkipReason::Kyc),
        Lookup::Found(_) => None,
    }
}

/// Why a payout skips a line: as [`skip_reason`], and also when the address no
/// longer holds the DID the line was appended with, reported as `NoId` (the ME
/// ID the line was approved for is not on that address any more). DIDs are
/// unique among a split's lines, so this pays each DID at most once per round
/// even if an ME ID moves to another address between calls.
fn payout_skip_reason(lookup: &Lookup, round: &RoundInfo, did: &str) -> Option<SkipReason> {
    match lookup {
        Lookup::Found(id) if id.did != did => Some(SkipReason::NoId),
        _ => skip_reason(lookup, round),
    }
}

/// The DID of an eligible payee, or the error that refuses its line.
fn payee_did(lookup: &Lookup, round: &RoundInfo, address: &Addr) -> Result<String, ContractError> {
    let address = address.to_string();
    let id = match lookup {
        Lookup::NotFound => return Err(ContractError::NoMeId { address }),
        Lookup::Found(id) => id,
    };
    match skip_reason(lookup, round) {
        None => Ok(id.did.clone()),
        Some(SkipReason::NoId) => Err(ContractError::NoMeId { address }),
        Some(SkipReason::Inactive) => Err(ContractError::MeIdInactive { address }),
        Some(SkipReason::Region) => Err(ContractError::WrongRegion {
            address,
            region: id.region_id.clone(),
            expected: round.region.clone(),
        }),
        Some(SkipReason::Kyc) => Err(ContractError::KycTooLow {
            address,
            level: id.kyc_level,
            min: round.min_kyc,
        }),
    }
}

/// Removes the lines, payee addresses and DIDs, and approvals of the round's
/// current split version. A Merkle-mode round stores no lines (its
/// `line_count` is the tree's, up to 65,536), so only its approvals go; it
/// has no claims either, as `claim` runs only after quorum.
fn clear_split(storage: &mut dyn Storage, round: &RoundInfo) -> StdResult<()> {
    let stored_lines = match round.mode {
        RoundMode::Lines => round.line_count,
        RoundMode::Merkle => 0,
    };
    for index in 0..stored_lines {
        let key = (round.id, index);
        if let Some(line) = LINES.may_load(storage, key)? {
            PAYEE_DIDS.remove(storage, (round.id, line.did.as_str()));
            PAYEE_ADDRESSES.remove(storage, (round.id, &line.address));
        }
        LINES.remove(storage, key);
    }
    let approvers: Vec<String> = APPROVALS
        .prefix((round.id, round.split_version))
        .keys(storage, None, None, Order::Ascending)
        .collect::<StdResult<_>>()?;
    for did in approvers {
        APPROVALS.remove(storage, (round.id, round.split_version, did.as_str()));
    }
    Ok(())
}

/// Where what is left of a pool goes: `refund_to`, or the creator if
/// `refund_to` can no longer be paid (a blocked module account, which would
/// fail the whole transaction and trap the pool). `create_round` refuses a
/// blocked `refund_to`, so this only matters if the chain's blocked list
/// grows; the creator signed `create_round`, so it is never a module account.
fn refund_recipient(api: &dyn Api, round: &RoundInfo) -> Addr {
    if is_blocked_module_account(api, round.refund_to.as_str()) {
        round.creator.clone()
    } else {
        round.refund_to.clone()
    }
}

/// What returning a round's unspent pool comes to.
struct PoolReturn {
    messages: Vec<CosmosMsg<MeMsg>>,
    /// `pool - paid`: everything sent back.
    returned: Uint128,
    /// Where the creator's part went (all of it in a `refund_to` round).
    to: Addr,
    /// `pro_rata` rounds: one `tab_contribution_returned` per contributor.
    events: Vec<Event>,
}

/// Sends what is left of the pool back and records the split of it: all to
/// the refund recipient in a `refund_to` round, pro rata to the contributors
/// in a `pro_rata` round. Reads no ME ID, so an exit never waits on one, and
/// touches at most `MAX_FUNDERS` contributions.
fn return_pool(deps: DepsMut, round: &mut RoundInfo) -> Result<PoolReturn, ContractError> {
    let returned = round.pool.checked_sub(round.paid).map_err(StdError::from)?;
    round.refunded = returned
        .checked_sub(round.skipped)
        .map_err(StdError::from)?;
    let to = refund_recipient(deps.api, round);
    match round.return_rule {
        ReturnRule::RefundTo => {
            let messages = if returned.is_zero() {
                vec![]
            } else {
                vec![CosmosMsg::Bank(BankMsg::Send {
                    to_address: to.to_string(),
                    amount: vec![Coin {
                        denom: round.denom.clone(),
                        amount: returned,
                    }],
                })]
            };
            Ok(PoolReturn {
                messages,
                returned,
                to,
                events: vec![],
            })
        }
        ReturnRule::ProRata => return_pro_rata(deps, round, returned, to),
    }
}

/// The `pro_rata` return: each funder other than the creator gets
/// `floor(contribution * returned / pool)` at its own address (or at the
/// refund recipient if the bank now refuses to pay it); the creator's part is
/// the rest, its own share and every rounding remainder, and goes to the
/// refund recipient. Funding closes before quorum and paying opens after it,
/// so every contribution was spent in the same proportion; on cancel nothing
/// was paid and each contributor gets back exactly what it added.
fn return_pro_rata(
    deps: DepsMut,
    round: &RoundInfo,
    returned: Uint128,
    to: Addr,
) -> Result<PoolReturn, ContractError> {
    let mut contributions: Vec<Contribution> = CONTRIBUTIONS
        .prefix(round.id)
        .range(deps.storage, None, None, Order::Ascending)
        .take(MAX_FUNDERS as usize + 1)
        .map(|item| item.map(|(_, contribution)| contribution))
        .collect::<StdResult<_>>()?;
    if contributions.len() > MAX_FUNDERS as usize {
        return Err(StdError::generic_err("a round holds more contributions than it may").into());
    }
    let mut others = Uint128::zero();
    for contribution in contributions.iter_mut() {
        if contribution.funder == round.creator {
            continue;
        }
        let share = contribution
            .amount
            .checked_multiply_ratio(returned, round.pool)
            .map_err(|e| StdError::generic_err(e.to_string()))?;
        others = add(others, share)?;
        contribution.returned = Some(share);
        contribution.returned_to = Some(
            if is_blocked_module_account(deps.api, contribution.funder.as_str()) {
                to.clone()
            } else {
                contribution.funder.clone()
            },
        );
    }
    let creator_part = returned.checked_sub(others).map_err(StdError::from)?;
    let mut payouts: Vec<Payout> = Vec::with_capacity(contributions.len());
    let mut events: Vec<Event> = Vec::with_capacity(contributions.len());
    for contribution in contributions.iter_mut() {
        if contribution.funder == round.creator {
            contribution.returned = Some(creator_part);
            contribution.returned_to = Some(to.clone());
        }
        let (amount, recipient) = match (&contribution.returned, &contribution.returned_to) {
            (Some(amount), Some(recipient)) => (*amount, recipient.clone()),
            _ => return Err(StdError::generic_err("a contribution was left unreturned").into()),
        };
        payouts.push(Payout {
            address: recipient.to_string(),
            amount: Coin {
                denom: round.denom.clone(),
                amount,
            },
        });
        events.push(
            events::event(kind::CONTRIBUTION_RETURNED)
                .add_attribute(key::ROUND_ID, round.id.to_string())
                .add_attribute(key::FUNDER, contribution.funder.as_str())
                .add_attribute(key::CONTRIBUTION, contribution.amount.to_string())
                .add_attribute(key::AMOUNT, amount.to_string())
                .add_attribute(key::TO, recipient.as_str()),
        );
        CONTRIBUTIONS.save(deps.storage, (round.id, &contribution.funder), contribution)?;
    }
    let config = CONFIG.load(deps.storage)?;
    let messages = tab_types::multi_send(deps.api, payouts, config.max_chunk as usize)?
        .into_iter()
        .map(CosmosMsg::Custom)
        .collect();
    Ok(PoolReturn {
        messages,
        returned,
        to,
        events,
    })
}

/// `now < approve_by <= now + 21 days` and
/// `approve_by + 60 s <= pay_by <= approve_by + 7 days`, one error per bound.
fn check_deadlines(now: u64, approve_by: u64, pay_by: u64) -> Result<(), ContractError> {
    if approve_by <= now {
        return Err(ContractError::ApproveByNotAfterNow { approve_by, now });
    }
    let latest_approve_by = now.saturating_add(MAX_APPROVE_WINDOW_SECS);
    if approve_by > latest_approve_by {
        return Err(ContractError::ApproveByTooLate {
            approve_by,
            latest: latest_approve_by,
        });
    }
    let earliest_pay_by = approve_by.saturating_add(MIN_PAY_WINDOW_SECS);
    if pay_by < earliest_pay_by {
        return Err(ContractError::PayWindowTooShort {
            pay_by,
            earliest: earliest_pay_by,
        });
    }
    let latest_pay_by = approve_by.saturating_add(MAX_PAY_WINDOW_SECS);
    if pay_by > latest_pay_by {
        return Err(ContractError::PayWindowTooLong {
            pay_by,
            latest: latest_pay_by,
        });
    }
    Ok(())
}

fn add(a: Uint128, b: Uint128) -> StdResult<Uint128> {
    a.checked_add(b).map_err(StdError::from)
}

/// What one `pay` or `pay_lines` call did, before its messages are built.
#[derive(Default)]
struct Batch {
    payouts: Vec<Payout>,
    /// `tab_line_paid` and `tab_line_skipped`, in the order the lines were processed.
    line_events: Vec<Event>,
    paid_count: u32,
    skipped_count: u32,
    paid_amount: Uint128,
    skipped_amount: Uint128,
}

/// Pays or skips one pending or skipped line from a live read of its payee,
/// keeping the round's `processed`, `paid` and `skipped` in step.
fn process_line(
    round: &mut RoundInfo,
    line: &mut Line,
    lookup: &Lookup,
    batch: &mut Batch,
) -> Result<(), ContractError> {
    let was_pending = match line.state {
        LineState::Pending => true,
        LineState::Skipped { .. } => false,
        LineState::Paid => {
            return Err(ContractError::LineAlreadyPaid { index: line.index });
        }
    };
    match payout_skip_reason(lookup, round, &line.did) {
        None => {
            if was_pending {
                round.processed += 1;
            } else {
                round.skipped = round
                    .skipped
                    .checked_sub(line.amount)
                    .map_err(StdError::from)?;
            }
            round.paid = add(round.paid, line.amount)?;
            batch.paid_amount = add(batch.paid_amount, line.amount)?;
            batch.paid_count += 1;
            batch.line_events.push(
                events::event(kind::LINE_PAID)
                    .add_attribute(key::ROUND_ID, round.id.to_string())
                    .add_attribute(key::INDEX, line.index.to_string())
                    .add_attribute(key::ADDRESS, line.address.as_str())
                    .add_attribute(key::AMOUNT, line.amount.to_string()),
            );
            batch.payouts.push(Payout {
                address: line.address.to_string(),
                amount: Coin {
                    denom: round.denom.clone(),
                    amount: line.amount,
                },
            });
            line.state = LineState::Paid;
        }
        Some(reason) => {
            if was_pending {
                round.processed += 1;
                round.skipped = add(round.skipped, line.amount)?;
            }
            batch.skipped_amount = add(batch.skipped_amount, line.amount)?;
            batch.skipped_count += 1;
            batch.line_events.push(
                events::event(kind::LINE_SKIPPED)
                    .add_attribute(key::ROUND_ID, round.id.to_string())
                    .add_attribute(key::INDEX, line.index.to_string())
                    .add_attribute(key::ADDRESS, line.address.as_str())
                    .add_attribute(key::AMOUNT, line.amount.to_string())
                    .add_attribute(key::REASON, reason.name()),
            );
            line.state = LineState::Skipped { reason };
        }
    }
    Ok(())
}

/// Saves the round and builds the response of a `pay` or `pay_lines` call:
/// the `multi_send` messages, the events and the `PayResult`.
fn finish_payout(deps: DepsMut, action: &str, round: &RoundInfo, batch: Batch) -> ExecResult {
    let config = CONFIG.load(deps.storage)?;
    let messages = tab_types::multi_send(deps.api, batch.payouts, config.max_chunk as usize)?;
    ROUNDS.save(deps.storage, round.id, round)?;

    let done = round.processed == round.line_count;
    let result = PayResult {
        round_id: round.id,
        cursor: round.cursor,
        paid_count: batch.paid_count,
        skipped_count: batch.skipped_count,
        paid_amount: batch.paid_amount,
        skipped_amount: batch.skipped_amount,
        processed: round.processed,
        done,
    };
    let event = events::event(kind::ROUND_PAID)
        .add_attribute(key::ROUND_ID, round.id.to_string())
        .add_attribute(key::CURSOR, round.cursor.to_string())
        .add_attribute(key::PAID_COUNT, batch.paid_count.to_string())
        .add_attribute(key::SKIPPED_COUNT, batch.skipped_count.to_string())
        .add_attribute(key::PAID_AMOUNT, batch.paid_amount.to_string())
        .add_attribute(key::SKIPPED_AMOUNT, batch.skipped_amount.to_string())
        .add_attribute(key::DONE, done.to_string());
    Ok(Response::new()
        .add_messages(messages.into_iter().map(CosmosMsg::Custom))
        .add_attribute("action", action)
        .add_event(event)
        .add_events(batch.line_events)
        .set_data(to_json_binary(&result)?))
}

/// Saves the round and builds the response of a `claim` call: the
/// `multi_send` messages, the events and the `ClaimResult`.
fn finish_claims(deps: DepsMut, round: &RoundInfo, batch: Batch) -> ExecResult {
    let config = CONFIG.load(deps.storage)?;
    let messages = tab_types::multi_send(deps.api, batch.payouts, config.max_chunk as usize)?;
    ROUNDS.save(deps.storage, round.id, round)?;

    let done = round.processed == round.line_count;
    let result = ClaimResult {
        round_id: round.id,
        paid_count: batch.paid_count,
        skipped_count: batch.skipped_count,
        paid_amount: batch.paid_amount,
        skipped_amount: batch.skipped_amount,
        processed: round.processed,
        done,
    };
    let event = events::event(kind::ROUND_CLAIMED)
        .add_attribute(key::ROUND_ID, round.id.to_string())
        .add_attribute(key::PAID_COUNT, batch.paid_count.to_string())
        .add_attribute(key::SKIPPED_COUNT, batch.skipped_count.to_string())
        .add_attribute(key::PAID_AMOUNT, batch.paid_amount.to_string())
        .add_attribute(key::SKIPPED_AMOUNT, batch.skipped_amount.to_string())
        .add_attribute(key::PROCESSED, round.processed.to_string())
        .add_attribute(key::DONE, done.to_string());
    Ok(Response::new()
        .add_messages(messages.into_iter().map(CosmosMsg::Custom))
        .add_attribute("action", "claim")
        .add_event(event)
        .add_events(batch.line_events)
        .set_data(to_json_binary(&result)?))
}

/// A 32-byte hash field, or the error naming it.
fn hash_field(bytes: &HexBinary, field: &str) -> Result<Hash, ContractError> {
    bytes
        .as_slice()
        .try_into()
        .map_err(|_| ContractError::InvalidHash {
            field: field.to_string(),
        })
}

// ---------------------------------------------------------------------- execute

fn create_round(deps: DepsMut, env: Env, info: MessageInfo, new: NewRound) -> ExecResult {
    if !is_valid_denom(&new.denom) {
        return Err(ContractError::InvalidDenom { denom: new.denom });
    }
    let pool = cw_utils::must_pay(&info, &new.denom)?;
    if !is_valid_region(&new.region) {
        return Err(ContractError::InvalidRegion { region: new.region });
    }
    let min_kyc = new.min_kyc.unwrap_or(DEFAULT_MIN_KYC);
    if !(1..=MAX_KYC).contains(&min_kyc) {
        return Err(ContractError::InvalidMinKyc { min_kyc });
    }
    let approver_count = new.approvers.len();
    if approver_count < MIN_QUORUM as usize || approver_count > MAX_APPROVERS {
        return Err(ContractError::InvalidApproverCount {
            got: approver_count,
            min: MIN_QUORUM as usize,
            max: MAX_APPROVERS,
        });
    }
    if new.quorum < MIN_QUORUM || new.quorum as usize > approver_count {
        return Err(ContractError::InvalidQuorum {
            quorum: new.quorum,
            min: MIN_QUORUM,
            approvers: approver_count as u32,
        });
    }
    let now = env.block.time.seconds();
    check_deadlines(now, new.approve_by, new.pay_by)?;
    let refund_to = payable_address(deps.api, &new.refund_to)?;
    if refund_to == env.contract.address {
        return Err(ContractError::RefundToContract);
    }
    if new.title.trim().is_empty() || !is_valid_text(&new.title, TITLE_MAX_LEN) {
        return Err(ContractError::InvalidTitle { max: TITLE_MAX_LEN });
    }
    require_hash(&new.purpose_hash, "purpose_hash")?;

    // Identity last: every read is a query, and the creator may also be an approver.
    let mut ids = MeIdCache::new();
    let creator_did = verified_did(&mut ids, &deps.querier, &info.sender)?;
    let mut approvers: Vec<Approver> = Vec::with_capacity(approver_count);
    for input in &new.approvers {
        let address = deps
            .api
            .addr_validate(input)
            .map_err(|e| ContractError::InvalidAddress {
                address: input.clone(),
                reason: e.to_string(),
            })?;
        let did = verified_did(&mut ids, &deps.querier, &address)?;
        if approvers.iter().any(|a| a.did == did) {
            return Err(ContractError::DuplicateApprover {
                address: address.into_string(),
                did,
            });
        }
        approvers.push(Approver { address, did });
    }

    let id = NEXT_ROUND_ID.load(deps.storage)?;
    let next = id
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("round ids are exhausted"))?;
    NEXT_ROUND_ID.save(deps.storage, &next)?;

    let approver_list = approvers
        .iter()
        .map(|a| a.address.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let round = RoundInfo {
        id,
        creator: info.sender.clone(),
        creator_did,
        region: new.region,
        min_kyc,
        denom: new.denom,
        pool,
        approvers,
        quorum: new.quorum,
        approve_by: new.approve_by,
        pay_by: new.pay_by,
        refund_to,
        title: new.title,
        purpose_hash: new.purpose_hash,
        split_version: 0,
        records_hash: None,
        draft_hash: None,
        split_hash: None,
        line_count: 0,
        total: Uint128::zero(),
        cursor: 0,
        processed: 0,
        paid: Uint128::zero(),
        skipped: Uint128::zero(),
        refunded: Uint128::zero(),
        approvals: 0,
        status: RoundStatus::Open,
        created_at: now,
        mode: new.mode,
        root: None,
        tree_version: None,
        return_rule: ReturnRule::ProRata,
        funders: 1,
    };
    ROUNDS.save(deps.storage, id, &round)?;
    CONTRIBUTIONS.save(
        deps.storage,
        (id, &round.creator),
        &Contribution {
            funder: round.creator.clone(),
            amount: pool,
            returned: None,
            returned_to: None,
        },
    )?;

    let event = events::event(kind::ROUND_CREATED)
        .add_attribute(key::ROUND_ID, id.to_string())
        .add_attribute(key::CREATOR, round.creator.as_str())
        .add_attribute(key::CREATOR_DID, or_none(&round.creator_did))
        .add_attribute(key::REGION, round.region.as_str())
        .add_attribute(key::MIN_KYC, min_kyc.to_string())
        .add_attribute(key::DENOM, round.denom.as_str())
        .add_attribute(key::POOL, pool.to_string())
        .add_attribute(key::APPROVERS, approver_list)
        .add_attribute(key::QUORUM, round.quorum.to_string())
        .add_attribute(key::APPROVE_BY, round.approve_by.to_string())
        .add_attribute(key::PAY_BY, round.pay_by.to_string());
    let mode_event = events::event(kind::ROUND_MODE)
        .add_attribute(key::ROUND_ID, id.to_string())
        .add_attribute(key::MODE, round.mode.name());
    let contribution_event = events::event(kind::ROUND_CONTRIBUTION)
        .add_attribute(key::ROUND_ID, id.to_string())
        .add_attribute(key::FUNDER, round.creator.as_str())
        .add_attribute(key::AMOUNT, pool.to_string())
        .add_attribute(key::CONTRIBUTION, pool.to_string())
        .add_attribute(key::FUNDERS, round.funders.to_string());
    Ok(Response::new()
        .add_attribute("action", "create_round")
        .add_event(event)
        .add_event(mode_event)
        .add_event(contribution_event))
}

fn fund(deps: DepsMut, env: Env, info: MessageInfo, round_id: u64) -> ExecResult {
    let mut round = load_round(deps.storage, round_id)?;
    if !before_quorum(&round) {
        return Err(invalid_status("fund", &round));
    }
    require_approval_window(&round, env.block.time.seconds())?;
    let amount = cw_utils::must_pay(&info, &round.denom)?;
    round.pool = add(round.pool, amount)?;

    // A `pro_rata` round records the contribution, so its share comes back
    // to the sender; a `refund_to` round (created before 0.4.0) keeps its rule.
    let contribution_event = match round.return_rule {
        ReturnRule::RefundTo => None,
        ReturnRule::ProRata => {
            // The share comes back to the sender, so it must be payable.
            if is_blocked_module_account(deps.api, info.sender.as_str()) {
                return Err(ContractError::BlockedRecipient {
                    address: info.sender.into_string(),
                });
            }
            let key = (round_id, &info.sender);
            let contribution = match CONTRIBUTIONS.may_load(deps.storage, key)? {
                Some(mut known) => {
                    known.amount = add(known.amount, amount)?;
                    known
                }
                None => {
                    if round.funders >= MAX_FUNDERS {
                        return Err(ContractError::TooManyFunders { max: MAX_FUNDERS });
                    }
                    round.funders += 1;
                    Contribution {
                        funder: info.sender.clone(),
                        amount,
                        returned: None,
                        returned_to: None,
                    }
                }
            };
            CONTRIBUTIONS.save(deps.storage, key, &contribution)?;
            Some(
                events::event(kind::ROUND_CONTRIBUTION)
                    .add_attribute(key::ROUND_ID, round_id.to_string())
                    .add_attribute(key::FUNDER, info.sender.as_str())
                    .add_attribute(key::AMOUNT, amount.to_string())
                    .add_attribute(key::CONTRIBUTION, contribution.amount.to_string())
                    .add_attribute(key::FUNDERS, round.funders.to_string()),
            )
        }
    };
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::ROUND_FUNDED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::FROM, info.sender.as_str())
        .add_attribute(key::AMOUNT, amount.to_string())
        .add_attribute(key::POOL, round.pool.to_string());
    Ok(Response::new()
        .add_attribute("action", "fund")
        .add_event(event)
        .add_events(contribution_event))
}

fn propose_split(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    records_hash: HexBinary,
    draft_hash: HexBinary,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_creator(&round, &info.sender)?;
    if !before_quorum(&round) {
        return Err(invalid_status("propose a split for", &round));
    }
    require_approval_window(&round, env.block.time.seconds())?;
    require_hash(&records_hash, "records_hash")?;
    require_hash(&draft_hash, "draft_hash")?;

    clear_split(deps.storage, &round)?;
    round.split_version = round
        .split_version
        .checked_add(1)
        .ok_or_else(|| StdError::generic_err("split versions are exhausted"))?;
    round.records_hash = Some(records_hash.clone());
    round.draft_hash = Some(draft_hash.clone());
    round.split_hash = None;
    round.root = None;
    round.tree_version = None;
    round.line_count = 0;
    round.total = Uint128::zero();
    round.approvals = 0;
    round.status = RoundStatus::Drafting;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::SPLIT_PROPOSED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::RECORDS_HASH, records_hash.to_hex())
        .add_attribute(key::DRAFT_HASH, draft_hash.to_hex());
    Ok(Response::new()
        .add_attribute("action", "propose_split")
        .add_event(event))
}

fn append_lines(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    lines: Vec<LineInput>,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_creator(&round, &info.sender)?;
    require_mode("append lines to", &round, RoundMode::Lines)?;
    if round.status != RoundStatus::Drafting {
        return Err(invalid_status("append lines to", &round));
    }
    require_approval_window(&round, env.block.time.seconds())?;
    if lines.is_empty() || lines.len() > MAX_LINES_PER_APPEND {
        return Err(ContractError::InvalidLineCount {
            got: lines.len(),
            max: MAX_LINES_PER_APPEND,
        });
    }
    let first_index = round.line_count;
    let count = lines.len() as u32;
    if first_index + count > MAX_LINES {
        return Err(ContractError::TooManyLines { max: MAX_LINES });
    }

    let mut ids = MeIdCache::new();
    for (index, input) in (first_index..).zip(lines) {
        let address = payable_address(deps.api, &input.address)?;
        if input.amount.is_zero() {
            return Err(ContractError::ZeroAmount {
                address: address.into_string(),
            });
        }
        require_hash(&input.note_hash, "note_hash")?;
        if let Some(line) = PAYEE_ADDRESSES.may_load(deps.storage, (round_id, &address))? {
            return Err(ContractError::DuplicateAddress {
                address: address.into_string(),
                line,
            });
        }
        let lookup = ids.get(&deps.querier, address.as_str())?;
        let did = payee_did(lookup, &round, &address)?;
        if let Some(line) = PAYEE_DIDS.may_load(deps.storage, (round_id, did.as_str()))? {
            return Err(ContractError::DuplicatePayee {
                address: address.into_string(),
                did,
                line,
            });
        }
        PAYEE_DIDS.save(deps.storage, (round_id, did.as_str()), &index)?;
        PAYEE_ADDRESSES.save(deps.storage, (round_id, &address), &index)?;
        round.total = add(round.total, input.amount)?;
        LINES.save(
            deps.storage,
            (round_id, index),
            &Line {
                index,
                address,
                did,
                amount: input.amount,
                note_hash: input.note_hash,
                state: LineState::Pending,
            },
        )?;
    }
    round.line_count = first_index + count;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::LINES_APPENDED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::FIRST_INDEX, first_index.to_string())
        .add_attribute(key::COUNT, count.to_string())
        .add_attribute(key::TOTAL, round.total.to_string());
    Ok(Response::new()
        .add_attribute("action", "append_lines")
        .add_event(event))
}

fn seal_split(deps: DepsMut, env: Env, info: MessageInfo, round_id: u64) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_creator(&round, &info.sender)?;
    require_mode("seal lines of", &round, RoundMode::Lines)?;
    if round.status != RoundStatus::Drafting {
        return Err(invalid_status("seal", &round));
    }
    require_approval_window(&round, env.block.time.seconds())?;
    if round.line_count == 0 {
        return Err(ContractError::EmptySplit);
    }
    if round.total > round.pool {
        return Err(ContractError::SplitExceedsPool {
            total: round.total,
            pool: round.pool,
        });
    }

    let lines: Vec<Line> = LINES
        .prefix(round_id)
        .range(deps.storage, None, None, Order::Ascending)
        .map(|item| item.map(|(_, line)| line))
        .collect::<StdResult<_>>()?;
    if lines.len() != round.line_count as usize {
        return Err(StdError::generic_err("stored lines do not match the line count").into());
    }
    let parts: Vec<(&str, Uint128, &HexBinary)> = lines
        .iter()
        .map(|line| (line.address.as_str(), line.amount, &line.note_hash))
        .collect();
    let hash = HexBinary::from(split_hash(round_id, round.split_version, &parts));
    round.split_hash = Some(hash.clone());
    round.status = RoundStatus::Sealed;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::SPLIT_SEALED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::SPLIT_HASH, hash.to_hex())
        .add_attribute(key::LINE_COUNT, round.line_count.to_string())
        .add_attribute(key::TOTAL, round.total.to_string());
    Ok(Response::new()
        .add_attribute("action", "seal_split")
        .add_event(event))
}

fn seal_tree(deps: DepsMut, env: Env, info: MessageInfo, seal: SealedTree) -> ExecResult {
    let SealedTree {
        round_id,
        root,
        line_count,
        total,
        tree_version,
        top_hash,
    } = seal;
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_creator(&round, &info.sender)?;
    require_mode("seal a tree for", &round, RoundMode::Merkle)?;
    if round.status != RoundStatus::Drafting {
        return Err(invalid_status("seal", &round));
    }
    require_approval_window(&round, env.block.time.seconds())?;
    let root_hash = hash_field(&root, "root")?;
    if line_count == 0 || line_count > MAX_TREE_LINES {
        return Err(ContractError::InvalidTreeSize {
            got: line_count,
            max: MAX_TREE_LINES,
        });
    }
    if total.is_zero() {
        return Err(ContractError::ZeroTotal);
    }
    if total > round.pool {
        return Err(ContractError::SplitExceedsPool {
            total,
            pool: round.pool,
        });
    }

    let version = tree_version.unwrap_or(1);
    let hash = match (version, &top_hash) {
        (1, None) => {
            merkle::tree_split_hash(round_id, round.split_version, &root_hash, line_count, total)
        }
        (1, Some(_)) => return Err(ContractError::UnexpectedTopHash),
        (2, None) => return Err(ContractError::MissingTopHash),
        (2, Some(top)) => {
            // The root must commit to the stated total: then the total is
            // fixed with the root, and claims check every sum below it.
            let top = hash_field(top, "top_hash")?;
            if v2::root_of(&top, total) != root_hash {
                return Err(ContractError::RootNotOverTotal { total });
            }
            v2::tree_split_hash(round_id, round.split_version, &root_hash, line_count, total)
        }
        (other, _) => return Err(ContractError::InvalidTreeVersion { version: other }),
    };
    let hash = HexBinary::from(hash);
    round.root = Some(root.clone());
    round.tree_version = Some(version);
    round.line_count = line_count;
    round.total = total;
    round.split_hash = Some(hash.clone());
    round.status = RoundStatus::Sealed;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::TREE_SEALED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::ROOT, root.to_hex())
        .add_attribute(key::SPLIT_HASH, hash.to_hex())
        .add_attribute(key::LINE_COUNT, line_count.to_string())
        .add_attribute(key::TOTAL, total.to_string());
    let version_event = events::event(kind::TREE_VERSION)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::TREE_VERSION, version.to_string())
        .add_attribute(
            key::TOP_HASH,
            top_hash.map_or_else(|| events::NONE.to_string(), |top| top.to_hex()),
        );
    Ok(Response::new()
        .add_attribute("action", "seal_tree")
        .add_event(event)
        .add_event(version_event))
}

fn approve_split(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    hash: HexBinary,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    if round.status != RoundStatus::Sealed {
        return Err(invalid_status("approve", &round));
    }
    let now = env.block.time.seconds();
    require_approval_window(&round, now)?;
    let approver = round
        .approvers
        .iter()
        .find(|a| a.address == info.sender)
        .cloned()
        .ok_or_else(|| ContractError::NotApprover {
            address: info.sender.to_string(),
        })?;
    if round.split_hash.as_ref() != Some(&hash) {
        return Err(ContractError::SplitHashMismatch);
    }
    let mut ids = MeIdCache::new();
    let live_did = verified_did(&mut ids, &deps.querier, &info.sender)?;
    if live_did != approver.did {
        return Err(ContractError::ApproverDidChanged {
            address: info.sender.into_string(),
            recorded: approver.did,
            live: live_did,
        });
    }
    let key = (round_id, round.split_version, approver.did.as_str());
    if APPROVALS.has(deps.storage, key) {
        return Err(ContractError::AlreadyApproved {
            split_version: round.split_version,
        });
    }
    APPROVALS.save(
        deps.storage,
        key,
        &Approval {
            address: approver.address.clone(),
            did: approver.did.clone(),
            split_version: round.split_version,
            approved_at: now,
        },
    )?;
    round.approvals += 1;
    let mut dropped_events: Vec<Event> = Vec::new();
    if round.approvals >= round.quorum {
        // Every approval that makes up the quorum must still come from a
        // verified person holding the DID recorded for that approver. A stale
        // one is dropped, so it never blocks the live approvers; the sender
        // was read above, so this reads at most 8 more.
        let approved: Vec<Approval> = APPROVALS
            .prefix((round_id, round.split_version))
            .range(deps.storage, None, None, Order::Ascending)
            .map(|item| item.map(|(_, approval)| approval))
            .collect::<StdResult<_>>()?;
        for approval in approved {
            let reason = match verified_did(&mut ids, &deps.querier, &approval.address) {
                Ok(did) if did == approval.did => continue,
                Ok(_) => "other_did",
                Err(ContractError::NoMeId { .. }) => "no_id",
                Err(ContractError::MeIdInactive { .. }) => "inactive",
                Err(ContractError::KycTooLow { .. }) => "kyc",
                Err(other) => return Err(other),
            };
            APPROVALS.remove(
                deps.storage,
                (round_id, round.split_version, approval.did.as_str()),
            );
            round.approvals = round
                .approvals
                .checked_sub(1)
                .ok_or_else(|| StdError::generic_err("approval count is out of step"))?;
            dropped_events.push(
                events::event(kind::APPROVAL_DROPPED)
                    .add_attribute(key::ROUND_ID, round_id.to_string())
                    .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
                    .add_attribute(key::APPROVER, approval.address.as_str())
                    .add_attribute(key::DID, or_none(&approval.did))
                    .add_attribute(key::REASON, reason)
                    .add_attribute(key::APPROVALS, round.approvals.to_string()),
            );
        }
    }
    let quorum_reached = round.approvals >= round.quorum;
    if quorum_reached {
        round.status = RoundStatus::Approved;
    }
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::SPLIT_APPROVED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::APPROVER, approver.address.as_str())
        .add_attribute(key::DID, or_none(&approver.did))
        .add_attribute(key::APPROVALS, round.approvals.to_string())
        .add_attribute(key::QUORUM_REACHED, quorum_reached.to_string());
    Ok(Response::new()
        .add_attribute("action", "approve_split")
        .add_events(dropped_events)
        .add_event(event))
}

fn revoke_approval(deps: DepsMut, info: MessageInfo, round_id: u64) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    if round.status != RoundStatus::Sealed {
        return Err(invalid_status("revoke an approval of", &round));
    }
    let approver = round
        .approvers
        .iter()
        .find(|a| a.address == info.sender)
        .cloned()
        .ok_or_else(|| ContractError::NotApprover {
            address: info.sender.to_string(),
        })?;
    let key = (round_id, round.split_version, approver.did.as_str());
    if !APPROVALS.has(deps.storage, key) {
        return Err(ContractError::NotApproved);
    }
    APPROVALS.remove(deps.storage, key);
    round.approvals = round
        .approvals
        .checked_sub(1)
        .ok_or_else(|| StdError::generic_err("approval count is out of step"))?;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::APPROVAL_REVOKED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::SPLIT_VERSION, round.split_version.to_string())
        .add_attribute(key::APPROVER, approver.address.as_str())
        .add_attribute(key::DID, or_none(&approver.did))
        .add_attribute(key::APPROVALS, round.approvals.to_string());
    Ok(Response::new()
        .add_attribute("action", "revoke_approval")
        .add_event(event))
}

fn pay(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    limit: Option<u32>,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_mode("pay", &round, RoundMode::Lines)?;
    require_pay_window("pay", &round, env.block.time.seconds())?;
    let limit = limit.unwrap_or(MAX_PAY_PER_CALL);
    if limit == 0 || limit > MAX_PAY_PER_CALL {
        return Err(ContractError::InvalidLimit {
            got: limit,
            max: MAX_PAY_PER_CALL,
        });
    }
    // Every line before the cursor is processed, so a pending line, if any, is at or after it.
    if round.processed >= round.line_count {
        return Err(ContractError::NothingToPay);
    }

    let mut ids = MeIdCache::new();
    let mut batch = Batch::default();
    let mut index = round.cursor;
    let mut handled = 0u32;
    while index < round.line_count && handled < limit {
        let mut line = LINES.load(deps.storage, (round_id, index))?;
        index += 1;
        if line.state != LineState::Pending {
            // Already paid or skipped by `pay_lines`.
            continue;
        }
        let lookup = ids.get(&deps.querier, line.address.as_str())?;
        process_line(&mut round, &mut line, lookup, &mut batch)?;
        LINES.save(deps.storage, (round_id, line.index), &line)?;
        handled += 1;
    }
    round.cursor = index;
    finish_payout(deps, "pay", &round, batch)
}

fn pay_lines(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    indices: Vec<u32>,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_mode("pay lines of", &round, RoundMode::Lines)?;
    require_pay_window("pay lines of", &round, env.block.time.seconds())?;
    if indices.is_empty() || indices.len() > MAX_PAY_PER_CALL as usize {
        return Err(ContractError::InvalidIndexCount {
            got: indices.len(),
            max: MAX_PAY_PER_CALL as usize,
        });
    }
    let mut seen = BTreeSet::new();
    for &index in &indices {
        if index >= round.line_count {
            return Err(ContractError::LineNotFound { index });
        }
        if !seen.insert(index) {
            return Err(ContractError::DuplicateIndex { index });
        }
    }

    let mut ids = MeIdCache::new();
    let mut batch = Batch::default();
    let mut handled = 0u32;
    for index in indices {
        let mut line = LINES.load(deps.storage, (round_id, index))?;
        if line.state == LineState::Paid {
            // Paid since the keeper built its list; passed over, as `pay` does.
            continue;
        }
        let lookup = ids.get(&deps.querier, line.address.as_str())?;
        process_line(&mut round, &mut line, lookup, &mut batch)?;
        LINES.save(deps.storage, (round_id, index), &line)?;
        handled += 1;
    }
    if handled == 0 {
        return Err(ContractError::NothingToPay);
    }
    finish_payout(deps, "pay_lines", &round, batch)
}

/// The line one claim proves, after checking its fields and its proof
/// against the sealed root. The line's state is left `pending`.
fn proven_line(
    api: &dyn Api,
    round: &RoundInfo,
    root: &Hash,
    input: ClaimInput,
) -> Result<Line, ContractError> {
    let index = input.index;
    let address = api
        .addr_validate(&input.address)
        .map_err(|e| ContractError::InvalidAddress {
            address: input.address.clone(),
            reason: e.to_string(),
        })?;
    if input.amount.is_zero() {
        return Err(ContractError::ZeroAmount {
            address: address.into_string(),
        });
    }
    if input.did.trim().is_empty() || !is_valid_text(&input.did, MAX_DID_LEN) {
        return Err(ContractError::InvalidDid {
            index,
            max: MAX_DID_LEN,
        });
    }
    let note_hash = hash_field(&input.note_hash, "note_hash")?;
    let line = LeafLine {
        round_id: round.id,
        split_version: round.split_version,
        index,
        address: address.as_str(),
        did: &input.did,
        amount: input.amount,
        note_hash: &note_hash,
    };
    // The contract hashes the leaf from the claimed line itself; a leaf hash
    // or a leaf sum is never taken from the claimant.
    let proven = match round.tree_version.unwrap_or(1) {
        1 => {
            let proof: Vec<Hash> = input
                .proof
                .iter()
                .map(|hash| hash.as_slice().try_into())
                .collect::<Result<_, _>>()
                .map_err(|_| ContractError::InvalidProof { index })?;
            merkle::verify(
                root,
                round.line_count,
                &merkle::leaf_hash(&line),
                index,
                &proof,
            )
        }
        2 => {
            let proof: Vec<v2::Value> = input
                .proof
                .iter()
                .map(|value| v2::Value::from_bytes(value.as_slice()))
                .collect::<Option<_>>()
                .ok_or(ContractError::InvalidProof { index })?;
            v2::verify(
                root,
                round.total,
                round.line_count,
                &v2::leaf(&line),
                index,
                &proof,
            )
        }
        other => return Err(ContractError::InvalidTreeVersion { version: other }),
    };
    if !proven {
        return Err(ContractError::InvalidProof { index });
    }
    Ok(Line {
        index,
        address,
        did: input.did,
        amount: input.amount,
        note_hash: input.note_hash,
        state: LineState::Pending,
    })
}

fn claim(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    round_id: u64,
    claims: Vec<ClaimInput>,
) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_mode("claim from", &round, RoundMode::Merkle)?;
    require_pay_window("claim from", &round, env.block.time.seconds())?;
    if claims.is_empty() || claims.len() > MAX_CLAIMS_PER_CALL {
        return Err(ContractError::InvalidClaimCount {
            got: claims.len(),
            max: MAX_CLAIMS_PER_CALL,
        });
    }
    let root = round
        .root
        .as_ref()
        .and_then(|root| Hash::try_from(root.as_slice()).ok())
        .ok_or_else(|| StdError::generic_err("an approved Merkle round has no root"))?;
    let mut seen = BTreeSet::new();
    for input in &claims {
        if input.index >= round.line_count {
            return Err(ContractError::LineNotFound { index: input.index });
        }
        if !seen.insert(input.index) {
            return Err(ContractError::DuplicateIndex { index: input.index });
        }
    }

    let mut ids = MeIdCache::new();
    let mut batch = Batch::default();
    let mut handled = 0u32;
    for input in claims {
        let mut line = proven_line(deps.api, &round, &root, input)?;
        let key = (round_id, line.index);
        match CLAIMS.may_load(deps.storage, key)? {
            // Paid since the claimant built its list; passed over, as `pay_lines` does.
            Some(LineState::Paid) => continue,
            Some(state) => line.state = state,
            None => {}
        }
        if is_blocked_module_account(deps.api, line.address.as_str()) {
            return Err(ContractError::BlockedRecipient {
                address: line.address.into_string(),
            });
        }
        let lookup = ids.get(&deps.querier, line.address.as_str())?;
        if payout_skip_reason(lookup, &round, &line.did).is_none() {
            // Eligible: a DID is paid once per round, even if the tree lists it twice.
            if let Some(other) = PAID_DIDS.may_load(deps.storage, (round_id, line.did.as_str()))? {
                return Err(ContractError::DuplicatePayee {
                    address: line.address.into_string(),
                    did: line.did,
                    line: other,
                });
            }
            // And an address once per round: a leaf for an address already paid
            // at another leaf (under another DID, after the ME ID on it changed)
            // is passed over and stays as it was, as a paid leaf is.
            if PAID_ADDRESSES.has(deps.storage, (round_id, &line.address)) {
                continue;
            }
        }
        process_line(&mut round, &mut line, lookup, &mut batch)?;
        // `paid + skipped` only grows on a leaf's first processing; it never
        // passes the sealed total, which never passes the pool, so every exit
        // (`close_round`, `cancel_round`) can always return `pool - paid`.
        if add(round.paid, round.skipped)? > round.total {
            return Err(ContractError::ClaimsExceedTotal { total: round.total });
        }
        if line.state == LineState::Paid {
            PAID_DIDS.save(deps.storage, (round_id, line.did.as_str()), &line.index)?;
            PAID_ADDRESSES.save(deps.storage, (round_id, &line.address), &line.index)?;
        }
        CLAIMS.save(deps.storage, key, &line.state)?;
        handled += 1;
    }
    if handled == 0 {
        return Err(ContractError::NothingToPay);
    }
    finish_claims(deps, &round, batch)
}

fn close_round(mut deps: DepsMut, env: Env, info: MessageInfo, round_id: u64) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    let now = env.block.time.seconds();
    let opens_at = match round.status {
        RoundStatus::Open | RoundStatus::Drafting | RoundStatus::Sealed => round.approve_by,
        // Early close only when nothing is left to retry: a skipped payee keeps
        // its chance to be paid by `pay_lines` until `pay_by`.
        RoundStatus::Approved if round.processed >= round.line_count && round.skipped.is_zero() => {
            now
        }
        RoundStatus::Approved => round.pay_by,
        RoundStatus::Closed | RoundStatus::Cancelled => {
            return Err(invalid_status("close", &round));
        }
    };
    if now < opens_at {
        return Err(ContractError::CannotCloseYet { from: opens_at });
    }
    let back = return_pool(deps.branch(), &mut round)?;
    round.status = RoundStatus::Closed;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::ROUND_CLOSED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::RETURNED, back.returned.to_string())
        .add_attribute(key::SKIPPED, round.skipped.to_string())
        .add_attribute(key::REFUND_TO, back.to.as_str());
    Ok(Response::new()
        .add_messages(back.messages)
        .add_attribute("action", "close_round")
        .add_event(event)
        .add_events(back.events))
}

fn cancel_round(mut deps: DepsMut, info: MessageInfo, round_id: u64) -> ExecResult {
    cw_utils::nonpayable(&info)?;
    let mut round = load_round(deps.storage, round_id)?;
    require_creator(&round, &info.sender)?;
    if !before_quorum(&round) {
        return Err(invalid_status("cancel", &round));
    }
    let back = return_pool(deps.branch(), &mut round)?;
    round.status = RoundStatus::Cancelled;
    ROUNDS.save(deps.storage, round_id, &round)?;

    let event = events::event(kind::ROUND_CANCELLED)
        .add_attribute(key::ROUND_ID, round_id.to_string())
        .add_attribute(key::RETURNED, back.returned.to_string())
        .add_attribute(key::SKIPPED, round.skipped.to_string())
        .add_attribute(key::REFUND_TO, back.to.as_str());
    Ok(Response::new()
        .add_messages(back.messages)
        .add_attribute("action", "cancel_round")
        .add_event(event)
        .add_events(back.events))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_parse_and_order() {
        assert_eq!(parse_version("0.1.0").unwrap(), (0, 1, 0));
        assert!(parse_version("1.10.0").unwrap() > parse_version("1.9.7").unwrap());
        for bad in ["", "1", "1.2", "1.2.3.4", "1.x.3", "1.2.3-rc1"] {
            assert_eq!(
                parse_version(bad),
                Err(ContractError::InvalidVersion {
                    version: bad.to_string()
                }),
                "{bad:?}"
            );
        }
    }
}
