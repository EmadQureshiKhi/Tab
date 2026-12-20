//! The vault: its address, financing, and delivering money to it.
//!
//! - The address is set, and may later be replaced, in two steps: curation
//!   (read live from the registry) proposes it, and anyone accepts it once the
//!   longer of the registry's timelock and twice the bond's withdrawal notice
//!   plus one second has passed (the bond's own wait), so a vault can never
//!   appear or change at once. Curation may cancel a proposal before it is
//!   accepted. A broken vault is replaced this way, never only by migration.
//! - `set_financed` is atomic: the vault attaches what it pays the service,
//!   at least `MIN_FINANCE_BPS` of the face value newly financed, and the book
//!   pays it to the service in the same message. A vault can never take the
//!   settlement of deliveries it did not pay for.
//! - The `on_settlement` and `on_dispute_release` hooks go out as
//!   sub-messages. When the vault refuses one, the settlement or release
//!   still goes ahead and the book holds the money for the vault, until anyone
//!   delivers it with `retry_vault_hook` to the vault in force then. So no
//!   payer and no dispute ever waits on the vault.

use cosmwasm_std::{
    to_json_binary, Addr, CosmosMsg, Deps, DepsMut, Env, MessageInfo, Order, Reply, Response,
    StdResult, Storage, SubMsg, SubMsgResult, Uint128, WasmMsg,
};
use cw_storage_plus::Bound;
use tab_types::accounts::is_blocked_module_account;
use tab_types::book::{
    PendingVault, VaultHookInfo, VaultHookSource, VaultHooksResponse, MIN_FINANCE_BPS,
};
use tab_types::common::page_limit;
use tab_types::events::{key as k, kind};
use tab_types::vault::VaultExecuteMsg;
use tab_types::MeMsg;

use crate::emit::Ev;
use crate::error::ContractError;
use crate::external;
use crate::settlement::{due_parts, is_tab_contract, load_tab, pay, payee, payout};
use crate::state::{
    Config, VaultHookRecord, CONFIG, HELD_FOR_VAULT, NEXT_VAULT_HOOK, PENDING_VAULT, TABS,
    VAULT_HOOKS,
};

type Res = Result<Response<MeMsg>, ContractError>;

/// Gas a vault hook may use inside a settlement or a dispute release. A hook
/// that needs more is held, and `retry_vault_hook` (no limit) delivers it.
pub const VAULT_HOOK_GAS_LIMIT: u64 = 2_000_000;

/// cw2 names of the Tab contracts that are never a vault.
const OTHER_TAB_CONTRACTS: [&str; 4] = ["tab-book", "tab-registry", "tab-bond", "tab-rounds"];

fn require_curation(
    deps: &DepsMut,
    info: &MessageInfo,
    action: &str,
) -> Result<external::RegistryConfig, ContractError> {
    let config = CONFIG.load(deps.storage)?;
    let registry = external::registry_config(&deps.querier, &config.registry)?;
    if info.sender != registry.curation {
        return Err(ContractError::unauthorized(format!(
            "only curation may {action}"
        )));
    }
    Ok(registry)
}

pub fn propose_vault(deps: DepsMut, env: Env, info: MessageInfo, vault: String) -> Res {
    cw_utils::nonpayable(&info)?;
    let registry = require_curation(&deps, &info, "propose the vault")?;
    let config = CONFIG.load(deps.storage)?;
    let vault = deps.api.addr_validate(&vault)?;
    if config.vault.as_ref() == Some(&vault) {
        return Err(ContractError::VaultAlreadySet {});
    }
    if is_blocked_module_account(deps.api, vault.as_str()) {
        return Err(ContractError::BlockedAddress {
            address: vault.to_string(),
        });
    }
    // The book, registry and bond by address; other Tab contracts (rounds)
    // by their cw2 name, since the book does not know their addresses. The
    // registry's `tab_contracts` is not a refusal here: a vault belongs there.
    // The current vault (being replaced) is not one either.
    let mut without_vault = config.clone();
    without_vault.vault = None;
    if is_tab_contract(&without_vault, &env.contract.address, &[], &vault) {
        return Err(ContractError::TabContractDestination {
            address: vault.to_string(),
        });
    }
    if deps.querier.query_wasm_contract_info(&vault).is_err() {
        return Err(ContractError::NotAContract {
            address: vault.to_string(),
        });
    }
    if let Ok(version) = cw2::query_contract_info(&deps.querier, &vault) {
        if OTHER_TAB_CONTRACTS.contains(&version.contract.as_str()) {
            return Err(ContractError::TabContractDestination {
                address: vault.to_string(),
            });
        }
    }
    // The bond's wait: twice its notice plus one second, so a Bond owner who
    // sees the proposal can leave first, and at least the registry's migrate
    // delay (a vault never arrives sooner than a code upgrade could); never
    // shorter than the timelock.
    let notice = external::bond_notice(&deps.querier, &config.bond)?;
    let delay = notice
        .saturating_mul(2)
        .saturating_add(1)
        .max(registry.migrate_delay_secs.unwrap_or(0))
        .max(registry.timelock_secs);
    let eta = env.block.time.seconds().saturating_add(delay);
    PENDING_VAULT.save(
        deps.storage,
        &PendingVault {
            vault: vault.clone(),
            eta,
            proposed_by: registry.curation,
        },
    )?;
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PROPOSED)
            .a(k::VAULT, &vault)
            .a(k::PROPOSED_BY, &info.sender)
            .a(k::ACCEPT_AFTER, eta.to_string())
            .done(),
    ))
}

pub fn accept_vault(deps: DepsMut, env: Env, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    let pending = PENDING_VAULT
        .may_load(deps.storage)?
        .ok_or(ContractError::NoPendingVault {})?;
    if env.block.time.seconds() < pending.eta {
        return Err(ContractError::VaultNotReady { eta: pending.eta });
    }
    let mut config = CONFIG.load(deps.storage)?;
    // A proposal stands only while the curation that made it is still curation.
    let curation = external::registry_config(&deps.querier, &config.registry)?.curation;
    if curation != pending.proposed_by {
        return Err(ContractError::CurationChanged {});
    }
    config.vault = Some(pending.vault.clone());
    CONFIG.save(deps.storage, &config)?;
    PENDING_VAULT.remove(deps.storage);
    Ok(Response::new().add_event(Ev::new(kind::VAULT_SET).a(k::VAULT, &pending.vault).done()))
}

pub fn cancel_vault(deps: DepsMut, info: MessageInfo) -> Res {
    cw_utils::nonpayable(&info)?;
    require_curation(&deps, &info, "cancel the vault")?;
    let pending = PENDING_VAULT
        .may_load(deps.storage)?
        .ok_or(ContractError::NoPendingVault {})?;
    PENDING_VAULT.remove(deps.storage);
    Ok(Response::new().add_event(
        Ev::new(kind::VAULT_PROPOSAL_CANCELLED)
            .a(k::VAULT, &pending.vault)
            .a(k::BY, &info.sender)
            .done(),
    ))
}

/// `set_financed`: the vault finances a tab through `through_seq` and pays
/// the service for it in this same message.
pub fn set_financed(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    did: String,
    service_id: String,
    denom: String,
    through_seq: u64,
) -> Res {
    let config = CONFIG.load(deps.storage)?;
    let vault = config.vault.clone().ok_or(ContractError::VaultUnset {})?;
    if info.sender != vault {
        return Err(ContractError::unauthorized(
            "only the vault may finance a tab",
        ));
    }
    let paid = cw_utils::must_pay(&info, &denom)?;
    let mut tab = load_tab(deps.storage, &did, &service_id, &denom)?;
    let floor = tab.financed_seq.max(tab.settled_seq);
    if through_seq > tab.last_seq {
        return Err(ContractError::InvalidRange {
            from_seq: floor + 1,
            through_seq,
            last_seq: tab.last_seq,
        });
    }
    if through_seq <= floor {
        return Err(ContractError::FinanceRange { through_seq, floor });
    }
    // The cover pool paid the service for part of this tab: financing it now
    // would pay the service twice and take the settlement the pool is owed.
    if !tab.covered.is_zero() {
        return Err(ContractError::CoveredTab {});
    }
    // The face newly financed: what is open, undisputed and not prepaid in
    // `floor + 1 ..= through_seq` (`financed` covers the range up to the
    // current `financed_seq`).
    let parts = due_parts(deps.storage, &did, &service_id, &denom, &tab, through_seq)?;
    let face = parts.due.checked_sub(parts.financed)?;
    let min = face
        .multiply_ratio(MIN_FINANCE_BPS, 10_000u128)
        .max(Uint128::one());
    if paid < min {
        return Err(ContractError::FinanceUnderpaid { face, paid, min });
    }
    // A range another vault financed is repaid to that vault; a new vault
    // finances a tab only once that range is settled.
    let earlier = tab.financed_by.clone().or_else(|| config.vault.clone());
    if tab.financed_seq > tab.settled_seq && earlier.as_ref() != Some(&vault) {
        return Err(ContractError::FinancedByAnother {});
    }
    tab.financed_seq = through_seq;
    tab.financed_by = Some(vault);
    TABS.save(deps.storage, (&did, &service_id, &denom), &tab)?;

    let bill = external::billing(&deps.querier, &config.registry, &service_id, &denom, &[])?;
    let service = bill
        .service
        .clone()
        .ok_or_else(|| ContractError::ServiceUnknown {
            service_id: service_id.clone(),
        })?;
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
        .add_messages(pay(deps.api, vec![payout(&to, paid, &denom)])?)
        .add_event(
            Ev::new(kind::FINANCED)
                .a(k::DID, &did)
                .a(k::SERVICE_ID, &service_id)
                .a(k::DENOM, &denom)
                .a(k::THROUGH_SEQ, through_seq.to_string())
                .a(k::FACE, face.to_string())
                .a(k::PAID, paid.to_string())
                .a(k::TO, &to)
                .done(),
        ))
}

// ------------------------------------------------------------------ hooks

fn source_name(source: &VaultHookSource) -> &'static str {
    match source {
        VaultHookSource::Settlement => "settlement",
        VaultHookSource::DisputeRelease => "dispute_release",
    }
}

/// The vault money for financed deliveries belongs to: the one recorded
/// when they were financed, else (state from before 0.5.0) the vault in force.
pub fn financing_vault(config: &Config, recorded: Option<&Addr>) -> Result<Addr, ContractError> {
    recorded
        .cloned()
        .or_else(|| config.vault.clone())
        .ok_or(ContractError::VaultUnset {})
}

fn next_hook_id(storage: &mut dyn Storage) -> StdResult<u64> {
    let id = NEXT_VAULT_HOOK.may_load(storage)?.unwrap_or(1);
    NEXT_VAULT_HOOK.save(storage, &(id + 1))?;
    Ok(id)
}

fn hook_msg(vault: &Addr, r: &VaultHookRecord) -> StdResult<CosmosMsg<MeMsg>> {
    match r.source {
        VaultHookSource::Settlement => {
            external::on_settlement(vault, &r.did, &r.service_id, &r.denom, r.seq, r.amount)
        }
        VaultHookSource::DisputeRelease => {
            external::on_dispute_release(vault, &r.did, &r.service_id, &r.denom, r.seq, r.amount)
        }
    }
}

/// A vault hook carrying `amount`, as a sub-message with its own gas limit
/// whose result comes back to [`reply`]: on success the record goes, on
/// failure the book holds the money for `vault`.
#[allow(clippy::too_many_arguments)]
pub fn hook(
    storage: &mut dyn Storage,
    vault: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    source: VaultHookSource,
    seq: u64,
    amount: Uint128,
) -> StdResult<SubMsg<MeMsg>> {
    let id = next_hook_id(storage)?;
    let record = VaultHookRecord {
        did: did.to_string(),
        service_id: service_id.to_string(),
        denom: denom.to_string(),
        source,
        seq,
        amount,
        vault: vault.clone(),
        held: false,
    };
    VAULT_HOOKS.save(storage, id, &record)?;
    // With its own gas limit, a vault that runs out of gas fails only its
    // sub-message (caught by `reply`), not the person's transaction, which
    // pays for at most VAULT_HOOK_GAS_LIMIT of it.
    Ok(SubMsg::reply_always(hook_msg(vault, &record)?, id).with_gas_limit(VAULT_HOOK_GAS_LIMIT))
}

/// Tells the vault that financed delivery `seq` that the owner won its
/// dispute, so the vault books the loss at once. No money and no record: a
/// failure is ignored (`reply` finds nothing), and the vault's
/// `recover_dispute` still records the loss later.
pub fn refund_hook(
    storage: &mut dyn Storage,
    vault: &Addr,
    did: &str,
    service_id: &str,
    denom: &str,
    seq: u64,
) -> StdResult<SubMsg<MeMsg>> {
    let id = next_hook_id(storage)?;
    let msg = CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: vault.to_string(),
        msg: to_json_binary(&VaultExecuteMsg::OnDisputeRefund {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            seq,
        })?,
        funds: vec![],
    });
    Ok(SubMsg::reply_on_error(msg, id).with_gas_limit(VAULT_HOOK_GAS_LIMIT))
}

/// The result of a vault hook. A failure is not an error here: the hook's
/// own changes and its transfer were undone, so the money stays with the
/// book, held for the vault. A reply with no record (a refund report, or a
/// record already gone) changes nothing.
pub fn reply(deps: DepsMut, msg: Reply) -> Res {
    let Some(mut record) = VAULT_HOOKS.may_load(deps.storage, msg.id)? else {
        return Ok(Response::new());
    };
    match msg.result {
        SubMsgResult::Ok(_) => {
            VAULT_HOOKS.remove(deps.storage, msg.id);
            Ok(Response::new())
        }
        SubMsgResult::Err(_) => {
            if record.held {
                return Ok(Response::new());
            }
            record.held = true;
            VAULT_HOOKS.save(deps.storage, msg.id, &record)?;
            let held = HELD_FOR_VAULT
                .may_load(deps.storage, &record.denom)?
                .unwrap_or_default();
            HELD_FOR_VAULT.save(
                deps.storage,
                &record.denom,
                &held.checked_add(record.amount)?,
            )?;
            Ok(Response::new().add_event(
                Ev::new(kind::VAULT_HOOK_HELD)
                    .a(k::ID, msg.id.to_string())
                    .a(k::DID, &record.did)
                    .a(k::SERVICE_ID, &record.service_id)
                    .a(k::DENOM, &record.denom)
                    .a(k::SOURCE, source_name(&record.source))
                    .a(k::SEQ, record.seq.to_string())
                    .a(k::AMOUNT, record.amount.to_string())
                    .a(k::VAULT, &record.vault)
                    .done(),
            ))
        }
    }
}

/// Sends held money again, with its hook, to the vault it belongs to. Only
/// held records: a hook still in flight cannot be taken. A plain message: if
/// the vault refuses, the whole call fails and the money stays held.
pub fn retry_hook(deps: DepsMut, info: MessageInfo, id: u64) -> Res {
    cw_utils::nonpayable(&info)?;
    let record = VAULT_HOOKS
        .may_load(deps.storage, id)?
        .filter(|r| r.held)
        .ok_or(ContractError::VaultHookUnknown { id })?;
    VAULT_HOOKS.remove(deps.storage, id);
    let held = HELD_FOR_VAULT
        .may_load(deps.storage, &record.denom)?
        .unwrap_or_default();
    HELD_FOR_VAULT.save(
        deps.storage,
        &record.denom,
        &held.checked_sub(record.amount)?,
    )?;
    Ok(Response::new()
        .add_message(hook_msg(&record.vault, &record)?)
        .add_event(
            Ev::new(kind::VAULT_HOOK_DELIVERED)
                .a(k::ID, id.to_string())
                .a(k::VAULT, &record.vault)
                .a(k::AMOUNT, record.amount.to_string())
                .done(),
        ))
}

pub fn query_hooks(
    deps: Deps,
    start_after: Option<u64>,
    limit: Option<u32>,
) -> StdResult<VaultHooksResponse> {
    let hooks = VAULT_HOOKS
        .range(
            deps.storage,
            start_after.map(Bound::exclusive),
            None,
            Order::Ascending,
        )
        .filter(|item| item.as_ref().map_or(true, |(_, r)| r.held))
        .take(page_limit(limit))
        .map(|item| {
            let (id, r) = item?;
            Ok(VaultHookInfo {
                id,
                did: r.did,
                service_id: r.service_id,
                denom: r.denom,
                source: r.source,
                seq: r.seq,
                amount: r.amount,
                vault: r.vault,
            })
        })
        .collect::<StdResult<Vec<_>>>()?;
    Ok(VaultHooksResponse { hooks })
}
