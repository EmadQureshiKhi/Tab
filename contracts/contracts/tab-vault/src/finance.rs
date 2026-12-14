//! Advances, money coming back from tab-book, losses and payments to services.

use cosmwasm_std::{
    coins, Addr, Api, BankMsg, CosmosMsg, DepsMut, Env, Event, MessageInfo, Response, StdResult,
    Storage, Uint128,
};
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::MIN_FINANCE_BPS;
use tab_types::common::is_valid_service_id;
use tab_types::events::{key as k, kind, NONE};
use tab_types::vault::{LossCause, WrittenDown, HOOK_FILL_BATCHES};

use crate::emit::Ev;
use crate::error::ContractError;
use crate::math::{bps_floor, split, terms, Split};
use crate::peers;
use crate::queue::{self, Filled};
use crate::shares;
use crate::state::{
    Config, Pool, Position, PriceRecord, ServiceExposure, WriteDownRecord, BATCHES, CONFIG, DIDS,
    DISPUTE_LOSSES, EPOCH, POOL, POSITIONS, PRICES, PRICE_COUNT, QUEUE, SERVICES, WRITE_DOWNS,
};

type Res = Result<Response, ContractError>;

// ------------------------------------------------------------------ shared

fn load_service(storage: &dyn Storage, service_id: &str) -> StdResult<ServiceExposure> {
    Ok(SERVICES.may_load(storage, service_id)?.unwrap_or_default())
}

fn save_service(storage: &mut dyn Storage, service_id: &str, s: &ServiceExposure) -> StdResult<()> {
    if *s == ServiceExposure::default() {
        SERVICES.remove(storage, service_id);
        Ok(())
    } else {
        SERVICES.save(storage, service_id, s)
    }
}

fn add_did(storage: &mut dyn Storage, did: &str, amount: Uint128) -> StdResult<()> {
    let now = DIDS.may_load(storage, did)?.unwrap_or_default();
    DIDS.save(storage, did, &(now + amount))
}

fn sub_did(storage: &mut dyn Storage, did: &str, amount: Uint128) -> StdResult<()> {
    let left = DIDS
        .may_load(storage, did)?
        .unwrap_or_default()
        .saturating_sub(amount);
    if left.is_zero() {
        DIDS.remove(storage, did);
        Ok(())
    } else {
        DIDS.save(storage, did, &left)
    }
}

fn save_position(storage: &mut dyn Storage, key: (&str, &str), p: &Position) -> StdResult<()> {
    if p.face.is_zero() {
        POSITIONS.remove(storage, key);
        Ok(())
    } else {
        POSITIONS.save(storage, key, p)
    }
}

/// Saves a realised share price point: one per block, the latest wins.
pub fn record_price(storage: &mut dyn Storage, env: &Env) -> StdResult<()> {
    let pool = POOL.load(storage)?;
    let queue = QUEUE.load(storage)?;
    let record = PriceRecord {
        at: env.block.time.seconds(),
        height: env.block.height,
        total_assets: pool.total_assets(),
        total_shares: queue::total_shares(storage, &queue)?,
    };
    let count = PRICE_COUNT.may_load(storage)?.unwrap_or_default();
    if count > 0 {
        let last = PRICES.load(storage, count - 1)?;
        if last.height == record.height {
            return PRICES.save(storage, count - 1, &record);
        }
    }
    PRICES.save(storage, count, &record)?;
    PRICE_COUNT.save(storage, &(count + 1))
}

/// The event for a fill, if it filled anything.
pub fn fill_event(storage: &dyn Storage, filled: &Filled) -> StdResult<Option<Event>> {
    if filled.batches == 0 {
        return Ok(None);
    }
    let pool = POOL.load(storage)?;
    let queue = QUEUE.load(storage)?;
    Ok(Some(
        Ev::new(kind::VAULT_QUEUE_FILLED)
            .a(k::BATCHES, filled.batches.to_string())
            .a(k::SHARES, filled.shares.to_string())
            .a(k::CASH, filled.cash.to_string())
            .a(k::QUEUED, queue.shares.to_string())
            .a(k::IDLE, pool.idle.to_string())
            .done(),
    ))
}

/// Fills the queue and adds the event, if any, to `response`.
pub fn fill_into(storage: &mut dyn Storage, max_batches: u32, response: Response) -> Res {
    let filled = queue::fill(storage, max_batches)?;
    Ok(match fill_event(storage, &filled)? {
        Some(event) => response.add_event(event),
        None => response,
    })
}

/// Whether `address` is one of the Tab contracts, which are never paid as a service.
fn is_tab_contract(config: &Config, vault: &Addr, listed: &[Addr], address: &Addr) -> bool {
    address == vault
        || *address == config.book
        || *address == config.bond
        || *address == config.registry
        || listed.contains(address)
}

/// Where a service is paid: its collection address for the vault's denom,
/// or its owner (a verified main address) when that address is missing, a
/// module account the bank refuses to pay, or a Tab contract.
fn payee(
    api: &dyn Api,
    config: &Config,
    vault: &Addr,
    listed: &[Addr],
    service: &peers::Service,
    collection: Option<Addr>,
) -> Addr {
    match collection {
        Some(address)
            if !is_blocked_module_account(api, address.as_str())
                && !is_tab_contract(config, vault, listed, &address) =>
        {
            address
        }
        _ => service.owner.clone(),
    }
}

fn pay(to: &Addr, amount: Uint128, denom: &str) -> CosmosMsg {
    CosmosMsg::Bank(BankMsg::Send {
        to_address: to.to_string(),
        amount: coins(amount.u128(), denom),
    })
}

// ------------------------------------------------------------------ advance

pub fn advance(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    did: String,
    denom: String,
    through_seq: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    if denom != config.denom {
        return Err(ContractError::WrongDenom {
            expected: config.denom,
            got: denom,
        });
    }
    if !is_valid_service_id(&service_id) {
        return Err(ContractError::invalid("service_id", "not a service id"));
    }
    if did.is_empty() {
        return Err(ContractError::invalid("did", "empty"));
    }
    let me = env.contract.address.clone();
    // Both peers must route to this vault, or a settlement would pay someone
    // else and a loss could not be taken from the Bond.
    if peers::book_vault(&deps.querier, &config.book)?.as_ref() != Some(&me) {
        return Err(ContractError::VaultNotWired {
            contract: config.book.to_string(),
        });
    }
    if peers::bond_vault(&deps.querier, &config.bond)?.as_ref() != Some(&me) {
        return Err(ContractError::VaultNotWired {
            contract: config.bond.to_string(),
        });
    }

    let bill = peers::billing(&deps.querier, &config.registry, &service_id, &config.denom)?;
    let service = bill
        .service
        .clone()
        .ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.clone(),
        })?;
    if info.sender != service.operator && info.sender != service.owner {
        return Err(ContractError::unauthorized(
            "only the service's owner or operator may take an advance",
        ));
    }
    if service.tier != "curated" {
        return Err(ContractError::NotCurated { service_id });
    }
    if bill.paused {
        return Err(ContractError::ServicePaused { service_id });
    }

    let owner = peers::owner(&deps.querier, &config.book, &did)?;
    if owner.delinquent_tabs > 0 {
        return Err(ContractError::PersonDelinquent {});
    }
    if owner.frozen {
        return Err(ContractError::PersonFrozen {});
    }
    let key = (did.as_str(), service_id.as_str());
    let existing = POSITIONS.may_load(deps.storage, key)?;
    if existing.as_ref().is_some_and(|p| p.written_down.is_some()) {
        return Err(ContractError::WrittenDown {});
    }

    let tab = peers::tab(
        &deps.querier,
        &config.book,
        &did,
        &service_id,
        &config.denom,
    )?;
    let floor = tab.financed_seq.max(tab.settled_seq);
    if through_seq <= floor || through_seq > tab.last_seq {
        return Err(ContractError::InvalidRange {
            through_seq,
            floor,
            last_seq: tab.last_seq,
        });
    }
    // `due - financed` is exactly what is open, undisputed and not prepaid
    // in `floor + 1 ..= through_seq`: `financed` covers the range up to the
    // tab's `financed_seq` and is zero when that is at or below `settled_seq`.
    let due = peers::due(
        &deps.querier,
        &config.book,
        &did,
        &service_id,
        &config.denom,
        through_seq,
    )?;
    let face = due.due.checked_sub(due.financed)?;
    // tab-book refuses financing that pays the service less than
    // MIN_FINANCE_BPS of face; so does the vault, before asking.
    let min = face
        .multiply_ratio(MIN_FINANCE_BPS, 10_000u128)
        .max(Uint128::one());
    let Some(t) = terms(face, &config.params)?.filter(|t| t.paid >= min) else {
        return Err(ContractError::NothingToAdvance { face });
    };

    let mut pool = POOL.load(deps.storage)?;
    let queue_state = QUEUE.load(deps.storage)?;
    if !queue_state.shares.is_zero() {
        return Err(ContractError::QueueWaiting {});
    }
    if pool.idle < t.paid {
        return Err(ContractError::InsufficientIdle {
            needed: t.paid,
            idle: pool.idle,
        });
    }
    let mut svc = load_service(deps.storage, &service_id)?;
    let free = peers::free_bond(&deps.querier, &config.bond, &service_id, &config.denom)?;
    let allowed = bps_floor(free, config.params.bond_cover_bps)?;
    let exposure_after = svc.advanced + svc.clawback + t.paid;
    if exposure_after > allowed {
        return Err(ContractError::BondCoverExceeded {
            allowed,
            after: exposure_after,
        });
    }
    let did_now = DIDS.may_load(deps.storage, &did)?.unwrap_or_default();
    let did_allowed = bps_floor(pool.total_assets(), config.params.did_cap_bps)?;
    if did_now + t.paid > did_allowed {
        return Err(ContractError::DidCapExceeded {
            allowed: did_allowed,
            after: did_now + t.paid,
        });
    }

    let now = env.block.time.seconds();
    let mut position = existing.unwrap_or(Position {
        face: Uint128::zero(),
        principal: Uint128::zero(),
        discount: Uint128::zero(),
        holdback: Uint128::zero(),
        through_seq: 0,
        first_advanced_at: now,
        last_advanced_at: now,
        written_down: None,
    });
    position.face += face;
    position.principal += t.paid;
    position.discount += t.discount;
    position.holdback += t.holdback;
    position.through_seq = through_seq;
    position.last_advanced_at = now;
    POSITIONS.save(deps.storage, key, &position)?;
    pool.idle -= t.paid;
    pool.advanced += t.paid;
    POOL.save(deps.storage, &pool)?;
    svc.advanced += t.paid;
    svc.holdback += t.holdback;
    save_service(deps.storage, &service_id, &svc)?;
    add_did(deps.storage, &did, t.paid)?;

    Ok(Response::new()
        .add_message(peers::set_financed(
            &config.book,
            &did,
            &service_id,
            &config.denom,
            through_seq,
            t.paid,
        )?)
        .add_event(
            Ev::new(kind::VAULT_ADVANCED)
                .a(k::DID, &did)
                .a(k::SERVICE_ID, &service_id)
                .a(k::FROM_SEQ, (floor + 1).to_string())
                .a(k::THROUGH_SEQ, through_seq.to_string())
                .a(k::FACE, face.to_string())
                .a(k::ADVANCE, t.advance.to_string())
                .a(k::DISCOUNT, t.discount.to_string())
                .a(k::PAID, t.paid.to_string())
                .a(k::HOLDBACK, t.holdback.to_string())
                .done(),
        ))
}

// ------------------------------------------------------------------ hooks

/// Where money from tab-book came from.
#[derive(Clone, Copy)]
pub enum Source {
    Settlement,
    DisputeRelease,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Source::Settlement => "settlement",
            Source::DisputeRelease => "dispute_release",
        }
    }
}

#[derive(Default)]
struct Collected {
    principal: Uint128,
    income: Uint128,
    fee: Uint128,
    holdback: Uint128,
    clawback: Uint128,
    to_lenders: Uint128,
    to_service: Uint128,
}

/// `on_settlement` and `on_dispute_release`. Runs inside a person's settle or
/// a dispute's release, so it reads nothing outside the vault, uses
/// saturating arithmetic on its counters, and treats money it cannot match
/// to a financed tab as owed to the service: it never fails for anything
/// tab-book sends.
#[allow(clippy::too_many_arguments)]
pub fn collect(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    seq: u64,
    source: Source,
) -> Res {
    let config = CONFIG.load(deps.storage)?;
    if info.sender != config.book {
        return Err(ContractError::unauthorized(
            "only tab-book sends settlements and dispute releases",
        ));
    }
    let amount: Uint128 = info
        .funds
        .iter()
        .filter(|c| c.denom == config.denom)
        .map(|c| c.amount)
        .fold(Uint128::zero(), |a, b| a.saturating_add(b));
    let mut pool = POOL.load(deps.storage)?;
    let mut svc = load_service(deps.storage, &service_id)?;
    let key = (did.as_str(), service_id.as_str());
    let mut out = Collected::default();
    let mut messages = vec![];

    match POSITIONS.may_load(deps.storage, key)? {
        None => out.to_service = amount,
        Some(mut position) => match position.written_down.clone() {
            None => {
                // `split` cannot fail for a part within face; were it ever
                // to, the money is matched to nothing and owed to the service.
                let (part, s) = match split(
                    amount.min(position.face),
                    position.face,
                    position.principal,
                    position.discount,
                    position.holdback,
                ) {
                    Ok(s) => (amount.min(position.face), s),
                    Err(_) => (Uint128::zero(), Split::default()),
                };
                let fee = bps_floor(s.discount, config.params.treasury_share_bps)
                    .unwrap_or_default()
                    .min(s.discount);
                let income = s.discount - fee;
                let clawback = s.holdback.min(svc.clawback);
                pool.idle = pool
                    .idle
                    .saturating_add(s.principal)
                    .saturating_add(income)
                    .saturating_add(clawback);
                pool.advanced = pool.advanced.saturating_sub(s.principal);
                pool.clawback = pool.clawback.saturating_sub(clawback);
                pool.income = pool.income.saturating_add(income);
                svc.advanced = svc.advanced.saturating_sub(s.principal);
                svc.holdback = svc.holdback.saturating_sub(s.holdback);
                svc.clawback -= clawback;
                sub_did(deps.storage, &did, s.principal)?;
                position.face = position.face.saturating_sub(part);
                position.principal = position.principal.saturating_sub(s.principal);
                position.discount = position.discount.saturating_sub(s.discount);
                position.holdback = position.holdback.saturating_sub(s.holdback);
                save_position(deps.storage, key, &position)?;
                if !fee.is_zero() {
                    messages.push(pay(&config.treasury, fee, &config.denom));
                }
                out.principal = s.principal;
                out.income = income;
                out.fee = fee;
                out.holdback = s.holdback;
                out.clawback = clawback;
                out.to_service = (s.holdback - clawback).saturating_add(amount - part);
            }
            Some(mut written) => {
                let to_lenders = amount.min(written.owed_to_lenders);
                written.owed_to_lenders -= to_lenders;
                if let Some(id) = written.write_down_id {
                    if let Some(mut record) = WRITE_DOWNS.may_load(deps.storage, id)? {
                        record.recovered = record.recovered.saturating_add(to_lenders);
                        WRITE_DOWNS.save(deps.storage, id, &record)?;
                    }
                }
                pool.recovery_cash = pool.recovery_cash.saturating_add(to_lenders);
                position.face = position.face.saturating_sub(amount);
                position.written_down = Some(written);
                save_position(deps.storage, key, &position)?;
                out.to_lenders = to_lenders;
                out.to_service = amount - to_lenders;
            }
        },
    }
    svc.payable = svc.payable.saturating_add(out.to_service);
    pool.payable = pool.payable.saturating_add(out.to_service);
    POOL.save(deps.storage, &pool)?;
    save_service(deps.storage, &service_id, &svc)?;
    if !out.income.is_zero() {
        record_price(deps.storage, &env)?;
    }

    let response = Response::new().add_messages(messages).add_event(
        Ev::new(kind::VAULT_COLLECTED)
            .a(k::DID, &did)
            .a(k::SERVICE_ID, &service_id)
            .a(k::SOURCE, source.name())
            .a(k::SEQ, seq.to_string())
            .a(k::AMOUNT, amount.to_string())
            .a(k::PRINCIPAL, out.principal.to_string())
            .a(k::INCOME, out.income.to_string())
            .a(k::FEE, out.fee.to_string())
            .a(k::HOLDBACK, out.holdback.to_string())
            .a(k::CLAWBACK, out.clawback.to_string())
            .a(k::TO_LENDERS, out.to_lenders.to_string())
            .a(k::TO_SERVICE, out.to_service.to_string())
            .done(),
    );
    fill_into(deps.storage, HOOK_FILL_BATCHES, response)
}

// ------------------------------------------------------------------ losses

/// How a loss was covered.
struct Cover {
    from_holdback: Uint128,
    from_bond: Uint128,
    uncovered: Uint128,
}

/// Covers `loss` for a service: holdback the vault still owes it first,
/// then its Bond (free, then pending withdrawal), and the rest is realised.
#[allow(clippy::too_many_arguments)]
fn cover(
    deps: &DepsMut,
    env: &Env,
    config: &Config,
    pool: &mut Pool,
    svc: &mut ServiceExposure,
    service_id: &str,
    loss: Uint128,
    messages: &mut Vec<CosmosMsg>,
) -> Result<Cover, ContractError> {
    let room = svc.holdback.saturating_sub(svc.clawback);
    let from_holdback = loss.min(room);
    svc.clawback += from_holdback;
    pool.clawback += from_holdback;
    let rest = loss - from_holdback;
    let mut from_bond = Uint128::zero();
    // A vault curation has replaced may no longer take from Bonds; its loss
    // is then realised as it stands, so its lenders still leave with the rest.
    let still_the_vault =
        rest.is_zero() || peers::bond_honours(&deps.querier, &config.bond, &env.contract.address)?;
    if !rest.is_zero() && still_the_vault {
        let takeable =
            peers::takeable_bond(&deps.querier, &config.bond, service_id, &config.denom)?;
        from_bond = rest.min(takeable);
        if !from_bond.is_zero() {
            messages.push(peers::take(
                &config.bond,
                service_id,
                &config.denom,
                from_bond,
                &env.contract.address,
            )?);
            pool.idle += from_bond;
        }
    }
    let uncovered = rest - from_bond;
    pool.losses += uncovered;
    Ok(Cover {
        from_holdback,
        from_bond,
        uncovered,
    })
}

/// Snapshots every lender's shares for a realised loss: closes the open
/// batch (its members are fixed from now) and starts a new epoch, so the
/// balances and batch fills of this moment can be read back for good.
fn snapshot(
    storage: &mut dyn Storage,
    env: &Env,
    did: &str,
    service_id: &str,
    cause: LossCause,
    loss: Uint128,
) -> StdResult<u64> {
    let mut queue = QUEUE.load(storage)?;
    let open = BATCHES.may_load(storage, queue.open)?.unwrap_or_default();
    if !open.shares.is_zero() {
        queue.open += 1;
        QUEUE.save(storage, &queue)?;
    }
    let epoch = EPOCH.may_load(storage)?.unwrap_or_default() + 1;
    EPOCH.save(storage, &epoch)?;
    let shares = shares::supply(storage)? + queue.shares;
    WRITE_DOWNS.save(
        storage,
        epoch,
        &WriteDownRecord {
            did: did.to_string(),
            service_id: service_id.to_string(),
            cause,
            at: env.block.time.seconds(),
            loss,
            shares,
            first_batch: queue.head,
            last_batch: queue.open - 1,
            recovered: Uint128::zero(),
            claimed: Uint128::zero(),
        },
    )?;
    Ok(epoch)
}

/// Takes a lost part of a live position off the books: its principal and
/// the holdback it carried leave the service's exposure, and holdback
/// already netted against earlier losses that now has nothing behind it is
/// lost too. Returns the loss to cover.
fn remove_from_exposure(
    storage: &mut dyn Storage,
    did: &str,
    pool: &mut Pool,
    svc: &mut ServiceExposure,
    part: &Split,
) -> StdResult<Uint128> {
    pool.advanced = pool.advanced.saturating_sub(part.principal);
    svc.advanced = svc.advanced.saturating_sub(part.principal);
    svc.holdback = svc.holdback.saturating_sub(part.holdback);
    sub_did(storage, did, part.principal)?;
    let impaired = svc.clawback.saturating_sub(svc.holdback);
    svc.clawback -= impaired;
    pool.clawback = pool.clawback.saturating_sub(impaired);
    Ok(part.principal + impaired)
}

#[allow(clippy::too_many_arguments)]
fn loss_event(
    did: &str,
    service_id: &str,
    cause: &LossCause,
    seq: u64,
    face: Uint128,
    loss: Uint128,
    c: &Cover,
    write_down_id: Option<u64>,
) -> Event {
    Ev::new(kind::VAULT_LOSS)
        .a(k::DID, did)
        .a(k::SERVICE_ID, service_id)
        .a(
            k::CAUSE,
            match cause {
                LossCause::Dispute => "dispute",
                LossCause::WriteDown => "write_down",
            },
        )
        .a(k::SEQ, seq.to_string())
        .a(k::FACE, face.to_string())
        .a(k::LOSS, loss.to_string())
        .a(k::FROM_HOLDBACK, c.from_holdback.to_string())
        .a(k::FROM_BOND, c.from_bond.to_string())
        .a(k::UNCOVERED, c.uncovered.to_string())
        .a(
            k::WRITE_DOWN_ID,
            write_down_id.map_or_else(|| NONE.to_string(), |id| id.to_string()),
        )
        .done()
}

pub fn recover_dispute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    seq: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    record_dispute_loss(deps, env, did, service_id, seq)
}

/// `on_dispute_refund`: tab-book reports the refund of a financed delivery as
/// it happens, so the loss is booked at once rather than when someone
/// remembers to call `recover_dispute`.
pub fn on_dispute_refund(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    seq: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    if info.sender != CONFIG.load(deps.storage)?.book {
        return Err(ContractError::unauthorized("only tab-book reports refunds"));
    }
    record_dispute_loss(deps, env, did, service_id, seq)
}

fn record_dispute_loss(deps: DepsMut, env: Env, did: String, service_id: String, seq: u64) -> Res {
    let config = CONFIG.load(deps.storage)?;
    if DISPUTE_LOSSES.has(deps.storage, (&did, &service_id, seq)) {
        return Err(ContractError::LossRecorded { seq });
    }
    let dispute = peers::dispute(
        &deps.querier,
        &config.book,
        &did,
        &service_id,
        &config.denom,
        seq,
    )?;
    let ours = dispute
        .vault
        .as_ref()
        .map_or(true, |vault| *vault == env.contract.address);
    if !dispute.financed || dispute.status != "refunded" || !ours {
        return Err(ContractError::NotALoss { seq });
    }
    let key = (did.as_str(), service_id.as_str());
    let mut position = POSITIONS
        .may_load(deps.storage, key)?
        .ok_or(ContractError::NoPosition {})?;
    DISPUTE_LOSSES.save(
        deps.storage,
        (&did, &service_id, seq),
        &cosmwasm_std::Empty {},
    )?;
    let face = dispute.amount.min(position.face);

    let mut pool = POOL.load(deps.storage)?;
    let mut svc = load_service(deps.storage, &service_id)?;
    let mut messages = vec![];
    let none = Cover {
        from_holdback: Uint128::zero(),
        from_bond: Uint128::zero(),
        uncovered: Uint128::zero(),
    };
    let (loss, covered, write_down_id) = if position.written_down.is_some() {
        // Already written down: this face will simply never come in.
        position.face -= face;
        (Uint128::zero(), none, None)
    } else {
        let part = split(
            face,
            position.face,
            position.principal,
            position.discount,
            position.holdback,
        )?;
        position.face -= face;
        position.principal -= part.principal;
        position.discount -= part.discount;
        position.holdback -= part.holdback;
        let loss = remove_from_exposure(deps.storage, &did, &mut pool, &mut svc, &part)?;
        let covered = cover(
            &deps,
            &env,
            &config,
            &mut pool,
            &mut svc,
            &service_id,
            loss,
            &mut messages,
        )?;
        (loss, covered, None)
    };
    save_position(deps.storage, key, &position)?;
    POOL.save(deps.storage, &pool)?;
    save_service(deps.storage, &service_id, &svc)?;
    let write_down_id = if covered.uncovered.is_zero() {
        write_down_id
    } else {
        let id = snapshot(
            deps.storage,
            &env,
            &did,
            &service_id,
            LossCause::Dispute,
            covered.uncovered,
        )?;
        record_price(deps.storage, &env)?;
        Some(id)
    };
    let response = Response::new().add_messages(messages).add_event(loss_event(
        &did,
        &service_id,
        &LossCause::Dispute,
        seq,
        face,
        loss,
        &covered,
        write_down_id,
    ));
    fill_into(
        deps.storage,
        tab_types::vault::DEFAULT_FILL_BATCHES,
        response,
    )
}

pub fn write_down(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    seq: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let key = (did.as_str(), service_id.as_str());
    let mut position = POSITIONS
        .may_load(deps.storage, key)?
        .ok_or(ContractError::NoPosition {})?;
    if position.written_down.is_some() {
        return Err(ContractError::WrittenDown {});
    }
    if position.principal.is_zero() {
        // Only disputed deliveries are left; their disputes end on their own.
        return Err(ContractError::NothingOverdue {});
    }
    let tab = peers::tab(
        &deps.querier,
        &config.book,
        &did,
        &service_id,
        &config.denom,
    )?;
    if tab.settled_seq >= tab.financed_seq {
        return Err(ContractError::NothingOverdue {});
    }
    // The unpaid financed range belongs to the vault that financed it (the
    // vault in force for a tab financed before tab-book recorded it). A
    // replaced vault whose own range was paid, its money held by the book,
    // must not write down a range another vault financed since.
    let financed_by = match tab.financed_by {
        Some(vault) => Some(vault),
        None => peers::book_vault(&deps.querier, &config.book)?,
    };
    if financed_by.as_ref() != Some(&env.contract.address) {
        return Err(ContractError::FinancedByAnother {});
    }
    // Dated by the delivery the caller names: financed (in the unpaid range
    // this vault financed), still owed in cash (open, not paid entirely from
    // credit), the oldest such (nothing before it is owed in cash: tab-book's
    // `due` through the delivery before it is zero), and overdue by its own
    // window. No page of deliveries is scanned: one tab read, one `due` read
    // (the work of the person's own settlement of that range) and one
    // delivery read.
    if seq <= tab.settled_seq || seq > tab.financed_seq {
        return Err(ContractError::NotOwed { seq });
    }
    if seq - 1 > tab.settled_seq {
        let before = peers::due(
            &deps.querier,
            &config.book,
            &did,
            &service_id,
            &config.denom,
            seq - 1,
        )?;
        if !before.due.is_zero() {
            return Err(ContractError::EarlierOwed { seq });
        }
    }
    let delivery = peers::delivery(
        &deps.querier,
        &config.book,
        &did,
        &service_id,
        &config.denom,
        seq,
    )?
    .filter(|d| d.state == "open" && d.from_prepaid < d.amount)
    .ok_or(ContractError::NotOwed { seq })?;
    let window = delivery.settle_by.saturating_sub(delivery.at).max(1);
    let from = delivery
        .at
        .saturating_add(window.saturating_mul(config.params.write_down_windows.into()))
        .max(delivery.settle_by.saturating_add(1));
    let now = env.block.time.seconds();
    if now < from {
        return Err(ContractError::TooEarly { from });
    }

    let mut pool = POOL.load(deps.storage)?;
    let mut svc = load_service(deps.storage, &service_id)?;
    let mut messages = vec![];
    let part = Split {
        principal: position.principal,
        discount: position.discount,
        holdback: position.holdback,
    };
    let loss = remove_from_exposure(deps.storage, &did, &mut pool, &mut svc, &part)?;
    let covered = cover(
        &deps,
        &env,
        &config,
        &mut pool,
        &mut svc,
        &service_id,
        loss,
        &mut messages,
    )?;
    POOL.save(deps.storage, &pool)?;
    save_service(deps.storage, &service_id, &svc)?;
    let write_down_id = if covered.uncovered.is_zero() {
        None
    } else {
        Some(snapshot(
            deps.storage,
            &env,
            &did,
            &service_id,
            LossCause::WriteDown,
            covered.uncovered,
        )?)
    };
    position.principal = Uint128::zero();
    position.discount = Uint128::zero();
    position.holdback = Uint128::zero();
    position.written_down = Some(WrittenDown {
        at: now,
        write_down_id,
        owed_to_lenders: covered.uncovered,
    });
    save_position(deps.storage, key, &position)?;
    if write_down_id.is_some() {
        record_price(deps.storage, &env)?;
    }
    let response = Response::new().add_messages(messages).add_event(loss_event(
        &did,
        &service_id,
        &LossCause::WriteDown,
        seq,
        position.face,
        loss,
        &covered,
        write_down_id,
    ));
    fill_into(
        deps.storage,
        tab_types::vault::DEFAULT_FILL_BATCHES,
        response,
    )
}

// ------------------------------------------------------------------ services

pub fn pay_service(deps: DepsMut, env: Env, info: MessageInfo, service_id: String) -> Res {
    cw_utils::nonpayable(&info)?;
    let config = CONFIG.load(deps.storage)?;
    let mut svc = load_service(deps.storage, &service_id)?;
    let amount = svc.payable;
    if amount.is_zero() {
        return Err(ContractError::NothingToPay { service_id });
    }
    let bill = peers::billing(&deps.querier, &config.registry, &service_id, &config.denom)?;
    let service = bill.service.ok_or_else(|| ContractError::ServiceUnknown {
        service_id: service_id.clone(),
    })?;
    let listed = peers::registry_config(&deps.querier, &config.registry)?.tab_contracts;
    let to = payee(
        deps.api,
        &config,
        &env.contract.address,
        &listed,
        &service,
        bill.collection,
    );
    svc.payable = Uint128::zero();
    save_service(deps.storage, &service_id, &svc)?;
    let mut pool = POOL.load(deps.storage)?;
    pool.payable -= amount;
    POOL.save(deps.storage, &pool)?;
    Ok(Response::new()
        .add_message(pay(&to, amount, &config.denom))
        .add_event(
            Ev::new(kind::VAULT_SERVICE_PAID)
                .a(k::SERVICE_ID, &service_id)
                .a(k::AMOUNT, amount.to_string())
                .a(k::TO, &to)
                .done(),
        ))
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::{mock_dependencies, mock_env, mock_info};
    use cosmwasm_std::{coin, Addr};

    use super::*;
    use crate::state::{Queue, QUEUE};

    #[test]
    fn hooks_never_fail_for_what_tab_book_sends_and_refuse_anyone_else() {
        let mut deps = mock_dependencies();
        CONFIG
            .save(
                deps.as_mut().storage,
                &Config {
                    registry: Addr::unchecked("registry"),
                    book: Addr::unchecked("book"),
                    bond: Addr::unchecked("bond"),
                    treasury: Addr::unchecked("treasury"),
                    denom: "umec".into(),
                    params: tab_types::vault::VaultParams {
                        advance_bps: 8_000,
                        discount_bps: 150,
                        bond_cover_bps: 9_500,
                        did_cap_bps: 500,
                        treasury_share_bps: 1_000,
                        write_down_windows: 3,
                        min_hold_secs: 0,
                    },
                },
            )
            .unwrap();
        POOL.save(deps.as_mut().storage, &Pool::default()).unwrap();
        QUEUE
            .save(deps.as_mut().storage, &Queue::default())
            .unwrap();
        crate::shares::save_token_info(
            deps.as_mut().storage,
            "Tab Vault".into(),
            "tvMEC".into(),
            8,
        )
        .unwrap();

        // Money for a tab the vault never financed, with an extra coin in
        // another denom: owed to the service, never an error.
        let funds = [coin(500, "umec"), coin(7, "uusdt")];
        let res = collect(
            deps.as_mut(),
            mock_env(),
            mock_info("book", &funds),
            "2612120000001".into(),
            "tab.demo.a".into(),
            4,
            Source::Settlement,
        )
        .unwrap();
        assert!(res.messages.is_empty());
        let pool = POOL.load(deps.as_ref().storage).unwrap();
        assert_eq!(pool.payable, Uint128::new(500));
        assert_eq!(pool.total_assets(), Uint128::zero());
        // Nothing attached at all is still no error.
        let res = collect(
            deps.as_mut(),
            mock_env(),
            mock_info("book", &[]),
            "2612120000001".into(),
            "tab.demo.a".into(),
            5,
            Source::DisputeRelease,
        )
        .unwrap();
        assert_eq!(res.events.len(), 1);
        // Anyone but tab-book is refused.
        assert!(matches!(
            collect(
                deps.as_mut(),
                mock_env(),
                mock_info("someone", &[coin(1, "umec")]),
                "d".into(),
                "s.s".into(),
                1,
                Source::Settlement,
            ),
            Err(ContractError::Unauthorized { .. })
        ));
    }
}
