//! Paying tabs, prepaying calls, delinquency, the limit cache and the vault hooks.
//!
//! Nothing here reads ME ID except `refresh_limit`, and settling never fails
//! because of the credit limit: a refresh that `tab_limit` refuses keeps the
//! old cache. Money is forwarded in the same message it arrives in, except
//! the cover pool's share of the protocol fee and a covered part paid back,
//! which stay in the book's cover pool.

use std::collections::{BTreeMap, BTreeSet};

use cosmwasm_std::{
    coin, to_json_binary, Addr, Api, CosmosMsg, Deps, DepsMut, Env, Event, MessageInfo, Order,
    Response, Storage, SubMsg, Uint128,
};
use cw_storage_plus::Bound;
use me_id::{MeIdCache, Tier};
use tab_limit::SettlementRecord;
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::{
    DeliveryState, SettleItem, SettleResult, Settlement, VaultHookSource, MAX_SETTLE_BATCH,
};
use tab_types::common::{is_valid_denom, is_valid_ref, is_valid_service_id};
use tab_types::events::{key as k, kind};
use tab_types::{multi_send, MeMsg, Payout, DEFAULT_MAX_CHUNK};

use crate::credit;
use crate::emit::{flag, Ev};
use crate::error::ContractError;
use crate::external::{self, Billing, Service};
use crate::identity::owner_tier;
use crate::state::{
    Config, TabRecord, CONFIG, COVER_POOL, DELIVERIES, DISPUTES, LIMIT_CACHE, OWNERS,
    PERSON_DISPUTES, PERSON_OPEN, TABS,
};

type Res = Result<Response<MeMsg>, ContractError>;

/// The parts of a range `settled_seq + 1 ..= through_seq` of one tab.
#[derive(Clone, Debug, PartialEq)]
pub struct DueParts {
    pub from_seq: u64,
    pub through_seq: u64,
    /// Delivery value in the range.
    pub total: Uint128,
    /// Of which disputed (escrowed separately).
    pub disputed: Uint128,
    /// `total - disputed`.
    pub due: Uint128,
    /// Of `due`, the part from financed deliveries.
    pub financed: Uint128,
    /// Running total at `through_seq`.
    pub cum_total: Uint128,
    /// The oldest undisputed delivery this settlement pays.
    pub oldest_open: Option<u64>,
}

/// What `settle` would charge for `through_seq`: the running totals at both
/// ends minus every disputed delivery in the range.
///
/// No delivery an unsettled range can hold was paid from prepaid credit
/// (0.6.0 has none, and `migrate` refuses a book where one is unsettled), so
/// the stored `cum_prepaid` and `settled_cum_prepaid` of a tab are equal and
/// never change: they are not read here.
pub fn due_parts(
    storage: &dyn Storage,
    did: &str,
    service_id: &str,
    denom: &str,
    tab: &TabRecord,
    through_seq: u64,
) -> Result<DueParts, ContractError> {
    let from_seq = tab.settled_seq + 1;
    if through_seq < from_seq || through_seq > tab.last_seq {
        return Err(ContractError::InvalidRange {
            from_seq,
            through_seq,
            last_seq: tab.last_seq,
        });
    }
    let last = DELIVERIES.load(storage, (tab.id, through_seq))?;
    let total = last.cum_total.checked_sub(tab.settled_cum_total)?;

    // Every dispute on a delivery in the range, whatever its status, is out
    // of `due`; the oldest delivery paid is the first one without a dispute.
    let mut disputed = Uint128::zero();
    let mut disputed_financed = Uint128::zero();
    let mut first_undisputed = from_seq;
    for entry in DISPUTES.prefix((did, service_id)).range(
        storage,
        Some(Bound::exclusive((denom, tab.settled_seq))),
        Some(Bound::inclusive((denom, through_seq))),
        Order::Ascending,
    ) {
        let ((_, seq), dispute) = entry?;
        disputed = disputed.checked_add(dispute.amount)?;
        if seq <= tab.financed_seq {
            disputed_financed = disputed_financed.checked_add(dispute.amount)?;
        }
        if seq == first_undisputed {
            first_undisputed += 1;
        }
    }
    let oldest_open = (first_undisputed <= through_seq).then_some(first_undisputed);
    let due = total.checked_sub(disputed)?;

    let financed_through = through_seq.min(tab.financed_seq);
    let financed = if financed_through > tab.settled_seq {
        let at = if financed_through == through_seq {
            last.cum_total
        } else {
            DELIVERIES
                .load(storage, (tab.id, financed_through))?
                .cum_total
        };
        at.checked_sub(tab.settled_cum_total)?
            .checked_sub(disputed_financed)?
    } else {
        Uint128::zero()
    };

    Ok(DueParts {
        from_seq,
        through_seq,
        total,
        disputed,
        due,
        financed,
        cum_total: last.cum_total,
        oldest_open,
    })
}

/// Whether `address` is this book, another Tab contract it knows, or one
/// the registry lists in its `tab_contracts`.
pub(crate) fn is_tab_contract(
    config: &Config,
    book: &Addr,
    listed: &[Addr],
    address: &Addr,
) -> bool {
    address == book
        || *address == config.registry
        || *address == config.bond
        || config.vault.as_ref() == Some(address)
        || listed.contains(address)
}

/// Where a service is paid in a denom: its collection address, or its owner
/// when it no longer accepts the denom. Paying must always work, so an
/// address the registry should never have accepted (a blocked module
/// account, which would fail the whole transaction, or a Tab contract, which
/// would keep the money) falls back to the owner, a verified main address.
pub(crate) fn payee(
    api: &dyn Api,
    config: &Config,
    book: &Addr,
    listed: &[Addr],
    service: &Service,
    collection: Option<Addr>,
) -> Addr {
    match collection {
        Some(address)
            if !is_blocked_module_account(api, address.as_str())
                && !is_tab_contract(config, book, listed, &address) =>
        {
            address
        }
        _ => service.owner.clone(),
    }
}

/// Whether the treasury can take the protocol fee: not a blocked module
/// account (a send to one fails the whole transaction) and not a Tab
/// contract (which would keep the coins). Instantiation refuses both, but
/// curation may later list the treasury's address among the Tab contracts,
/// and the chain's blocked list may grow.
pub(crate) fn treasury_payable(
    api: &dyn Api,
    config: &Config,
    book: &Addr,
    listed: &[Addr],
) -> bool {
    !is_blocked_module_account(api, config.treasury.as_str())
        && !is_tab_contract(config, book, listed, &config.treasury)
}

/// `amount * protocol_fee_bps / 10000`, rounded down. Charged on the
/// service's share only: financed volume pays the vault its face value.
/// Zero when the treasury cannot be paid: the fee then stays with the
/// service's payment, so paying never fails because of the treasury.
pub(crate) fn fee_of(
    api: &dyn Api,
    config: &Config,
    book: &Addr,
    listed: &[Addr],
    amount: Uint128,
) -> Uint128 {
    if !treasury_payable(api, config, book, listed) {
        return Uint128::zero();
    }
    amount.multiply_ratio(config.protocol_fee_bps, 10_000u128)
}

/// The cover pool's share of a protocol fee `fee` in `denom`:
/// `cover_share_bps` of it, rounded down, so the treasury takes any odd base
/// unit. None in a denom without credit terms, where no cover is ever paid
/// and the pool could never be spent.
pub(crate) fn cover_share(config: &Config, denom: &str, fee: Uint128) -> Uint128 {
    if config.credit.iter().any(|c| c.denom == denom) {
        fee.multiply_ratio(config.cover_share_bps, 10_000u128)
    } else {
        Uint128::zero()
    }
}

/// Adds `amount` to the cover pool of `denom`; returns the pool afterwards.
pub(crate) fn add_to_pool(
    storage: &mut dyn Storage,
    denom: &str,
    amount: Uint128,
) -> Result<Uint128, ContractError> {
    let pool = COVER_POOL
        .may_load(storage, denom)?
        .unwrap_or_default()
        .checked_add(amount)?;
    COVER_POOL.save(storage, denom, &pool)?;
    Ok(pool)
}

/// `tab_cover_funded`.
pub(crate) fn cover_funded(
    denom: &str,
    amount: Uint128,
    source: &str,
    by: &Addr,
    pool: Uint128,
) -> Event {
    Ev::new(kind::COVER_FUNDED)
        .a(k::DENOM, denom)
        .a(k::AMOUNT, amount.to_string())
        .a(k::SOURCE, source)
        .a(k::BY, by)
        .a(k::POOL, pool.to_string())
        .done()
}

/// The protocol fee `fee` on a payment in `denom`: the treasury's payout,
/// and the cover pool's share added to the pool with its event (when above
/// zero), from `by`'s message.
pub(crate) fn take_fee(
    storage: &mut dyn Storage,
    config: &Config,
    denom: &str,
    fee: Uint128,
    by: &Addr,
) -> Result<(Payout, Option<Event>), ContractError> {
    let share = cover_share(config, denom, fee);
    let event = if share.is_zero() {
        None
    } else {
        let pool = add_to_pool(storage, denom, share)?;
        Some(cover_funded(denom, share, "fee", by, pool))
    };
    Ok((payout(&config.treasury, fee - share, denom), event))
}

/// Bank messages paying `payouts` (zero amounts dropped before any address
/// check, so an unpayable treasury owed no fee never fails a payment; one
/// message per 100 outputs).
pub(crate) fn pay(
    api: &dyn Api,
    payouts: Vec<Payout>,
) -> Result<Vec<CosmosMsg<MeMsg>>, ContractError> {
    let payouts: Vec<Payout> = payouts
        .into_iter()
        .filter(|p| !p.amount.amount.is_zero())
        .collect();
    Ok(multi_send(api, payouts, DEFAULT_MAX_CHUNK)?
        .into_iter()
        .map(CosmosMsg::Custom)
        .collect())
}

pub(crate) fn payout(address: &Addr, amount: Uint128, denom: &str) -> Payout {
    Payout {
        address: address.to_string(),
        amount: coin(amount.u128(), denom),
    }
}

/// What one settle or settle_batch execute has gathered.
struct Settling {
    config: Config,
    book: Addr,
    now: u64,
    /// The registry's `tab_contracts`, read once per execute when needed.
    listed: Option<Vec<Addr>>,
    billing: BTreeMap<(String, String), Billing>,
    free: BTreeMap<(String, String), BTreeMap<String, Uint128>>,
    refresh: BTreeSet<(String, String)>,
    payouts: Vec<Payout>,
    /// The cover pool's share of the fees, per denom, added once at the end.
    cover_fees: BTreeMap<String, Uint128>,
    /// Vault hooks, as sub-messages whose failure the book survives.
    messages: Vec<SubMsg<MeMsg>>,
    events: Vec<Event>,
    settlements: Vec<Settlement>,
}

impl Settling {
    fn new(config: Config, book: Addr, now: u64) -> Self {
        Settling {
            config,
            book,
            now,
            listed: None,
            billing: BTreeMap::new(),
            free: BTreeMap::new(),
            refresh: BTreeSet::new(),
            payouts: vec![],
            cover_fees: BTreeMap::new(),
            messages: vec![],
            events: vec![],
            settlements: vec![],
        }
    }

    fn billing(
        &mut self,
        deps: &DepsMut,
        service_id: &str,
        denom: &str,
    ) -> Result<Billing, ContractError> {
        let key = (service_id.to_string(), denom.to_string());
        if let Some(found) = self.billing.get(&key) {
            return Ok(found.clone());
        }
        let found =
            external::billing(&deps.querier, &self.config.registry, service_id, denom, &[])?;
        self.billing.insert(key, found.clone());
        Ok(found)
    }

    /// Free Bonds of the person's counterparties in `denom`, once per execute.
    fn free_bonds(
        &mut self,
        deps: &DepsMut,
        did: &str,
        denom: &str,
    ) -> Result<BTreeMap<String, Uint128>, ContractError> {
        let key = (did.to_string(), denom.to_string());
        if let Some(found) = self.free.get(&key) {
            return Ok(found.clone());
        }
        let list = credit::counterparties(deps.storage, did, denom)?;
        let found = if list.is_empty() {
            BTreeMap::new()
        } else {
            external::free_bonds(&deps.querier, &self.config.bond, &list, denom)?
        };
        self.free.insert(key, found.clone());
        Ok(found)
    }

    /// Applies a settlement of `parts` to the tab, queues its payments and
    /// records its history. The payer paid exactly `parts.due`.
    #[allow(clippy::too_many_arguments)]
    fn apply(
        &mut self,
        deps: &mut DepsMut,
        did: &str,
        service_id: &str,
        denom: &str,
        mut tab: TabRecord,
        parts: &DueParts,
        payer: &Addr,
    ) -> Result<(), ContractError> {
        let now = self.now;
        let bill = self.billing(deps, service_id, denom)?;
        let service = bill
            .service
            .clone()
            .ok_or_else(|| ContractError::ServiceUnknown {
                service_id: service_id.to_string(),
            })?;
        if self.listed.is_none() {
            self.listed = Some(
                external::registry_config(&deps.querier, &self.config.registry)?.tab_contracts,
            );
        }
        let to = payee(
            deps.api,
            &self.config,
            &self.book,
            self.listed.as_deref().unwrap_or_default(),
            &service,
            bill.collection,
        );

        // The vault is owed the face value of what it financed. Of the
        // service's share, the cover pool first gets back what it paid the
        // service on this tab (no fee on that part); the protocol fee comes
        // out of the rest.
        let service_gross = parts.due.checked_sub(parts.financed)?;
        let to_cover = tab.covered.min(service_gross);
        tab.covered -= to_cover;
        let fee = fee_of(
            deps.api,
            &self.config,
            &self.book,
            self.listed.as_deref().unwrap_or_default(),
            service_gross - to_cover,
        );
        let to_service = service_gross - to_cover - fee;
        let pool_fee = cover_share(&self.config, denom, fee);
        self.payouts
            .push(payout(&self.config.treasury, fee - pool_fee, denom));
        self.payouts.push(payout(&to, to_service, denom));
        if !pool_fee.is_zero() {
            let slot = self.cover_fees.entry(denom.to_string()).or_default();
            *slot = slot.checked_add(pool_fee)?;
        }
        if !parts.financed.is_zero() {
            // The vault that financed the range, even if curation has
            // replaced it since.
            let vault = crate::vault::financing_vault(&self.config, tab.financed_by.as_ref())?;
            // Never past what the vault financed. A failing vault never stops
            // the settlement: the hook goes out as a sub-message, and if it
            // fails the book holds the money.
            self.messages.push(crate::vault::hook(
                deps.storage,
                &vault,
                did,
                service_id,
                denom,
                VaultHookSource::Settlement,
                parts.through_seq.min(tab.financed_seq),
                parts.financed,
            )?);
        }

        let on_time = match parts.oldest_open {
            Some(seq) => now <= DELIVERIES.load(deps.storage, (tab.id, seq))?.settle_by,
            None => true,
        };

        tab.settled_seq = parts.through_seq;
        tab.settled_cum_total = parts.cum_total;
        tab.open = tab.open.checked_sub(parts.due)?;
        tab.disputed = tab.disputed.checked_sub(parts.disputed)?;
        if let Some(mark) = tab.delinquent_seq {
            if parts.through_seq >= mark {
                tab.delinquent_seq = None;
                let mut owner = OWNERS.load(deps.storage, did)?;
                owner.delinquent_tabs = owner.delinquent_tabs.saturating_sub(1);
                OWNERS.save(deps.storage, did, &owner)?;
                self.events.push(
                    Ev::new(kind::DELINQUENT_CLEARED)
                        .a(k::DID, did)
                        .a(k::SERVICE_ID, service_id)
                        .a(k::DENOM, denom)
                        .a(k::SEQ, mark.to_string())
                        .done(),
                );
            }
        }
        let first_delivery_at = tab.first_delivery_at.unwrap_or_default();
        let covered = tab.covered;
        TABS.save(deps.storage, (did, service_id, denom), &tab)?;
        let person_key = (did, denom);
        let person_open = PERSON_OPEN
            .may_load(deps.storage, person_key)?
            .unwrap_or_default();
        PERSON_OPEN.save(
            deps.storage,
            person_key,
            &person_open.checked_sub(parts.due)?,
        )?;
        let mut disputes = PERSON_DISPUTES
            .may_load(deps.storage, person_key)?
            .unwrap_or_default();
        // Saturating: these totals only size the dispute cap, and settling
        // must never fail on them.
        disputes.unsettled = disputes.unsettled.saturating_sub(parts.total);
        disputes.disputed = disputes.disputed.saturating_sub(parts.disputed);
        PERSON_DISPUTES.save(deps.storage, person_key, &disputes)?;

        // A settled service is a counterparty (it already is, through the
        // authorisation, unless 32 others are listed).
        credit::add_counterparty(deps.storage, did, denom, service_id)?;
        let mut recorded = None;
        if !parts.due.is_zero() {
            // Bonded only with at least the denom's minimum free Bond, so a
            // service bonded with dust never vouches for anyone.
            let free = self.free_bonds(deps, did, denom)?;
            let held = match free.get(service_id) {
                Some(amount) => *amount,
                None => external::free_bond(&deps.querier, &self.config.bond, service_id, denom)?,
            };
            let bonded = held >= credit::min_bond(&self.config, denom);
            let record = SettlementRecord {
                service_id: service_id.to_string(),
                denom: denom.to_string(),
                amount: parts.due,
                settled_at: now,
                first_delivery_at,
                curated: service.curated(),
                bonded,
                on_time,
            };
            let index = credit::append_history(deps.storage, did, denom, &record)?;
            recorded = Some((index, record.curated, record.bonded));
        }
        self.refresh.insert((did.to_string(), denom.to_string()));

        self.events.push(
            Ev::new(kind::SETTLED)
                .a(k::DID, did)
                .a(k::SERVICE_ID, service_id)
                .a(k::DENOM, denom)
                .a(k::FROM_SEQ, parts.from_seq.to_string())
                .a(k::THROUGH_SEQ, parts.through_seq.to_string())
                .a(k::DUE, parts.due.to_string())
                .a(k::TO_SERVICE, to_service.to_string())
                .a(k::FEE, fee.to_string())
                .a(k::TO_VAULT, parts.financed.to_string())
                .a(k::TO_PREPAID, "0")
                .a(k::ON_TIME, flag(on_time))
                .a(k::PAYER, payer)
                .done(),
        );
        if let Some((index, curated, bonded)) = recorded {
            self.events.push(
                Ev::new(kind::HISTORY_RECORDED)
                    .a(k::DID, did)
                    .a(k::DENOM, denom)
                    .a(k::INDEX, index.to_string())
                    .a(k::SERVICE_ID, service_id)
                    .a(k::CURATED, flag(curated))
                    .a(k::BONDED, flag(bonded))
                    .done(),
            );
        }
        if !to_cover.is_zero() {
            let pool = add_to_pool(deps.storage, denom, to_cover)?;
            self.events.push(
                Ev::new(kind::COVER_REFILLED)
                    .a(k::DID, did)
                    .a(k::SERVICE_ID, service_id)
                    .a(k::DENOM, denom)
                    .a(k::AMOUNT, to_cover.to_string())
                    .a(k::COVERED, covered.to_string())
                    .a(k::POOL, pool.to_string())
                    .done(),
            );
        }
        self.settlements.push(Settlement {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            from_seq: parts.from_seq,
            through_seq: parts.through_seq,
            due: parts.due,
            to_service,
            fee,
            to_vault: parts.financed,
            to_cover,
            to_prepaid: Uint128::zero(),
            on_time,
        });
        Ok(())
    }

    /// Recomputes the cached limit of each person and denom settled, once
    /// each, with the cached tier (no ME ID read). A refusal from
    /// `tab_limit` keeps the old cache: settling never fails because of it.
    fn refresh_caches(&mut self, deps: &mut DepsMut) -> Result<(), ContractError> {
        for (did, denom) in std::mem::take(&mut self.refresh) {
            let Some(cache) = LIMIT_CACHE.may_load(deps.storage, (&did, &denom))? else {
                continue;
            };
            // Counterparties may have changed since the Bonds were read.
            self.free.remove(&(did.clone(), denom.clone()));
            let free = self.free_bonds(deps, &did, &denom)?;
            let detail = credit::compute(
                deps.storage,
                &self.config,
                &did,
                &denom,
                cache.tier,
                &free,
                self.now,
            )?;
            if detail.is_err() {
                continue;
            }
            let cache = credit::cache_of(cache.tier, detail, self.now);
            let value = cache.value;
            LIMIT_CACHE.save(deps.storage, (&did, &denom), &cache)?;
            self.events.push(
                Ev::new(kind::LIMIT_REFRESHED)
                    .a(k::DID, &did)
                    .a(k::DENOM, &denom)
                    .a(k::TIER, credit::tier_name(cache.tier))
                    .a(k::LIMIT, value.to_string())
                    .done(),
            );
        }
        Ok(())
    }

    /// Adds the cover pool's share of the fees, once per denom, and builds
    /// the response.
    fn respond(mut self, deps: &mut DepsMut, by: &Addr) -> Res {
        for (denom, amount) in std::mem::take(&mut self.cover_fees) {
            let pool = add_to_pool(deps.storage, &denom, amount)?;
            self.events
                .push(cover_funded(&denom, amount, "fee", by, pool));
        }
        let messages = pay(deps.api, std::mem::take(&mut self.payouts))?;
        Ok(Response::new()
            .add_messages(messages)
            .add_submessages(self.messages)
            .add_events(self.events)
            .set_data(to_json_binary(&SettleResult {
                settlements: self.settlements,
            })?))
    }
}

pub(crate) fn load_tab(
    storage: &dyn Storage,
    did: &str,
    service_id: &str,
    denom: &str,
) -> Result<TabRecord, ContractError> {
    TABS.may_load(storage, (did, service_id, denom))?
        .ok_or_else(|| ContractError::TabUnknown {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
        })
}

pub fn settle(
    mut deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    denom: String,
    through_seq: u64,
) -> Res {
    let config = CONFIG.load(deps.storage)?;
    let tab = load_tab(deps.storage, &did, &service_id, &denom)?;
    let parts = due_parts(deps.storage, &did, &service_id, &denom, &tab, through_seq)?;
    // Exactly the due, like `settle_batch`: a surplus would leave the payer
    // with credit only this service can use, and a settle raced by another
    // one for part of the range would silently overpay.
    let paid = if info.funds.is_empty() {
        Uint128::zero()
    } else {
        cw_utils::must_pay(&info, &denom)?
    };
    if paid != parts.due {
        return Err(ContractError::FundsMismatch {
            denom,
            expected: parts.due,
            got: paid,
        });
    }
    let mut run = Settling::new(config, env.contract.address, env.block.time.seconds());
    run.apply(
        &mut deps,
        &did,
        &service_id,
        &denom,
        tab,
        &parts,
        &info.sender,
    )?;
    run.refresh_caches(&mut deps)?;
    run.respond(&mut deps, &info.sender)
}

/// Refuses unless every DID in `dids` is the ME ID `sender` registered as
/// its owner: the guard of `settle_own` and `settle_batch_own`. Reads only
/// the book's own records (no ME ID read).
pub fn require_own<'a>(
    storage: &dyn Storage,
    sender: &Addr,
    dids: impl IntoIterator<Item = &'a String>,
) -> Result<(), ContractError> {
    let (own, _) = crate::owners::owner_of(storage, sender)?;
    for did in dids {
        if *did != own {
            return Err(ContractError::NotOwnTab { did: did.clone() });
        }
    }
    Ok(())
}

pub fn settle_batch(mut deps: DepsMut, env: Env, info: MessageInfo, items: Vec<SettleItem>) -> Res {
    if items.is_empty() || items.len() > MAX_SETTLE_BATCH {
        return Err(ContractError::BatchSize {
            got: items.len(),
            max: MAX_SETTLE_BATCH,
        });
    }
    let config = CONFIG.load(deps.storage)?;
    let mut run = Settling::new(config, env.contract.address, env.block.time.seconds());
    let mut dues: BTreeMap<String, Uint128> = BTreeMap::new();
    for item in &items {
        let tab = load_tab(deps.storage, &item.did, &item.service_id, &item.denom)?;
        let parts = due_parts(
            deps.storage,
            &item.did,
            &item.service_id,
            &item.denom,
            &tab,
            item.through_seq,
        )?;
        let slot = dues.entry(item.denom.clone()).or_default();
        *slot = slot.checked_add(parts.due)?;
        run.apply(
            &mut deps,
            &item.did,
            &item.service_id,
            &item.denom,
            tab,
            &parts,
            &info.sender,
        )?;
    }

    // Exactly each denom's total due: no surplus and no stray coin in a batch.
    let mut paid: BTreeMap<String, Uint128> = BTreeMap::new();
    for c in &info.funds {
        let slot = paid.entry(c.denom.clone()).or_default();
        *slot = slot.checked_add(c.amount)?;
    }
    let denoms: BTreeSet<&String> = dues.keys().chain(paid.keys()).collect();
    for denom in denoms {
        let expected = dues.get(denom).copied().unwrap_or_default();
        let got = paid.get(denom).copied().unwrap_or_default();
        if expected != got {
            return Err(ContractError::FundsMismatch {
                denom: denom.clone(),
                expected,
                got,
            });
        }
    }
    run.refresh_caches(&mut deps)?;
    run.respond(&mut deps, &info.sender)
}

pub fn prepay(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    service_id: String,
    reference: String,
) -> Res {
    let paid = cw_utils::one_coin(&info)?;
    if !is_valid_ref(&reference) {
        return Err(ContractError::InvalidRef {});
    }
    if !is_valid_service_id(&service_id) {
        return Err(ContractError::InvalidServiceId { service_id });
    }
    let config = CONFIG.load(deps.storage)?;
    let bill = external::billing(
        &deps.querier,
        &config.registry,
        &service_id,
        &paid.denom,
        &[],
    )?;
    if bill.service.is_none() {
        return Err(ContractError::ServiceUnknown { service_id });
    }
    if bill.paused {
        return Err(ContractError::ServicePaused { service_id });
    }
    let Some(collection) = bill.collection else {
        return Err(ContractError::DenomNotAccepted {
            service_id,
            denom: paid.denom,
        });
    };
    if is_blocked_module_account(deps.api, collection.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: collection.to_string(),
        });
    }
    let listed = external::registry_config(&deps.querier, &config.registry)?.tab_contracts;
    if is_tab_contract(&config, &env.contract.address, &listed, &collection) {
        return Err(ContractError::TabContractDestination {
            address: collection.to_string(),
        });
    }
    let fee = fee_of(
        deps.api,
        &config,
        &env.contract.address,
        &listed,
        paid.amount,
    );
    let (to_treasury, funded) = take_fee(deps.storage, &config, &paid.denom, fee, &info.sender)?;
    let messages = pay(
        deps.api,
        vec![
            to_treasury,
            payout(&collection, paid.amount - fee, &paid.denom),
        ],
    )?;
    Ok(Response::new()
        .add_messages(messages)
        .add_event(
            Ev::new(kind::PREPAID)
                .a(k::REF, &reference)
                .a(k::PAYER, &info.sender)
                .a(k::SERVICE_ID, &service_id)
                .a(k::DENOM, &paid.denom)
                .a(k::AMOUNT, paid.amount.to_string())
                .a(k::FEE, fee.to_string())
                .done(),
        )
        .add_events(funded))
}

pub fn mark_delinquent(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    denom: String,
    seq: u64,
) -> Res {
    cw_utils::nonpayable(&info)?;
    let mut tab = load_tab(deps.storage, &did, &service_id, &denom)?;
    if seq == 0 || seq > tab.last_seq {
        return Err(ContractError::DeliveryUnknown { seq });
    }
    if seq <= tab.settled_seq {
        return Err(ContractError::DeliverySettled { seq });
    }
    if let Some(marked) = tab.delinquent_seq {
        return Err(ContractError::AlreadyDelinquent { seq: marked });
    }
    let delivery = DELIVERIES.load(deps.storage, (tab.id, seq))?;
    if delivery.state != DeliveryState::Open {
        return Err(ContractError::DeliveryNotOpen { seq });
    }
    if env.block.time.seconds() <= delivery.settle_by {
        return Err(ContractError::NotOverdue {
            seq,
            settle_by: delivery.settle_by,
        });
    }
    tab.delinquent_seq = Some(seq);
    TABS.save(deps.storage, (&did, &service_id, &denom), &tab)?;
    let mut owner = OWNERS.load(deps.storage, &did)?;
    owner.delinquent_tabs += 1;
    OWNERS.save(deps.storage, &did, &owner)?;
    Ok(Response::new().add_event(
        Ev::new(kind::DELINQUENT_MARKED)
            .a(k::DID, &did)
            .a(k::SERVICE_ID, &service_id)
            .a(k::DENOM, &denom)
            .a(k::SEQ, seq.to_string())
            .a(k::BY, &info.sender)
            .done(),
    ))
}

/// The live tier of a registered person (no ME ID counts as tier 0).
pub(crate) fn live_tier(deps: Deps, did: &str) -> Result<Tier, ContractError> {
    let owner = OWNERS
        .may_load(deps.storage, did)?
        .ok_or_else(|| ContractError::OwnerUnknown {
            did: did.to_string(),
        })?;
    let mut ids = MeIdCache::new();
    Ok(owner_tier(&mut ids, &deps.querier, did, &owner.main)?.unwrap_or(Tier::Refused))
}

/// The free Bonds of a person's counterparties in `denom`.
pub(crate) fn counterparty_bonds(
    deps: Deps,
    config: &Config,
    did: &str,
    denom: &str,
) -> Result<BTreeMap<String, Uint128>, ContractError> {
    let list = credit::counterparties(deps.storage, did, denom)?;
    if list.is_empty() {
        return Ok(BTreeMap::new());
    }
    Ok(external::free_bonds(
        &deps.querier,
        &config.bond,
        &list,
        denom,
    )?)
}

pub fn refresh_limit(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    denom: String,
) -> Res {
    cw_utils::nonpayable(&info)?;
    if !is_valid_denom(&denom) {
        return Err(ContractError::InvalidDenom { denom });
    }
    let config = CONFIG.load(deps.storage)?;
    let tier = live_tier(deps.as_ref(), &did)?;
    let now = env.block.time.seconds();
    let free = counterparty_bonds(deps.as_ref(), &config, &did, &denom)?;
    let cache = credit::cache_of(
        tier,
        credit::compute(deps.storage, &config, &did, &denom, tier, &free, now)?,
        now,
    );
    let value = cache.value;
    LIMIT_CACHE.save(deps.storage, (&did, &denom), &cache)?;
    Ok(Response::new().add_event(
        Ev::new(kind::LIMIT_REFRESHED)
            .a(k::DID, &did)
            .a(k::DENOM, &denom)
            .a(k::TIER, credit::tier_name(tier))
            .a(k::LIMIT, value.to_string())
            .done(),
    ))
}
