//! The funds-exit matrix: every place a Tab contract holds coins, and the
//! exit that gets them out, driven on the deployed contracts.
//!
//! Every test drives one exit under the conditions that must not stop it: an
//! ME ID read that fails or a person whose ME ID is gone, curation that never
//! acts, a counterparty that never answers, a paused service, a migrated
//! contract, passed deadlines, and amounts of one base unit or near the top of
//! `u128`, and asserts that the exit works. The bar is that a person's own
//! money always has an exit that needs nobody's cooperation and no governance
//! action.

use cosmwasm_std::{
    coins, to_json_binary, Addr, Api, BankMsg, Binary, Deps, DepsMut, Env, HexBinary, MessageInfo,
    Response, StdError, StdResult, Uint128, WasmMsg,
};
use cw_multi_test::{Contract, ContractWrapper, Executor};
use serde::{Deserialize, Serialize};
use tab_testing::{DidRecord, MeApi, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, OTHER_REGION, UMEC};
use tab_tests_integration::*;
use tab_types::accounts::{module_account_canonical, BLOCKED_MODULE_ACCOUNTS};
use tab_types::book::{self as bookmsg, DisputeStatus, SettleItem};
use tab_types::events::{key, kind};
use tab_types::registry::{Change, ChangeTarget, Collection, Price};
use tab_types::rounds::{self as roundsmsg, LineInput, RoundResponse, RoundStatus};
use tab_types::vault::RequiredBondResponse;
use tab_types::{bond as bondmsg, registry as registrymsg, MeMsg};

/// Price of one call of `tab.demo.a`.
const PRICE_A: u128 = 1_000_000;
/// A service whose tool costs one base unit.
const DUST: &str = "tab.dust";

// ------------------------------------------------------------------ setup

/// The deployed contracts, the demo services bonded with one MEC each, owner
/// A registered with one agent authorised on `tab.demo.a`.
struct Setup {
    world: World,
    owner: Addr,
    agent: Agent,
}

fn setup() -> Setup {
    let mut world = World::deploy();
    world.register_demo_services(MEC);
    let owner = world.chain.people.level_two.clone();
    world.register_owner(&owner);
    let agent = agent("exit agent");
    world.add_agent(&owner, DID_A, &agent, 100 * MEC);
    world.authorise(&agent, SERVICE_A, 100 * MEC);
    Setup {
        world,
        owner,
        agent,
    }
}

/// A funded stranger.
fn stranger(world: &mut World, name: &str) -> Addr {
    let who = world.account(name);
    world.chain.fund(&who, 10 * MEC, UMEC);
    who
}

/// Curation pauses `service_id` through a proposal and the full timelock.
fn pause(world: &mut World, service_id: &str) {
    let id = world.curate_queue(
        ChangeTarget::Service {
            service_id: service_id.into(),
        },
        Change::SetPaused { paused: true },
    );
    world.advance(TIMELOCK);
    world.apply(id).unwrap();
    assert!(world.service(service_id).paused);
}

fn fee(amount: u128) -> u128 {
    amount * u128::from(FEE_BPS) / 10_000
}

fn blocked_address() -> Addr {
    MeApi::new()
        .addr_humanize(&module_account_canonical(BLOCKED_MODULE_ACCOUNTS[0]))
        .unwrap()
}

fn open_dispute(did: &str, service_id: &str, seq: u64) -> bookmsg::ExecuteMsg {
    bookmsg::ExecuteMsg::OpenDispute {
        did: did.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: hash_of("the answer was empty"),
    }
}

fn contest(did: &str, service_id: &str, seq: u64) -> bookmsg::ExecuteMsg {
    bookmsg::ExecuteMsg::ContestDispute {
        did: did.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
        reason_hash: hash_of("it was delivered"),
    }
}

fn escalate(did: &str, service_id: &str, seq: u64) -> bookmsg::ExecuteMsg {
    bookmsg::ExecuteMsg::EscalateDispute {
        did: did.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
    }
}

fn resolve(did: &str, service_id: &str, seq: u64) -> bookmsg::ExecuteMsg {
    bookmsg::ExecuteMsg::ResolveExpired {
        did: did.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        seq,
    }
}

fn settle_msg(did: &str, service_id: &str, through_seq: u64) -> bookmsg::ExecuteMsg {
    bookmsg::ExecuteMsg::Settle {
        did: did.into(),
        service_id: service_id.into(),
        denom: UMEC.into(),
        through_seq,
    }
}

/// Moves past the current deadline of a dispute.
fn past_deadline(world: &mut World, did: &str, service_id: &str, seq: u64) {
    let deadline = world.dispute(did, service_id, seq).deadline;
    let now = world.now();
    if now <= deadline {
        world.advance(deadline + 1 - now);
    }
}

/// Registers `tab.dust`, whose one tool costs one base unit, bonded with one MEC.
fn register_dust(world: &mut World) {
    world.register_service(DUST, "ping", 1, MEC);
}

fn request_withdraw(service_id: &str, amount: u128) -> bondmsg::ExecuteMsg {
    bondmsg::ExecuteMsg::RequestWithdraw {
        service_id: service_id.into(),
        denom: UMEC.into(),
        amount: Uint128::new(amount),
    }
}

fn withdraw(service_id: &str) -> bondmsg::ExecuteMsg {
    bondmsg::ExecuteMsg::Withdraw {
        service_id: service_id.into(),
        denom: UMEC.into(),
    }
}

/// The service owner withdraws `amount` of `service_id`'s free Bond: request,
/// the full notice, withdraw. Returns what the owner received.
fn exit_bond(world: &mut World, service_id: &str, amount: u128) -> u128 {
    let owner = world.service_owner.clone();
    let bond = world.bond.clone();
    let before = world.balance(&owner);
    world.ok(&owner, &bond, &request_withdraw(service_id, amount), &[]);
    world.advance(NOTICE - 1);
    assert!(
        world
            .step(&owner, &bond, &withdraw(service_id), &[])
            .is_err(),
        "the notice runs"
    );
    world.advance(1);
    let res = world.ok(&owner, &bond, &withdraw(service_id), &[]);
    one(&res, kind::BOND_WITHDRAWN);
    world.balance(&owner) - before
}

// ------------------------------------------------------------------ a vault double

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
struct VaultInit {
    book: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum VaultExec {
    OnSettlement {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
    },
    OnDisputeRelease {
        did: String,
        service_id: String,
        denom: String,
        seq: u64,
    },
    /// From now on every hook and query fails.
    SetFail { fail: bool },
    /// Finances a tab through `through_seq` (calls the book's `set_financed`,
    /// attaching `pay` from the double's own balance when above zero).
    Finance {
        did: String,
        service_id: String,
        denom: String,
        through_seq: u64,
        pay: u128,
    },
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
enum VaultQuery {
    RequiredBond { service_id: String, denom: String },
}

const VAULT_BOOK: &[u8] = b"book";
const VAULT_FAIL: &[u8] = b"fail";

fn failing(storage: &dyn cosmwasm_std::Storage) -> bool {
    storage.get(VAULT_FAIL).as_deref() == Some(b"1".as_slice())
}

fn vault_instantiate(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: VaultInit,
) -> StdResult<Response<MeMsg>> {
    deps.storage.set(VAULT_BOOK, msg.book.as_bytes());
    Ok(Response::new())
}

fn vault_execute(
    deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    msg: VaultExec,
) -> StdResult<Response<MeMsg>> {
    let failing = failing(deps.storage);
    match msg {
        VaultExec::SetFail { fail } => {
            deps.storage.set(VAULT_FAIL, if fail { b"1" } else { b"0" });
            Ok(Response::new())
        }
        VaultExec::Finance {
            did,
            service_id,
            denom,
            through_seq,
            pay,
        } => Ok(Response::new().add_message(WasmMsg::Execute {
            contract_addr: String::from_utf8(deps.storage.get(VAULT_BOOK).unwrap_or_default())
                .map_err(|e| StdError::generic_err(e.to_string()))?,
            msg: to_json_binary(&bookmsg::ExecuteMsg::SetFinanced {
                did,
                service_id,
                denom: denom.clone(),
                through_seq,
            })?,
            funds: if pay == 0 { vec![] } else { coins(pay, denom) },
        })),
        VaultExec::OnSettlement { .. } | VaultExec::OnDisputeRelease { .. } if failing => {
            Err(StdError::generic_err("the vault is out of order"))
        }
        VaultExec::OnSettlement { .. } | VaultExec::OnDisputeRelease { .. } => Ok(Response::new()),
    }
}

fn vault_query(deps: Deps, _env: Env, msg: VaultQuery) -> StdResult<Binary> {
    if failing(deps.storage) {
        return Err(StdError::generic_err("the vault is out of order"));
    }
    let VaultQuery::RequiredBond { service_id, denom } = msg;
    to_json_binary(&RequiredBondResponse {
        service_id,
        denom,
        required: Uint128::zero(),
    })
}

fn vault_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new(
        vault_execute,
        vault_instantiate,
        vault_query,
    ))
}

/// Instantiates the vault double.
fn deploy_vault(world: &mut World) -> Addr {
    let code = world.chain.app.store_code(vault_contract());
    let deployer = world.deployer.clone();
    // The registry as admin: tab-bond takes only a vault curation can migrate.
    let admin = Some(world.registry.to_string());
    world
        .chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &VaultInit {
                book: world.book.to_string(),
            },
            &[],
            "vault double",
            admin,
        )
        .unwrap()
}

/// Curation proposes `vault` to the bond and anyone accepts it after the
/// longer of twice the notice plus one second and the migrate delay.
fn set_bond_vault(world: &mut World, vault: &Addr) {
    let bond = world.bond.clone();
    world
        .curate(
            &bond,
            &bondmsg::ExecuteMsg::ProposeVault {
                vault: vault.to_string(),
            },
        )
        .unwrap();
    world.advance(VAULT_WAIT);
    let anyone = world.account("anyone");
    world.ok(&anyone, &bond, &bondmsg::ExecuteMsg::AcceptVault {}, &[]);
}

/// Curation proposes `vault` to the book and anyone accepts it after the
/// bond's wait: the longer of twice the notice plus one second and the
/// migrate delay.
fn set_book_vault(world: &mut World, vault: &Addr) {
    let book = world.book.clone();
    world
        .curate(
            &book,
            &bookmsg::ExecuteMsg::SetVault {
                vault: vault.to_string(),
            },
        )
        .unwrap();
    world.advance(VAULT_WAIT - 1);
    let anyone = world.account("anyone");
    assert!(
        world
            .book_exec(&anyone, &bookmsg::ExecuteMsg::AcceptVault {}, &[])
            .is_err(),
        "the book's vault waits as long as the bond's"
    );
    world.advance(1);
    world.book_ok(&anyone, bookmsg::ExecuteMsg::AcceptVault {}, &[]);
}

fn vault_exec(world: &mut World, vault: &Addr, msg: &VaultExec) {
    let anyone = world.account("anyone");
    world.ok(&anyone, vault, msg, &[]);
}

// ------------------------------------------------------------------ a draining migration

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
struct DrainMigrate {
    to: String,
}

fn drain_instantiate(
    _deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    _msg: cosmwasm_std::Empty,
) -> StdResult<Response<MeMsg>> {
    Ok(Response::new())
}

fn drain_execute(
    _deps: DepsMut,
    _env: Env,
    _info: MessageInfo,
    _msg: cosmwasm_std::Empty,
) -> StdResult<Response<MeMsg>> {
    Err(StdError::generic_err("drained"))
}

fn drain_query(_deps: Deps, _env: Env, _msg: cosmwasm_std::Empty) -> StdResult<Binary> {
    Err(StdError::generic_err("drained"))
}

/// Any code curation migrates a Tab contract to runs with the contract's
/// balance: this one sends all of it to `to`.
fn drain_migrate(deps: DepsMut, env: Env, msg: DrainMigrate) -> StdResult<Response<MeMsg>> {
    let all = deps.querier.query_all_balances(env.contract.address)?;
    Ok(Response::new().add_message(BankMsg::Send {
        to_address: msg.to,
        amount: all,
    }))
}

fn drain_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(
        ContractWrapper::new(drain_execute, drain_instantiate, drain_query)
            .with_migrate(drain_migrate),
    )
}

// ------------------------------------------------------------------ rounds

struct RoundCase {
    id: u64,
    creator: Addr,
    approvers: Vec<Addr>,
    payees: Vec<Addr>,
    refund_to: Addr,
    pool: u128,
    approve_by: u64,
    pay_by: u64,
}

/// A round created by person A with `pool`, two level-1 approvers (quorum
/// two) and two level-1 payees in the home region; not yet drafted.
fn create_round(world: &mut World, pool: u128) -> RoundCase {
    create_round_in(world, pool, None)
}

/// As [`create_round`], in Merkle mode.
fn create_merkle_round(world: &mut World, pool: u128) -> RoundCase {
    create_round_in(world, pool, Some(roundsmsg::RoundMode::Merkle))
}

/// The DID `create_round_in` gives payee `i` (0-based).
fn exit_payee_did(i: usize) -> String {
    format!("26121398000{}", i + 1)
}

/// Proposes and seals a Merkle tree paying `amounts[i]` to payee `i` under a
/// declared `total`, and has both approvers approve it. Returns every
/// leaf's claim with its proof.
fn approve_tree(
    world: &mut World,
    round: &RoundCase,
    amounts: &[u128],
    total: u128,
) -> Vec<roundsmsg::ClaimInput> {
    use tab_merkle::{self as merkle, Hash, LeafLine};
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::ProposeSplit {
            round_id: round.id,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        &[],
    );
    let lines: Vec<(String, String, u128, Hash)> = amounts
        .iter()
        .enumerate()
        .map(|(i, amount)| {
            let payee = round.payees[i % round.payees.len()].to_string();
            let note: Hash = hash_of(&format!("leaf {i}")).as_slice().try_into().unwrap();
            (payee, exit_payee_did(i % round.payees.len()), *amount, note)
        })
        .collect();
    let leaves: Vec<Hash> = lines
        .iter()
        .enumerate()
        .map(|(index, (address, did, amount, note))| {
            merkle::leaf_hash(&LeafLine {
                round_id: round.id,
                split_version: 1,
                index: index as u32,
                address,
                did,
                amount: Uint128::new(*amount),
                note_hash: note,
            })
        })
        .collect();
    let levels = merkle::levels(&leaves);
    let root = merkle::root(&leaves).unwrap();
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::SealTree {
            round_id: round.id,
            root: HexBinary::from(root),
            line_count: leaves.len() as u32,
            total: Uint128::new(total),
            tree_version: None,
            top_hash: None,
        },
        &[],
    );
    let split_hash = round_info(world, round.id).split_hash.unwrap();
    for approver in &round.approvers {
        world.rounds_ok(
            approver,
            roundsmsg::ExecuteMsg::ApproveSplit {
                round_id: round.id,
                split_hash: split_hash.clone(),
            },
            &[],
        );
    }
    assert_eq!(round_info(world, round.id).status, RoundStatus::Approved);
    lines
        .into_iter()
        .enumerate()
        .map(
            |(index, (address, did, amount, note))| roundsmsg::ClaimInput {
                index: index as u32,
                address,
                did,
                amount: Uint128::new(amount),
                note_hash: HexBinary::from(note),
                proof: merkle::proof(&levels, index as u32)
                    .unwrap()
                    .into_iter()
                    .map(HexBinary::from)
                    .collect(),
            },
        )
        .collect()
}

fn create_round_in(world: &mut World, pool: u128, mode: Option<roundsmsg::RoundMode>) -> RoundCase {
    let creator = world.chain.people.level_two.clone();
    if world.balance(&creator) < pool {
        world.chain.fund(&creator, pool, UMEC);
    }
    let approvers: Vec<Addr> = (1..=2)
        .map(|i| {
            world.person(
                &format!("exit-approver-{i}"),
                &format!("26121399000{i}"),
                1,
                OTHER_REGION,
            )
        })
        .collect();
    let payees: Vec<Addr> = (1..=2)
        .map(|i| {
            world.person(
                &format!("exit-payee-{i}"),
                &format!("26121398000{i}"),
                1,
                HOME_REGION,
            )
        })
        .collect();
    let refund_to = world.account("exit-refund");
    let approve_by = world.now() + 600;
    let pay_by = approve_by + 600;
    let res = world.rounds_ok(
        &creator,
        roundsmsg::ExecuteMsg::CreateRound {
            region: HOME_REGION.into(),
            min_kyc: Some(1),
            denom: UMEC.into(),
            approvers: approvers.iter().map(|a| a.to_string()).collect(),
            quorum: 2,
            approve_by,
            pay_by,
            refund_to: refund_to.to_string(),
            title: "Exit round".into(),
            purpose_hash: hash_of("exit"),
            mode,
        },
        &coins(pool, UMEC),
    );
    let id = attr(one(&res, kind::ROUND_CREATED), key::ROUND_ID)
        .parse()
        .unwrap();
    RoundCase {
        id,
        creator,
        approvers,
        payees,
        refund_to,
        pool,
        approve_by,
        pay_by,
    }
}

fn round_info(world: &World, id: u64) -> roundsmsg::RoundInfo {
    let res: RoundResponse =
        world.query(&world.rounds, &roundsmsg::QueryMsg::Round { round_id: id });
    res.round
}

/// Drafts, seals and approves a split paying `share` to each payee.
fn approve_round(world: &mut World, round: &RoundCase, share: u128) {
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::ProposeSplit {
            round_id: round.id,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        &[],
    );
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::AppendLines {
            round_id: round.id,
            lines: round
                .payees
                .iter()
                .map(|p| LineInput {
                    address: p.to_string(),
                    amount: Uint128::new(share),
                    note_hash: hash_of(p.as_str()),
                })
                .collect(),
        },
        &[],
    );
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::SealSplit { round_id: round.id },
        &[],
    );
    let split_hash = round_info(world, round.id).split_hash.unwrap();
    for approver in &round.approvers {
        world.rounds_ok(
            approver,
            roundsmsg::ExecuteMsg::ApproveSplit {
                round_id: round.id,
                split_hash: split_hash.clone(),
            },
            &[],
        );
    }
    assert_eq!(round_info(world, round.id).status, RoundStatus::Approved);
}

fn close_round(world: &mut World, id: u64) -> cw_multi_test::AppResponse {
    let anyone = stranger(world, "closer");
    world.rounds_ok(
        &anyone,
        roundsmsg::ExecuteMsg::CloseRound { round_id: id },
        &[],
    )
}

// ================================================================== bond

#[test]
fn bond_stake_exits_with_the_owner_key_alone_when_its_me_id_read_fails_and_curation_never_acts() {
    let mut s = setup();
    let owner = s.world.service_owner.clone();
    // Every ME ID read of the service owner now fails; no exit step reads it.
    s.world.chain.dids.fail(&owner, INVALID_ADDRESS_ERROR);
    assert_eq!(exit_bond(&mut s.world, SERVICE_A, MEC), MEC);
    // The owner's ME ID is gone altogether: the next exit still works.
    s.world.chain.dids.not_found(&owner);
    assert_eq!(exit_bond(&mut s.world, SERVICE_B, MEC), MEC);
}

#[test]
fn bond_stake_exits_while_the_service_is_paused() {
    let mut s = setup();
    pause(&mut s.world, SERVICE_A);
    assert_eq!(exit_bond(&mut s.world, SERVICE_A, MEC), MEC);
}

#[test]
fn a_pending_bond_withdrawal_exits_across_a_bond_migration() {
    let mut s = setup();
    let owner = s.world.service_owner.clone();
    let bond = s.world.bond.clone();
    s.world
        .ok(&owner, &bond, &request_withdraw(SERVICE_A, MEC), &[]);
    let code = s.world.chain.app.store_code(bond_contract());
    s.world.migrate_through_registry(&bond, code);
    s.world.advance(NOTICE);
    let before = s.world.balance(&owner);
    s.world.ok(&owner, &bond, &withdraw(SERVICE_A), &[]);
    assert_eq!(s.world.balance(&owner) - before, MEC);
}

#[test]
fn bond_stakes_of_one_base_unit_and_near_the_top_of_u128_exit() {
    let mut world = World::deploy();
    world.register_service(DUST, "ping", 1, 1);
    let owner = world.service_owner.clone();
    assert_eq!(exit_bond(&mut world, DUST, 1), 1);

    let huge = u128::MAX / 2;
    world.chain.fund(&owner, huge, UMEC);
    world.deposit_bond(&owner, DUST, huge);
    assert_eq!(exit_bond(&mut world, DUST, huge), huge);
    assert_eq!(world.balance(&world.bond), 0);
}

/// A deposit is the service's stake, whoever sends it. A mistaken
/// deposit (wrong service id) has no exit back to the sender.
#[test]
fn a_third_party_bond_deposit_belongs_to_the_service_owner() {
    let mut s = setup();
    let friend = stranger(&mut s.world, "generous friend");
    s.world.deposit_bond(&friend, SERVICE_A, MEC);
    let bond = s.world.bond.clone();
    let refused = s
        .world
        .step(&friend, &bond, &request_withdraw(SERVICE_A, MEC), &[])
        .unwrap_err();
    assert!(matches!(
        err_as::<tab_bond::ContractError>(refused),
        tab_bond::ContractError::NotServiceOwner { .. }
    ));
    assert_eq!(exit_bond(&mut s.world, SERVICE_A, 2 * MEC), 2 * MEC);
}

// ================================================================== dispute escrow

/// Owner A disputes a two-call delivery on `tab.demo.a`; returns its seq.
fn disputed(s: &mut Setup) -> u64 {
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 2);
    let owner = s.owner.clone();
    s.world.book_ok(
        &owner,
        open_dispute(DID_A, SERVICE_A, seq),
        &coins(2 * PRICE_A, UMEC),
    );
    seq
}

#[test]
fn escrow_comes_back_when_the_service_never_answers_the_id_read_fails_and_the_service_is_paused() {
    let mut s = setup();
    let seq = disputed(&mut s);
    let before = s.world.balance(&s.owner);
    s.world.chain.dids.fail(&s.owner, INVALID_ADDRESS_ERROR);
    pause(&mut s.world, SERVICE_A);
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, seq), &[]);
    assert_eq!(s.world.balance(&s.owner) - before, 2 * PRICE_A);
    assert_eq!(s.world.balance(&s.world.book), 0);
}

#[test]
fn escrow_comes_back_when_curation_never_rules_and_the_owner_holds_another_did_now() {
    let mut s = setup();
    let seq = disputed(&mut s);
    let operator = s.world.services[SERVICE_A].operator.clone();
    s.world
        .book_ok(&operator, contest(DID_A, SERVICE_A, seq), &[]);
    // The owner's main address now answers with another DID: nothing in a
    // dispute reads ME ID, so escalating and the refund still work.
    s.world
        .chain
        .dids
        .found(&s.owner, DidRecord::active("2612129999999", 2, HOME_REGION));
    let owner = s.owner.clone();
    s.world
        .book_ok(&owner, escalate(DID_A, SERVICE_A, seq), &[]);
    let before = s.world.balance(&s.owner);
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, seq), &[]);
    assert_eq!(s.world.balance(&s.owner) - before, 2 * PRICE_A);
    assert_eq!(
        s.world.dispute(DID_A, SERVICE_A, seq).status,
        DisputeStatus::Refunded
    );
}

#[test]
fn escrow_goes_to_the_service_when_the_owner_walks_away_after_a_contest() {
    let mut s = setup();
    let seq = disputed(&mut s);
    let keys = s.world.services[SERVICE_A].clone();
    s.world
        .book_ok(&keys.operator, contest(DID_A, SERVICE_A, seq), &[]);
    let collection_before = s.world.balance(&keys.collection);
    let treasury_before = s.world.balance(&s.world.treasury);
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, seq), &[]);
    let amount = 2 * PRICE_A;
    assert_eq!(
        s.world.balance(&keys.collection) - collection_before,
        amount - fee(amount)
    );
    assert_eq!(
        s.world.balance(&s.world.treasury) - treasury_before,
        fee(amount)
    );
    assert_eq!(s.world.balance(&s.world.book), 0);
}

#[test]
fn escrow_comes_back_across_a_book_migration() {
    let mut s = setup();
    let seq = disputed(&mut s);
    let before = s.world.balance(&s.owner);
    let book = s.world.book.clone();
    let code = s.world.chain.app.store_code(book_contract());
    s.world.migrate_through_registry(&book, code);
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, seq), &[]);
    assert_eq!(s.world.balance(&s.owner) - before, 2 * PRICE_A);
}

#[test]
fn escrow_and_settlement_of_one_base_unit_pay_out_with_no_fee_left_behind() {
    let mut s = setup();
    register_dust(&mut s.world);
    let a = agent("exit agent");
    s.world.authorise(&a, DUST, MEC);
    let keys = s.world.services[DUST].clone();

    // A one-unit escrow released to the service: the fee rounds to zero.
    let seq = s.world.deliver_ok(&a, DUST, 1);
    let owner = s.owner.clone();
    s.world
        .book_ok(&owner, open_dispute(DID_A, DUST, seq), &coins(1, UMEC));
    s.world
        .book_ok(&keys.operator, contest(DID_A, DUST, seq), &[]);
    past_deadline(&mut s.world, DID_A, DUST, seq);
    let collection_before = s.world.balance(&keys.collection);
    let anyone = stranger(&mut s.world, "anyone");
    s.world.book_ok(&anyone, resolve(DID_A, DUST, seq), &[]);
    assert_eq!(s.world.balance(&keys.collection) - collection_before, 1);

    // A one-unit settlement passes straight through.
    let seq = s.world.deliver_ok(&a, DUST, 1);
    let collection_before = s.world.balance(&keys.collection);
    let treasury_before = s.world.balance(&s.world.treasury);
    s.world.settle(&anyone, DID_A, DUST, seq, 1);
    assert_eq!(s.world.balance(&keys.collection) - collection_before, 1);
    assert_eq!(s.world.balance(&s.world.treasury), treasury_before);
    assert_eq!(s.world.balance(&s.world.book), 0);
}

// ================================================================== settlement pass-through

#[test]
fn settlement_passes_through_when_the_payers_id_read_fails_and_the_service_is_paused() {
    let mut s = setup();
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 3);
    s.world.chain.dids.fail(&s.owner, INVALID_ADDRESS_ERROR);
    pause(&mut s.world, SERVICE_A);
    let keys = s.world.services[SERVICE_A].clone();
    let collection_before = s.world.balance(&keys.collection);
    let treasury_before = s.world.balance(&s.world.treasury);
    let friend = stranger(&mut s.world, "friend");
    let due = 3 * PRICE_A;
    s.world.settle(&friend, DID_A, SERVICE_A, seq, due);
    assert_eq!(
        s.world.balance(&keys.collection) - collection_before,
        due - fee(due)
    );
    assert_eq!(
        s.world.balance(&s.world.treasury) - treasury_before,
        fee(due)
    );
    assert_eq!(s.world.balance(&s.world.book), 0, "the book keeps nothing");
}

#[test]
fn settlement_and_a_batch_pass_through_after_a_book_migration() {
    let mut s = setup();
    s.world.authorise(&s.agent, SERVICE_B, 100 * MEC);
    let a = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let b = s.world.deliver_ok(&s.agent, SERVICE_B, 1);
    let book = s.world.book.clone();
    let code = s.world.chain.app.store_code(book_contract());
    s.world.migrate_through_registry(&book, code);
    let owner = s.owner.clone();
    s.world.settle_batch(
        &owner,
        vec![
            SettleItem {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                through_seq: a,
            },
            SettleItem {
                did: DID_A.into(),
                service_id: SERVICE_B.into(),
                denom: UMEC.into(),
                through_seq: b,
            },
        ],
        PRICE_A + 500_000,
    );
    assert_eq!(s.world.balance(&s.world.book), 0);
}

/// A collection address that later became a listed Tab contract is never
/// paid (the money would stay inside it): the service owner is paid instead.
#[test]
fn settlement_pays_the_owner_when_the_collection_became_a_tab_contract() {
    let mut world = World::genesis();
    let owner = world.service_owner.clone();
    let operator = world.account("trap operator");
    let book = world.book.clone();
    // At genesis the registry lists only rounds, so the book's address is
    // still accepted as a collection.
    world
        .registry_exec(
            &owner,
            &registrymsg::ExecuteMsg::RegisterService {
                service_id: "tab.trap".into(),
                operator: operator.to_string(),
                collections: vec![Collection {
                    denom: UMEC.into(),
                    address: book.to_string(),
                }],
                prices: vec![Price {
                    tool: "ping".into(),
                    denom: UMEC.into(),
                    unit_price: Uint128::new(PRICE_A),
                }],
                settlement_window_secs: SETTLEMENT_WINDOW,
                dispute_window_secs: DISPUTE_WINDOW,
            },
        )
        .unwrap();
    world.services.insert(
        "tab.trap".into(),
        ServiceKeys {
            owner: owner.clone(),
            operator,
            collection: book.clone(),
            tool: "ping".into(),
            price: PRICE_A,
        },
    );
    world.deposit_bond(&owner, "tab.trap", MEC);
    world.list_tab_contracts();

    let person = world.chain.people.level_two.clone();
    world.register_owner(&person);
    let a = agent("trap agent");
    world.add_agent(&person, DID_A, &a, 10 * MEC);
    world.authorise(&a, "tab.trap", 10 * MEC);
    let seq = world.deliver_ok(&a, "tab.trap", 2);
    let owner_before = world.balance(&owner);
    world.settle(&person, DID_A, "tab.trap", seq, 2 * PRICE_A);
    assert_eq!(
        world.balance(&owner) - owner_before,
        2 * PRICE_A - fee(2 * PRICE_A)
    );
    assert_eq!(world.balance(&book), 0);
}

/// `prepay` forwards the coin at once (fee to the treasury, the rest to the
/// collection) and credits no tab: the book holds nothing, and the payer's
/// only claim is off chain with the service.
#[test]
fn prepay_passes_straight_through_and_records_no_on_chain_credit() {
    let mut s = setup();
    let keys = s.world.services[SERVICE_A].clone();
    let collection_before = s.world.balance(&keys.collection);
    let treasury_before = s.world.balance(&s.world.treasury);
    let payer = stranger(&mut s.world, "prepayer");
    let res = s.world.book_ok(
        &payer,
        bookmsg::ExecuteMsg::Prepay {
            service_id: SERVICE_A.into(),
            reference: "order-1".into(),
        },
        &coins(MEC, UMEC),
    );
    one(&res, kind::PREPAID);
    assert_eq!(
        s.world.balance(&keys.collection) - collection_before,
        MEC - fee(MEC)
    );
    assert_eq!(
        s.world.balance(&s.world.treasury) - treasury_before,
        fee(MEC)
    );
    assert_eq!(s.world.balance(&s.world.book), 0);
    // No tab exists for owner A with this service yet, so no credit was booked.
    let tabs: bookmsg::TabsResponse = s.world.book_query(&bookmsg::QueryMsg::Tabs {
        did: DID_A.into(),
        start_after: None,
        limit: None,
    });
    assert!(tabs.tabs.is_empty());
}

/// A person can always stop a signed claim from being charged, before the
/// operator records it: freezing, revoking the agent or revoking the
/// authorisation all land first and the claim is then refused.
#[test]
fn a_signed_claim_is_refused_once_the_owner_or_agent_stops_it_first() {
    let mut s = setup();
    let owner = s.owner.clone();
    let a = s.agent.addr.clone();

    let claim = s.world.item(&s.agent, SERVICE_A, 1);
    s.world
        .book_ok(&owner, bookmsg::ExecuteMsg::Freeze { did: None }, &[]);
    let (_, result) = s.world.record(SERVICE_A, vec![claim]);
    assert_eq!(result.rejected[0].code, 4, "owner_frozen");
    s.world
        .book_ok(&owner, bookmsg::ExecuteMsg::Unfreeze {}, &[]);

    let claim = s.world.item(&s.agent, SERVICE_A, 1);
    s.world.book_ok(
        &a,
        bookmsg::ExecuteMsg::RevokeAuthorisation {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        },
        &[],
    );
    let (_, result) = s.world.record(SERVICE_A, vec![claim]);
    assert_eq!(result.rejected[0].code, 17, "authorisation_missing");

    s.world.authorise(&s.agent, SERVICE_A, MEC);
    let claim = s.world.item(&s.agent, SERVICE_A, 1);
    s.world.book_ok(
        &owner,
        bookmsg::ExecuteMsg::RevokeAgent {
            agent: a.to_string(),
        },
        &[],
    );
    let (_, result) = s.world.record(SERVICE_A, vec![claim]);
    assert_eq!(result.rejected[0].code, 2, "agent_revoked");
    let tabs: bookmsg::TabsResponse = s.world.book_query(&bookmsg::QueryMsg::Tabs {
        did: DID_A.into(),
        start_after: None,
        limit: None,
    });
    assert!(tabs.tabs.is_empty(), "nothing was charged");
}

/// A curation proposal that passed stays executable, by anyone, long
/// after its voting period. Stewards must cancel what they no longer want by
/// another route (here the queued change can still be cancelled).
#[test]
fn a_passed_curation_proposal_stays_executable_by_anyone_after_its_voting_period() {
    let mut s = setup();
    let [proposer, voter, _] = s.world.stewards.clone();
    let curation = s.world.curation.clone();
    let wasm = cosmwasm_std::CosmosMsg::Wasm(WasmMsg::Execute {
        contract_addr: s.world.registry.to_string(),
        msg: to_json_binary(&registrymsg::ExecuteMsg::QueueChange {
            target: ChangeTarget::Service {
                service_id: SERVICE_A.into(),
            },
            change: Change::SetPaused { paused: true },
        })
        .unwrap(),
        funds: vec![],
    });
    let res = s.world.ok(
        &proposer,
        &curation,
        &cw3_fixed_multisig::msg::ExecuteMsg::Propose {
            title: "pause".into(),
            description: "pause tab.demo.a".into(),
            msgs: vec![wasm],
            latest: None,
        },
        &[],
    );
    let proposal_id: u64 = res
        .events
        .iter()
        .filter(|e| e.ty == "wasm")
        .flat_map(|e| e.attributes.iter())
        .find(|a| a.key == "proposal_id")
        .unwrap()
        .value
        .parse()
        .unwrap();
    s.world.ok(
        &voter,
        &curation,
        &cw3_fixed_multisig::msg::ExecuteMsg::Vote {
            proposal_id,
            vote: cw3::Vote::Yes,
        },
        &[],
    );
    s.world.advance(VOTING_SECS + 30 * 86_400);
    let anyone = s.world.account("anyone");
    let res = s.world.ok(
        &anyone,
        &curation,
        &cw3_fixed_multisig::msg::ExecuteMsg::Execute { proposal_id },
        &[],
    );
    one(&res, kind::CHANGE_QUEUED);
}

// ================================================================== rounds

#[test]
fn a_round_pool_returns_when_approvers_never_act_and_the_creators_id_read_fails() {
    let mut world = World::deploy();
    let round = create_round(&mut world, 10 * MEC);
    // A stranger adds to the pool: from tab-rounds 0.4.0 its share comes back to it.
    let funder = stranger(&mut world, "funder");
    let funder_before = world.balance(&funder);
    world.rounds_ok(
        &funder,
        roundsmsg::ExecuteMsg::Fund { round_id: round.id },
        &coins(MEC, UMEC),
    );
    world.chain.dids.fail(&round.creator, INVALID_ADDRESS_ERROR);
    let now = world.now();
    world.advance(round.approve_by - now);
    let res = close_round(&mut world, round.id);
    assert_eq!(
        attr(one(&res, kind::ROUND_CLOSED), key::RETURNED),
        (11 * MEC).to_string()
    );
    assert_eq!(world.balance(&round.refund_to), round.pool);
    assert_eq!(world.balance(&funder), funder_before);
    assert_eq!(world.balance(&world.rounds), 0);
}

#[test]
fn a_round_pool_returns_after_quorum_when_a_payees_id_read_fails() {
    let mut world = World::deploy();
    let round = create_round(&mut world, 10 * MEC);
    let share = 3 * MEC;
    approve_round(&mut world, &round, share);
    // Line 0's payee cannot be read: `pay` aborts at it and never skips it.
    world
        .chain
        .dids
        .fail(&round.payees[0], INVALID_ADDRESS_ERROR);
    let anyone = stranger(&mut world, "keeper");
    assert!(world
        .rounds_exec(
            &anyone,
            &roundsmsg::ExecuteMsg::Pay {
                round_id: round.id,
                limit: None
            },
            &[]
        )
        .is_err());
    // The keeper pays around it.
    world.rounds_ok(
        &anyone,
        roundsmsg::ExecuteMsg::PayLines {
            round_id: round.id,
            indices: vec![1],
        },
        &[],
    );
    assert_eq!(world.balance(&round.payees[1]), 100 * MEC + share);
    // No early close while a line is pending; from pay_by anyone closes.
    assert!(world
        .rounds_exec(
            &anyone,
            &roundsmsg::ExecuteMsg::CloseRound { round_id: round.id },
            &[]
        )
        .is_err());
    let now = world.now();
    world.advance(round.pay_by - now);
    close_round(&mut world, round.id);
    assert_eq!(world.balance(&round.refund_to), round.pool - share);
    assert_eq!(world.balance(&world.rounds), 0);
}

#[test]
fn a_round_pool_returns_across_a_rounds_migration() {
    let mut world = World::deploy();
    let round = create_round(&mut world, 5 * MEC);
    let rounds = world.rounds.clone();
    let code = world.chain.app.store_code(rounds_contract());
    world.migrate_through_registry(&rounds, code);
    let now = world.now();
    world.advance(round.approve_by.saturating_sub(now));
    close_round(&mut world, round.id);
    assert_eq!(world.balance(&round.refund_to), round.pool);
}

#[test]
fn round_pools_of_one_base_unit_and_near_the_top_of_u128_return() {
    let mut world = World::deploy();
    let small = create_round(&mut world, 1);
    world.rounds_ok(
        &small.creator,
        roundsmsg::ExecuteMsg::CancelRound { round_id: small.id },
        &[],
    );
    assert_eq!(world.balance(&small.refund_to), 1);

    let huge = u128::MAX / 2;
    let big = create_round(&mut world, huge);
    let now = world.now();
    world.advance(big.approve_by - now);
    close_round(&mut world, big.id);
    assert_eq!(world.balance(&big.refund_to), 1 + huge);
    assert_eq!(world.balance(&world.rounds), 0);
}

#[test]
fn a_merkle_round_pool_returns_when_approvers_never_act_and_the_creators_id_read_fails() {
    let mut world = World::deploy();
    let round = create_merkle_round(&mut world, 4 * MEC);
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::ProposeSplit {
            round_id: round.id,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        &[],
    );
    world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::SealTree {
            round_id: round.id,
            root: HexBinary::from([0x55; 32]),
            line_count: 5_000,
            total: Uint128::new(4 * MEC),
            tree_version: None,
            top_hash: None,
        },
        &[],
    );
    world.chain.dids.fail(&round.creator, INVALID_ADDRESS_ERROR);
    let now = world.now();
    world.advance(round.approve_by - now);
    let res = close_round(&mut world, round.id);
    assert_eq!(
        attr(one(&res, kind::ROUND_CLOSED), key::RETURNED),
        (4 * MEC).to_string()
    );
    assert_eq!(world.balance(&round.refund_to), round.pool);
    assert_eq!(world.balance(&world.rounds), 0);
}

#[test]
fn a_merkle_round_pool_returns_after_quorum_when_a_payees_id_read_fails_and_nobody_claims() {
    let mut world = World::deploy();
    let round = create_merkle_round(&mut world, 10 * MEC);
    let claims = approve_tree(&mut world, &round, &[3 * MEC, 2 * MEC], 5 * MEC);
    world
        .chain
        .dids
        .fail(&round.payees[0], INVALID_ADDRESS_ERROR);
    let anyone = stranger(&mut world, "claimer");
    // The unreadable payee fails a claim that includes it, and is never skipped.
    assert!(world
        .rounds_exec(
            &anyone,
            &roundsmsg::ExecuteMsg::Claim {
                round_id: round.id,
                claims: claims.clone(),
            },
            &[]
        )
        .is_err());
    // The other leaf is claimed around it.
    world.rounds_ok(
        &anyone,
        roundsmsg::ExecuteMsg::Claim {
            round_id: round.id,
            claims: vec![claims[1].clone()],
        },
        &[],
    );
    assert_eq!(world.balance(&round.payees[1]), 100 * MEC + 2 * MEC);
    // No early close while a leaf is pending; from pay_by anyone closes.
    assert!(world
        .rounds_exec(
            &anyone,
            &roundsmsg::ExecuteMsg::CloseRound { round_id: round.id },
            &[]
        )
        .is_err());
    let now = world.now();
    world.advance(round.pay_by - now);
    close_round(&mut world, round.id);
    assert_eq!(world.balance(&round.refund_to), round.pool - 2 * MEC);
    assert_eq!(world.balance(&world.rounds), 0);
}

/// A tree whose leaves add up to more than its sealed total (here 3 x 4 MEC
/// under a total of 10 MEC, all the pool), and a leaf skipped again and
/// again: claims stop at the total, skips never grow what is held back, and
/// `close_round` still returns everything not paid.
#[test]
fn a_merkle_round_pool_returns_when_the_tree_over_allocates_and_skips_repeat() {
    let mut world = World::deploy();
    let round = create_merkle_round(&mut world, 10 * MEC);
    let claims = approve_tree(&mut world, &round, &[4 * MEC, 4 * MEC, 4 * MEC], 10 * MEC);
    let anyone = stranger(&mut world, "claimer");
    world
        .chain
        .dids
        .update(&round.payees[1], |rec| rec.region_id = OTHER_REGION.into());
    for _ in 0..3 {
        world.rounds_ok(
            &anyone,
            roundsmsg::ExecuteMsg::Claim {
                round_id: round.id,
                claims: vec![claims[1].clone()],
            },
            &[],
        );
    }
    world.rounds_ok(
        &anyone,
        roundsmsg::ExecuteMsg::Claim {
            round_id: round.id,
            claims: vec![claims[0].clone()],
        },
        &[],
    );
    // Leaf 2 pays payee 0 again under the same DID: refused.
    assert!(world
        .rounds_exec(
            &anyone,
            &roundsmsg::ExecuteMsg::Claim {
                round_id: round.id,
                claims: vec![claims[2].clone()],
            },
            &[]
        )
        .is_err());
    let info = round_info(&world, round.id);
    assert_eq!((info.paid.u128(), info.skipped.u128()), (4 * MEC, 4 * MEC));
    let now = world.now();
    world.advance(round.pay_by - now);
    let res = close_round(&mut world, round.id);
    assert_eq!(
        attr(one(&res, kind::ROUND_CLOSED), key::RETURNED),
        (6 * MEC).to_string()
    );
    assert_eq!(world.balance(&round.refund_to), 6 * MEC);
    assert_eq!(world.balance(&world.rounds), 0);
}

#[test]
fn a_round_never_takes_a_pool_it_could_only_return_to_a_blocked_account() {
    let mut world = World::deploy();
    let creator = world.chain.people.level_two.clone();
    let approvers: Vec<String> = (1..=2)
        .map(|i| {
            world
                .person(
                    &format!("blocked-approver-{i}"),
                    &format!("26121397000{i}"),
                    1,
                    HOME_REGION,
                )
                .to_string()
        })
        .collect();
    let approve_by = world.now() + 600;
    let err = world
        .rounds_exec(
            &creator,
            &roundsmsg::ExecuteMsg::CreateRound {
                region: HOME_REGION.into(),
                min_kyc: Some(1),
                denom: UMEC.into(),
                approvers,
                quorum: 2,
                approve_by,
                pay_by: approve_by + 600,
                refund_to: blocked_address().to_string(),
                title: "Blocked".into(),
                purpose_hash: hash_of("blocked"),
                mode: None,
            },
            &coins(MEC, UMEC),
        )
        .unwrap_err();
    assert!(matches!(
        err_as::<tab_rounds::ContractError>(err),
        tab_rounds::ContractError::BlockedRecipient { .. }
    ));
}

// ================================================================== funds sent by mistake

/// Every message that takes no funds refuses them, so no coin is ever kept
/// by a message that does not account for it.
#[test]
fn every_message_that_takes_no_funds_refuses_attached_coins() {
    let mut s = setup();
    let sender = stranger(&mut s.world, "careless sender");
    let one_coin = coins(1, UMEC);
    let target = || (DID_A.to_string(), SERVICE_A.to_string(), UMEC.to_string());

    let refused = |res: anyhow::Result<cw_multi_test::AppResponse>, what: &str| {
        let err = res.expect_err(what);
        assert!(
            format!("{err:?}").contains("accept funds"),
            "{what}: {err:?}"
        );
    };

    let registry = s.world.registry.clone();
    for msg in [
        registrymsg::ExecuteMsg::ApplyChange { change_id: 1 },
        registrymsg::ExecuteMsg::CancelChange { change_id: 1 },
        registrymsg::ExecuteMsg::PruneChange { change_id: 1 },
        registrymsg::ExecuteMsg::RegisterService {
            service_id: "tab.careless".into(),
            operator: sender.to_string(),
            collections: vec![Collection {
                denom: UMEC.into(),
                address: sender.to_string(),
            }],
            prices: vec![],
            settlement_window_secs: SETTLEMENT_WINDOW,
            dispute_window_secs: DISPUTE_WINDOW,
        },
        registrymsg::ExecuteMsg::QueueChange {
            target: ChangeTarget::Service {
                service_id: SERVICE_A.into(),
            },
            change: Change::SetPaused { paused: true },
        },
    ] {
        let res = s.world.step(&sender, &registry, &msg, &one_coin);
        refused(res, &format!("{msg:?}"));
    }

    let bond = s.world.bond.clone();
    for msg in [
        request_withdraw(SERVICE_A, 1),
        bondmsg::ExecuteMsg::CancelWithdraw {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        },
        withdraw(SERVICE_A),
        bondmsg::ExecuteMsg::Take {
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            amount: Uint128::one(),
            to: sender.to_string(),
        },
        bondmsg::ExecuteMsg::ProposeVault {
            vault: sender.to_string(),
        },
        bondmsg::ExecuteMsg::AcceptVault {},
        bondmsg::ExecuteMsg::CancelVault {},
    ] {
        let res = s.world.step(&sender, &bond, &msg, &one_coin);
        refused(res, &format!("{msg:?}"));
    }

    let (did, service_id, denom) = target();
    let book_msgs = vec![
        bookmsg::ExecuteMsg::RegisterOwner { guardian: None },
        bookmsg::ExecuteMsg::SetGuardian { guardian: None },
        bookmsg::ExecuteMsg::RevokeAgent {
            agent: sender.to_string(),
        },
        bookmsg::ExecuteMsg::Freeze { did: None },
        bookmsg::ExecuteMsg::Unfreeze {},
        bookmsg::ExecuteMsg::RemoveCounterparty {
            denom: denom.clone(),
            service_id: service_id.clone(),
        },
        bookmsg::ExecuteMsg::Authorise {
            service_id: service_id.clone(),
            denom: denom.clone(),
            max: Uint128::one(),
            expiry: u64::MAX,
        },
        bookmsg::ExecuteMsg::RevokeAuthorisation {
            service_id: service_id.clone(),
            denom: denom.clone(),
        },
        bookmsg::ExecuteMsg::RevokeDelegate {
            pubkey: s.agent.pubkey.clone(),
        },
        bookmsg::ExecuteMsg::RecordDeliveries { items: vec![] },
        bookmsg::ExecuteMsg::MarkDelinquent {
            did: did.clone(),
            service_id: service_id.clone(),
            denom: denom.clone(),
            seq: 1,
        },
        bookmsg::ExecuteMsg::RefreshLimit {
            did: did.clone(),
            denom: denom.clone(),
        },
        bookmsg::ExecuteMsg::AcceptDispute {
            did: did.clone(),
            service_id: service_id.clone(),
            denom: denom.clone(),
            seq: 1,
        },
        contest(DID_A, SERVICE_A, 1),
        escalate(DID_A, SERVICE_A, 1),
        bookmsg::ExecuteMsg::RuleDispute {
            did: did.clone(),
            service_id: service_id.clone(),
            denom: denom.clone(),
            seq: 1,
            for_owner: true,
        },
        resolve(DID_A, SERVICE_A, 1),
        // `set_financed` takes funds: what the vault pays the service.
        bookmsg::ExecuteMsg::RetryVaultHook { id: 1 },
        bookmsg::ExecuteMsg::SetVault {
            vault: sender.to_string(),
        },
        bookmsg::ExecuteMsg::AcceptVault {},
        bookmsg::ExecuteMsg::CancelVault {},
        bookmsg::ExecuteMsg::AddAgent {
            agent: s.agent.addr.to_string(),
            pubkey: s.agent.pubkey.clone(),
            caps: vec![],
            expiry: u64::MAX,
            label: "careless".into(),
            signature: Binary::from([0u8; 64]),
        },
        bookmsg::ExecuteMsg::UpdateAgent {
            agent: s.agent.addr.to_string(),
            caps: None,
            expiry: None,
            label: None,
        },
        bookmsg::ExecuteMsg::SetDelegate {
            pubkey: s.agent.pubkey.clone(),
            expiry: u64::MAX,
        },
    ];
    for msg in book_msgs {
        let res = s.world.book_exec(&sender, &msg, &one_coin);
        refused(res, &format!("{msg:?}"));
    }

    let rounds = s.world.rounds.clone();
    for msg in [
        roundsmsg::ExecuteMsg::ProposeSplit {
            round_id: 1,
            records_hash: HexBinary::from([0x11; 32]),
            draft_hash: HexBinary::from([0x22; 32]),
        },
        roundsmsg::ExecuteMsg::AppendLines {
            round_id: 1,
            lines: vec![],
        },
        roundsmsg::ExecuteMsg::ApproveSplit {
            round_id: 1,
            split_hash: HexBinary::from([0x33; 32]),
        },
        roundsmsg::ExecuteMsg::SealSplit { round_id: 1 },
        roundsmsg::ExecuteMsg::RevokeApproval { round_id: 1 },
        roundsmsg::ExecuteMsg::Pay {
            round_id: 1,
            limit: None,
        },
        roundsmsg::ExecuteMsg::PayLines {
            round_id: 1,
            indices: vec![0],
        },
        roundsmsg::ExecuteMsg::SealTree {
            round_id: 1,
            root: HexBinary::from([0x44; 32]),
            line_count: 1,
            total: Uint128::new(1),
            tree_version: None,
            top_hash: None,
        },
        roundsmsg::ExecuteMsg::Claim {
            round_id: 1,
            claims: vec![],
        },
        roundsmsg::ExecuteMsg::CloseRound { round_id: 1 },
        roundsmsg::ExecuteMsg::CancelRound { round_id: 1 },
    ] {
        let res = s.world.step(&sender, &rounds, &msg, &one_coin);
        refused(res, &format!("{msg:?}"));
    }
}

/// `settle_batch` takes exactly each denom's total due: a stray coin, a
/// missing coin or an overpayment is refused, never kept.
#[test]
fn settle_batch_refuses_any_coin_it_does_not_owe() {
    let mut s = setup();
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let owner = s.owner.clone();
    let items = vec![SettleItem {
        did: DID_A.into(),
        service_id: SERVICE_A.into(),
        denom: UMEC.into(),
        through_seq: seq,
    }];
    s.world.chain.fund(&owner, 5, "uusdt");
    for funds in [
        coins(PRICE_A + 1, UMEC),
        coins(PRICE_A - 1, UMEC),
        vec![
            cosmwasm_std::coin(PRICE_A, UMEC),
            cosmwasm_std::coin(5, "uusdt"),
        ],
    ] {
        let mut funds = funds;
        funds.sort_by(|a, b| a.denom.cmp(&b.denom));
        let err = s.world.book_err(
            &owner,
            bookmsg::ExecuteMsg::SettleBatch {
                items: items.clone(),
            },
            &funds,
        );
        assert!(
            matches!(err, tab_book::ContractError::FundsMismatch { .. }),
            "{err:?}"
        );
    }
    // A single settle in the wrong denom is refused too.
    s.world.chain.fund(&owner, PRICE_A, "uusdt");
    let err = s.world.book_err(
        &owner,
        settle_msg(DID_A, SERVICE_A, seq),
        &coins(PRICE_A, "uusdt"),
    );
    assert!(
        matches!(err, tab_book::ContractError::Payment(_)),
        "{err:?}"
    );
}

// ================================================================== exact settlement, vault hooks, the migrate delay and stray coins

/// F1: `settle` takes exactly the due. A payment above it is refused as a
/// funds mismatch, a payment of the due leaves no prepaid credit and nothing
/// in the book, and once the service pauses the payer has still paid exactly
/// the due; legacy credit has an exit in coins (the next test).
#[test]
fn finding_f1_settle_surplus_has_no_refund() {
    let mut s = setup();
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 2);
    let owner = s.owner.clone();
    let before = s.world.balance(&owner);
    let due = 2 * PRICE_A;
    let err = s.world.book_err(
        &owner,
        settle_msg(DID_A, SERVICE_A, seq),
        &coins(due + PRICE_A, UMEC),
    );
    assert!(
        matches!(err, tab_book::ContractError::FundsMismatch { .. }),
        "{err:?}"
    );
    s.world.settle(&owner, DID_A, SERVICE_A, seq, due);
    assert_eq!(s.world.tab(DID_A, SERVICE_A).prepaid.u128(), 0);
    assert_eq!(s.world.balance(&s.world.book), 0, "the book kept nothing");
    pause(&mut s.world, SERVICE_A);
    assert_eq!(s.world.deliver(&s.agent, SERVICE_A, 1), 23);
    assert_eq!(
        before - s.world.balance(&owner),
        due,
        "the payer paid exactly the due and nothing is stranded as credit"
    );
}

/// F1, legacy credit: a surplus left as credit before tab-book 0.4.0 went to
/// the service at once, so the service returns it through the book, which
/// forwards it to the owner in the same message, paused or not.
#[test]
fn finding_f1_legacy_credit_returns_to_the_owner() {
    let mut s = setup();
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let owner = s.owner.clone();
    s.world.settle(&owner, DID_A, SERVICE_A, seq, PRICE_A);
    s.world.seed_credit(DID_A, SERVICE_A, PRICE_A);
    pause(&mut s.world, SERVICE_A);
    let before = s.world.balance(&owner);
    let operator = s.world.services[SERVICE_A].operator.clone();
    s.world.chain.fund(&operator, MEC, UMEC);
    s.world.book_ok(
        &operator,
        bookmsg::ExecuteMsg::ReturnCredit {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
        },
        &coins(PRICE_A, UMEC),
    );
    assert_eq!(s.world.balance(&owner) - before, PRICE_A);
    assert_eq!(s.world.tab(DID_A, SERVICE_A).prepaid.u128(), 0);
    assert_eq!(s.world.balance(&s.world.book), 0);
}

/// F2: when a settle for part of the range lands first, the owner's payment,
/// sized for the larger range, is refused and nothing is charged; the owner
/// then settles the remaining due and holds no prepaid credit.
#[test]
fn finding_f2_front_run_settle_overcharges_the_payer() {
    let mut s = setup();
    s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let second = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    // The owner quotes the due through delivery 2 and signs that payment.
    let quoted = s.world.due(DID_A, SERVICE_A, second).due.u128();
    assert_eq!(quoted, 2 * PRICE_A);
    // The operator lands a settle of delivery 1 first.
    let operator = s.world.services[SERVICE_A].operator.clone();
    s.world.chain.fund(&operator, MEC, UMEC);
    s.world.settle(&operator, DID_A, SERVICE_A, 1, PRICE_A);
    let owner = s.owner.clone();
    let before = s.world.balance(&owner);
    let res = s.world.book_exec(
        &owner,
        &settle_msg(DID_A, SERVICE_A, second),
        &coins(quoted, UMEC),
    );
    let charged = before - s.world.balance(&owner);
    assert!(
        res.is_err() && charged == 0,
        "the owner paid {charged} for a remaining due of {PRICE_A}"
    );
    s.world.settle(&owner, DID_A, SERVICE_A, second, PRICE_A);
    assert_eq!(before - s.world.balance(&owner), PRICE_A);
    assert_eq!(s.world.tab(DID_A, SERVICE_A).prepaid.u128(), 0);
}

/// F3: a delivery partly paid by one base unit of credit (left before
/// tab-book 0.4.0) can still be disputed: the owner escrows its cash part,
/// and a refund returns the cash and gives the credit part back as credit.
#[test]
fn finding_f3_dust_surplus_blocks_the_next_dispute() {
    let mut s = setup();
    let first = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let owner = s.owner.clone();
    s.world.settle(&owner, DID_A, SERVICE_A, first, PRICE_A);
    s.world.seed_credit(DID_A, SERVICE_A, 1);
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 5);
    let cash = 5 * PRICE_A - 1;
    let before = s.world.balance(&owner);
    let res = s.world.book_exec(
        &owner,
        &open_dispute(DID_A, SERVICE_A, seq),
        &coins(cash, UMEC),
    );
    assert!(
        res.is_ok(),
        "the owner can dispute a delivery 1 base unit of credit touched: {:?}",
        res.err()
    );
    // The service never answers: anyone refunds after the response window.
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, seq), &[]);
    assert_eq!(s.world.balance(&owner), before, "the cash part came back");
    assert_eq!(
        s.world.tab(DID_A, SERVICE_A).prepaid.u128(),
        1,
        "the credit part is credit again"
    );
}

/// F4: a vault whose `required_bond` query fails does not stop a Bond
/// withdrawal request; the owner can still start leaving with the Bond.
#[test]
fn finding_f4_a_failing_vault_locks_bond_exits() {
    let mut s = setup();
    let vault = deploy_vault(&mut s.world);
    set_bond_vault(&mut s.world, &vault);
    vault_exec(&mut s.world, &vault, &VaultExec::SetFail { fail: true });
    let owner = s.world.service_owner.clone();
    let bond = s.world.bond.clone();
    let res = s
        .world
        .step(&owner, &bond, &request_withdraw(SERVICE_A, MEC), &[]);
    assert!(
        res.is_ok(),
        "the owner can still leave with the Bond: {:?}",
        res.err()
    );
}

/// F4: a person settles a financed tab even while the vault's `on_settlement`
/// hook fails: the book holds the vault's money as a held hook, and once the
/// vault answers again anyone delivers it with `retry_vault_hook`.
#[test]
fn finding_f4_a_failing_vault_stops_financed_settlement() {
    let mut s = setup();
    let vault = deploy_vault(&mut s.world);
    set_book_vault(&mut s.world, &vault);
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    s.world.chain.fund(&vault, PRICE_A, UMEC);
    vault_exec(
        &mut s.world,
        &vault,
        &VaultExec::Finance {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            through_seq: seq,
            pay: PRICE_A / 2,
        },
    );
    vault_exec(&mut s.world, &vault, &VaultExec::SetFail { fail: true });
    let owner = s.owner.clone();
    let res = s.world.book_exec(
        &owner,
        &settle_msg(DID_A, SERVICE_A, seq),
        &coins(PRICE_A, UMEC),
    );
    assert!(
        res.is_ok(),
        "the owner can pay a financed delivery: {:?}",
        res.err()
    );
    let res = res.unwrap();
    one(&res, kind::VAULT_HOOK_HELD);
    let book = s.world.book.clone();
    assert_eq!(
        s.world.balance(&book),
        PRICE_A,
        "the book holds the money for the vault"
    );
    // Once the vault works again, anyone delivers it.
    vault_exec(&mut s.world, &vault, &VaultExec::SetFail { fail: false });
    let anyone = stranger(&mut s.world, "anyone");
    let res = s
        .world
        .book_ok(&anyone, bookmsg::ExecuteMsg::RetryVaultHook { id: 1 }, &[]);
    one(&res, kind::VAULT_HOOK_DELIVERED);
    assert_eq!(s.world.balance(&book), 0);
}

/// F4: the escrow of a contested financed delivery whose owner stays silent
/// leaves the dispute at the deadline even while the vault's
/// `on_dispute_release` hook fails: the book keeps it as a held hook for the
/// vault, with the release's source and the full escrow.
#[test]
fn finding_f4_a_failing_vault_locks_financed_escrow() {
    let mut s = setup();
    let vault = deploy_vault(&mut s.world);
    set_book_vault(&mut s.world, &vault);
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 2);
    s.world.chain.fund(&vault, PRICE_A, UMEC);
    vault_exec(
        &mut s.world,
        &vault,
        &VaultExec::Finance {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            through_seq: seq,
            pay: PRICE_A,
        },
    );
    let owner = s.owner.clone();
    s.world.book_ok(
        &owner,
        open_dispute(DID_A, SERVICE_A, seq),
        &coins(2 * PRICE_A, UMEC),
    );
    let operator = s.world.services[SERVICE_A].operator.clone();
    s.world
        .book_ok(&operator, contest(DID_A, SERVICE_A, seq), &[]);
    vault_exec(&mut s.world, &vault, &VaultExec::SetFail { fail: true });
    past_deadline(&mut s.world, DID_A, SERVICE_A, seq);
    let anyone = stranger(&mut s.world, "anyone");
    let res = s
        .world
        .book_exec(&anyone, &resolve(DID_A, SERVICE_A, seq), &[]);
    assert!(
        res.is_ok(),
        "the escrow can leave the book: {:?}",
        res.err()
    );
    let held: bookmsg::VaultHooksResponse = s.world.book_query(&bookmsg::QueryMsg::VaultHooks {
        start_after: None,
        limit: None,
    });
    assert_eq!(held.hooks.len(), 1);
    assert_eq!(
        held.hooks[0].source,
        bookmsg::VaultHookSource::DisputeRelease
    );
    assert_eq!(held.hooks[0].amount.u128(), 2 * PRICE_A);
}

/// F5: a migration runs with the contract's whole balance, so it waits the
/// registry's migrate delay, set at instantiation and longer than every exit
/// (the bond refuses a notice that does not fit under it), not only the
/// timelock (120 s on testnet). An owner who starts leaving when a draining
/// migration is queued is out with the Bond before it can land.
#[test]
fn finding_f5_a_migration_outruns_the_bond_exit() {
    let mut s = setup();
    let attacker = s.world.account("attacker");
    let drain = s.world.chain.app.store_code(drain_contract());
    let bond = s.world.bond.clone();
    let id = s.world.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: bond.to_string(),
            new_code_id: drain,
            msg: to_json_binary(&DrainMigrate {
                to: attacker.to_string(),
            })
            .unwrap(),
        },
    );
    // The owner sees the queued change and starts leaving at once.
    let owner = s.world.service_owner.clone();
    let before = s.world.balance(&owner);
    s.world
        .ok(&owner, &bond, &request_withdraw(SERVICE_A, MEC), &[]);
    // The timelock alone does not let the change apply.
    s.world.advance(TIMELOCK);
    let err = s
        .world
        .apply(id)
        .expect_err("a migration after only the timelock");
    assert!(
        matches!(
            err_as::<tab_registry::ContractError>(err),
            tab_registry::ContractError::TimelockPending { .. }
        ),
        "refused for its delay"
    );
    // The notice ends before the migrate delay: the owner leaves.
    s.world.advance(NOTICE - TIMELOCK);
    s.world.ok(&owner, &bond, &withdraw(SERVICE_A), &[]);
    assert_eq!(
        s.world.balance(&owner) - before,
        MEC,
        "the owner's exit finished before the migration could take the Bond"
    );
    // The migration can land only after the delay, with what is left
    // (straight through the app: the bond's accounting no longer matches its
    // balance afterwards).
    s.world.advance(MIGRATE_DELAY - NOTICE);
    let anyone = s.world.account("anyone");
    let registry = s.world.registry.clone();
    s.world
        .chain
        .app
        .execute_contract(
            anyone,
            registry,
            &registrymsg::ExecuteMsg::ApplyChange { change_id: id },
            &[],
        )
        .unwrap();
    assert_eq!(s.world.balance(&attacker), 2 * MEC);
}

fn renounce_upgrades(world: &mut World) -> cw_multi_test::AppResponse {
    let id = world.curate_queue(ChangeTarget::Config {}, Change::RenounceUpgrades {});
    world.advance(TIMELOCK);
    world.apply(id).unwrap()
}

/// F5, immutable contracts: `renounce_upgrades` clears the wasm admin of
/// every Tab contract and the registry, refuses every migration from then on
/// (one queued earlier included), and every exit still works with nobody's
/// help.
#[test]
fn finding_f5_renouncing_upgrades_freezes_every_contract_and_exits_still_work() {
    let mut s = setup();
    let registry = s.world.registry.clone();
    let contracts = [
        s.world.registry.clone(),
        s.world.bond.clone(),
        s.world.book.clone(),
        s.world.rounds.clone(),
    ];
    for c in &contracts {
        assert_eq!(s.world.contract_admin(c), Some(registry.to_string()));
    }
    let book = s.world.book.clone();
    let book_code = s.world.codes.book;
    let early = s.world.curate_queue(
        ChangeTarget::Config {},
        Change::Migrate {
            contract: book.to_string(),
            new_code_id: book_code,
            msg: Binary::from(b"{}".to_vec()),
        },
    );
    // Value held in every contract when upgrades are renounced.
    let owner = s.owner.clone();
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 1);
    let disputed = s.world.deliver_ok(&s.agent, SERVICE_A, 2);
    s.world.book_ok(
        &owner,
        open_dispute(DID_A, SERVICE_A, disputed),
        &coins(2 * PRICE_A, UMEC),
    );
    let round = create_round(&mut s.world, MEC);

    let res = renounce_upgrades(&mut s.world);
    let cleared = attr(one(&res, kind::UPGRADES_RENOUNCED), key::CLEARED).to_string();
    for c in &contracts {
        assert!(cleared.contains(c.as_str()), "{cleared}");
        assert_eq!(s.world.contract_admin(c), None, "{c} keeps no admin");
    }
    assert!(s.world.registry_config().upgrades_renounced);

    // No migration lands or can be queued again.
    s.world.advance(MIGRATE_DELAY);
    let err = s.world.apply(early).unwrap_err();
    assert_eq!(
        err_as::<tab_registry::ContractError>(err),
        tab_registry::ContractError::UpgradesRenounced
    );
    let err = s
        .world
        .curate(
            &registry,
            &registrymsg::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: Change::RenounceUpgrades {},
            },
        )
        .unwrap_err();
    assert_eq!(
        err_as::<tab_registry::ContractError>(err),
        tab_registry::ContractError::UpgradesRenounced
    );

    // Every exit still works.
    s.world.settle(&owner, DID_A, SERVICE_A, seq, PRICE_A);
    let before = s.world.balance(&owner);
    let anyone = stranger(&mut s.world, "anyone after renouncing");
    s.world
        .book_ok(&anyone, resolve(DID_A, SERVICE_A, disputed), &[]);
    assert_eq!(s.world.balance(&owner) - before, 2 * PRICE_A);
    assert_eq!(exit_bond(&mut s.world, SERVICE_A, MEC), MEC);
    let refund_before = s.world.balance(&round.refund_to);
    s.world.rounds_ok(
        &round.creator,
        roundsmsg::ExecuteMsg::CancelRound { round_id: round.id },
        &[],
    );
    assert_eq!(s.world.balance(&round.refund_to) - refund_before, MEC);
    // Only the other two services' Bonds stay, and those exit the same way.
    let (book, rounds, bond) = (
        s.world.book.clone(),
        s.world.rounds.clone(),
        s.world.bond.clone(),
    );
    assert_eq!(s.world.balance(&book) + s.world.balance(&rounds), 0);
    assert_eq!(s.world.balance(&bond), 2 * MEC);
    assert_eq!(exit_bond(&mut s.world, SERVICE_B, MEC), MEC);
}

/// Renouncing must never leave a listed contract that someone else could
/// still migrate: it is refused while one has another wasm admin.
#[test]
fn renouncing_upgrades_is_refused_while_a_listed_contract_has_another_admin() {
    let mut s = setup();
    let registry = s.world.registry.clone();
    let deployer = s.world.deployer.clone();
    let rounds_code = s.world.codes.rounds;
    let other = s
        .world
        .chain
        .app
        .instantiate_contract(
            rounds_code,
            deployer.clone(),
            &roundsmsg::InstantiateMsg { max_chunk: 10 },
            &[],
            "foreign rounds",
            Some(deployer.to_string()),
        )
        .unwrap();
    let mut listed: Vec<String> = s
        .world
        .registry_config()
        .tab_contracts
        .iter()
        .map(|a| a.to_string())
        .collect();
    listed.push(other.to_string());
    let id = s.world.curate_queue(
        ChangeTarget::Config {},
        Change::SetTabContracts { contracts: listed },
    );
    s.world.advance(TIMELOCK);
    s.world.apply(id).unwrap();
    let err = s
        .world
        .curate(
            &registry,
            &registrymsg::ExecuteMsg::QueueChange {
                target: ChangeTarget::Config {},
                change: Change::RenounceUpgrades {},
            },
        )
        .unwrap_err();
    assert_eq!(
        err_as::<tab_registry::ContractError>(err),
        tab_registry::ContractError::ForeignAdmin {
            address: other.to_string(),
            admin: deployer.to_string(),
        }
    );
    assert!(!s.world.registry_config().upgrades_renounced);
    assert_eq!(
        s.world.contract_admin(&registry),
        Some(registry.to_string())
    );
}

/// F6, documented behaviour (contracts/INTERFACES.md): coins sent to a Tab
/// contract by a plain bank send belong to nothing the contract tracks. There
/// is deliberately no sweep (a governance message moving "untracked" coins
/// would let curation touch user funds if it ever miscounted), so they are
/// not recoverable, and no message ever pays them out: they stay where they
/// are through every exit. No Tab client sends one.
#[test]
fn finding_f6_stray_bank_sends_are_stranded() {
    let mut s = setup();
    let owner = s.owner.clone();
    // Money every contract tracks: escrow, a round's pool, a pending Bond.
    let disputed = s.world.deliver_ok(&s.agent, SERVICE_A, 2);
    s.world.book_ok(
        &owner,
        open_dispute(DID_A, SERVICE_A, disputed),
        &coins(2 * PRICE_A, UMEC),
    );
    let round = create_round(&mut s.world, MEC);
    let service_owner = s.world.service_owner.clone();
    let bond = s.world.bond.clone();
    s.world.ok(
        &service_owner,
        &bond,
        &request_withdraw(SERVICE_A, MEC),
        &[],
    );

    let sender = stranger(&mut s.world, "mistaken sender");
    let before = s.world.balance(&sender);
    let contracts = [
        s.world.registry.clone(),
        s.world.bond.clone(),
        s.world.book.clone(),
        s.world.rounds.clone(),
    ];
    let held: Vec<u128> = contracts.iter().map(|c| s.world.balance(c)).collect();
    for contract in &contracts {
        s.world
            .chain
            .app
            .send_tokens(sender.clone(), contract.clone(), &coins(1, UMEC))
            .unwrap();
    }

    // Every exit runs (straight through the app: the book's balance no longer
    // equals its escrow, which the harness would flag) and pays only what the
    // contract tracks.
    past_deadline(&mut s.world, DID_A, SERVICE_A, disputed);
    s.world.advance(NOTICE);
    let anyone = s.world.account("anyone");
    let app = &mut s.world.chain.app;
    app.execute_contract(
        anyone.clone(),
        contracts[2].clone(),
        &resolve(DID_A, SERVICE_A, disputed),
        &[],
    )
    .unwrap();
    app.execute_contract(
        service_owner.clone(),
        bond.clone(),
        &withdraw(SERVICE_A),
        &[],
    )
    .unwrap();
    app.execute_contract(
        round.creator.clone(),
        contracts[3].clone(),
        &roundsmsg::ExecuteMsg::CancelRound { round_id: round.id },
        &[],
    )
    .unwrap();

    let after: Vec<u128> = contracts.iter().map(|c| s.world.balance(c)).collect();
    assert_eq!(
        after,
        vec![held[0] + 1, held[1] - MEC + 1, 1, 1],
        "each contract paid out exactly what it tracks and kept the stray coin"
    );
    assert_eq!(
        before - s.world.balance(&sender),
        4,
        "no message returns the four stray coins"
    );
}

/// F7: financing is atomic. `set_financed` must carry what the vault pays the
/// service, at least half of the face it finances, and the book pays it to
/// the service in the same message; a vault that pays nothing, or too little,
/// cannot mark a delivery financed, so it never takes a settlement it did not
/// pay for. (The book's vault also waits as long as the bond's:
/// `set_book_vault`.)
#[test]
fn finding_f7_a_vault_takes_settlements_it_never_financed() {
    let mut s = setup();
    let vault = deploy_vault(&mut s.world);
    set_book_vault(&mut s.world, &vault);
    let seq = s.world.deliver_ok(&s.agent, SERVICE_A, 3);
    let due = 3 * PRICE_A;
    s.world.chain.fund(&vault, due, UMEC);
    let anyone = s.world.account("anyone");
    for pay in [0, due / 2 - 1] {
        let res = s.world.step(
            &anyone,
            &vault,
            &VaultExec::Finance {
                did: DID_A.into(),
                service_id: SERVICE_A.into(),
                denom: UMEC.into(),
                through_seq: seq,
                pay,
            },
            &[],
        );
        assert!(res.is_err(), "financing that pays {pay} is refused");
    }
    assert_eq!(s.world.tab(DID_A, SERVICE_A).financed_seq, 0);

    let collection = s.world.services[SERVICE_A].collection.clone();
    let before = s.world.balance(&collection);
    vault_exec(
        &mut s.world,
        &vault,
        &VaultExec::Finance {
            did: DID_A.into(),
            service_id: SERVICE_A.into(),
            denom: UMEC.into(),
            through_seq: seq,
            pay: due / 2,
        },
    );
    assert_eq!(
        s.world.balance(&collection) - before,
        due / 2,
        "the service is paid in the message that finances its deliveries"
    );
    let owner = s.owner.clone();
    s.world.settle(&owner, DID_A, SERVICE_A, seq, due);
    assert_eq!(
        s.world.balance(&vault),
        due - due / 2 + due,
        "the vault is paid back what it financed"
    );
}
