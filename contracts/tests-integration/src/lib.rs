//! Multi-contract tests for Tab: tab-registry, tab-bond, tab-book, tab-rounds
//! and tab-vault together, with the stock cw3-fixed-multisig (2 of 3) as
//! curation, on the `tab_testing` harness (ME ID reads, `multi_send`, blocked
//! accounts and wasmd 0.43's event rules).
//!
//! [`World::deploy`] deploys in the order the testnet deploy uses: curation,
//! rounds, the registry (listing rounds), bond and book, each Tab contract's
//! wasm admin handed to the registry (the registry administers itself too),
//! and then the full `tab_contracts` list queued through a curation proposal
//! and applied after the 120 s timelock; [`World::deploy_vault`] adds the
//! vault later, accepted by book and bond after twice the Bond notice and
//! then listed. Parameters are the testnet values. A deploy can instead list
//! bond and book at genesis, at their predicted instantiate2 addresses
//! (`tests/deploy.rs`).
//!
//! Every execute goes through [`World::step`], which checks every `tab_*`
//! event against its spec and then the invariants of all five contracts (the
//! vault's once it is deployed), so "after every step" is literal. This crate
//! holds tests only and is never built for chain.
#![forbid(unsafe_code)]
use std::collections::BTreeMap;

use cosmwasm_std::{
    coins, from_json, to_json_binary, Addr, Api, Binary, Coin, CosmosMsg, Event, HexBinary, Order,
    Uint128, WasmMsg,
};
use cw_multi_test::{AppResponse, Contract, ContractWrapper, Executor};
use cw_utils::{Duration, Threshold};
use k256::ecdsa::signature::hazmat::PrehashSigner;
use k256::ecdsa::{Signature, SigningKey};
use serde::de::DeserializeOwned;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tab_limit::{BondEntry, CreditTerms, LimitParams, SettlementRecord};
use tab_testing::{DidRecord, MeApi, MeChain, CHAIN_ID, HOME_REGION, MEC, UMEC};
use tab_types::book::{
    AgentCap, CreditLimitResponse, DeliveriesResponse, Delivery, DeliveryItem, DenomCredit,
    DisputeInfo, DisputeResponse, DueResponse, HeadroomResponse, HistoryResponse,
    RecordDeliveriesResult, SettleItem, SettleResult, TabInfo, TabResponse,
};
use tab_types::claim::{add_agent_digest, claim_digest, secp256k1_canonical_address, Claim};
use tab_types::registry::{Change, ChangeTarget, Collection, Price};
use tab_types::{bond, book, events, registry, rounds, vault, MeMsg};

// ------------------------------------------------------------------ parameters

/// Registry timelock on testnet.
pub const TIMELOCK: u64 = 120;
/// The registry's timelock floor, as on testnet.
pub const MIN_TIMELOCK: u64 = 60;
/// The registry's least delay of a migration on testnet:
/// above the Bond notice and the dispute windows together.
pub const MIGRATE_DELAY: u64 = 1_800;
/// Longest settlement window a service may choose on testnet.
pub const MAX_SETTLEMENT_WINDOW: u64 = 300;
/// The demo services' windows.
pub const SETTLEMENT_WINDOW: u64 = 300;
pub const DISPUTE_WINDOW: u64 = 240;
pub const RESPONSE_WINDOW: u64 = 120;
pub const ESCALATION_WINDOW: u64 = 120;
pub const RULING_WINDOW: u64 = 300;
/// Bond withdrawal notice: settlement plus response, escalation and ruling.
pub const NOTICE: u64 = SETTLEMENT_WINDOW + RESPONSE_WINDOW + ESCALATION_WINDOW + RULING_WINDOW;
/// How long a requested Bond withdrawal keeps counting toward credit, as on testnet.
pub const CREDIT_GRACE: u64 = 300;
/// From a vault proposal to its acceptance in the book and the bond: the
/// longer of twice the Bond notice plus one second and the registry's migrate
/// delay (here the delay).
pub const VAULT_WAIT: u64 = if 2 * NOTICE + 1 > MIGRATE_DELAY {
    2 * NOTICE + 1
} else {
    MIGRATE_DELAY
};
/// Age ramp: 30 minutes on testnet.
pub const RAMP_SECS: u64 = 1_800;
/// One ramp step: 60 s.
pub const RAMP_STEP: u64 = RAMP_SECS / 30;
/// Tier-2 baseline and ceiling: 0.2 MEC and 2 MEC.
pub const BASELINE: u128 = 20_000_000;
pub const CEILING: u128 = 200_000_000;
/// Least free Bond for a settlement to count as bonded: a quarter of the
/// ceiling, the production rule.
pub const MIN_BOND: u128 = CEILING / 4;
pub const GROWTH_BPS: u32 = 5_000;
pub const FEE_BPS: u16 = 50;
/// The cover pool's share of each protocol fee, as in production.
pub const COVER_SHARE_BPS: u16 = 5_000;
/// How long a lost dispute takes the dispute-cap exemption away: the testnet value.
pub const LOST_DISPUTE_COOLDOWN: u64 = 600;

/// The part of a protocol fee the treasury receives: the fee less the cover
/// pool's share, which is rounded down.
pub fn treasury_part(fee: u128) -> u128 {
    fee - fee * u128::from(COVER_SHARE_BPS) / 10_000
}
pub const CLAIM_MAX_AGE: u64 = 300;
pub const DISPUTE_CAP_BPS: u16 = 2_000;
pub const MAX_OPEN_DISPUTES: u32 = 16;
pub const MAX_CHUNK: u32 = 100;
/// How long a curation proposal stays open.
pub const VOTING_SECS: u64 = 7 * 86_400;
/// Agent and authorisation expiry used by the tests.
pub const YEAR: u64 = 365 * 86_400;

/// The demo services, their tools and prices.
pub const SERVICE_A: &str = "tab.demo.a";
pub const SERVICE_B: &str = "tab.demo.b";
pub const SERVICE_C: &str = "tab.demo.c";
pub const DEMO: [(&str, &str, u128); 3] = [
    (SERVICE_A, "quote.generate", 1_000_000),
    (SERVICE_B, "text.stats", 500_000),
    (SERVICE_C, "meid.lookup", 2_000_000),
];

/// DIDs of the people in `tab_testing::MeChain`.
pub const DID_A: &str = "2612120000001";
pub const DID_B: &str = "2612120000002";
pub const DID_LEVEL_ONE: &str = "2612120000003";
/// The DID of the person who registers every service in these tests.
pub const SERVICES_DID: &str = "2612130000100";

// ------------------------------------------------------------------ contracts

pub fn multisig_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new_with_empty(
        cw3_fixed_multisig::contract::execute,
        cw3_fixed_multisig::contract::instantiate,
        cw3_fixed_multisig::contract::query,
    ))
}

pub fn registry_contract() -> Box<dyn Contract<MeMsg>> {
    use tab_registry::contract;
    Box::new(
        ContractWrapper::new_with_empty(contract::execute, contract::instantiate, contract::query)
            .with_migrate_empty(contract::migrate),
    )
}

pub fn bond_contract() -> Box<dyn Contract<MeMsg>> {
    use tab_bond::contract;
    Box::new(
        ContractWrapper::new_with_empty(contract::execute, contract::instantiate, contract::query)
            .with_migrate_empty(contract::migrate),
    )
}

pub fn book_contract() -> Box<dyn Contract<MeMsg>> {
    use tab_book::contract;
    Box::new(
        ContractWrapper::new(contract::execute, contract::instantiate, contract::query)
            .with_migrate(contract::migrate)
            .with_reply(contract::reply),
    )
}

/// Code a contract can be migrated to so that it refuses every message and
/// query and keeps its state: a vault that has stopped answering.
pub fn silent_contract() -> Box<dyn Contract<MeMsg>> {
    use cosmwasm_std::{Deps, DepsMut, Empty, Env, MessageInfo, Response, StdError, StdResult};
    fn refuse_execute(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
        Err(StdError::generic_err("this contract does not answer"))
    }
    fn refuse_query(_: Deps, _: Env, _: Empty) -> StdResult<Binary> {
        Err(StdError::generic_err("this contract does not answer"))
    }
    fn keep_state(_: DepsMut, _: Env, _: Empty) -> StdResult<Response> {
        Ok(Response::new())
    }
    Box::new(
        ContractWrapper::new_with_empty(refuse_execute, refuse_execute, refuse_query)
            .with_migrate_empty(keep_state),
    )
}

pub fn vault_contract() -> Box<dyn Contract<MeMsg>> {
    use tab_vault::contract;
    Box::new(
        ContractWrapper::new_with_empty(contract::execute, contract::instantiate, contract::query)
            .with_migrate_empty(contract::migrate),
    )
}

pub fn rounds_contract() -> Box<dyn Contract<MeMsg>> {
    use tab_rounds::{contract, query};
    Box::new(
        ContractWrapper::new(contract::execute, contract::instantiate, query::query)
            .with_migrate(contract::migrate),
    )
}

/// Code ids, stored in the order the deploy stores them.
#[derive(Clone, Copy, Debug)]
pub struct Codes {
    pub multisig: u64,
    pub registry: u64,
    pub bond: u64,
    pub book: u64,
    pub rounds: u64,
    pub vault: u64,
}

pub fn store_codes(chain: &mut MeChain) -> Codes {
    Codes {
        multisig: chain.app.store_code(multisig_contract()),
        registry: chain.app.store_code(registry_contract()),
        bond: chain.app.store_code(bond_contract()),
        book: chain.app.store_code(book_contract()),
        rounds: chain.app.store_code(rounds_contract()),
        vault: chain.app.store_code(vault_contract()),
    }
}

pub fn registry_instantiate(
    curation: &Addr,
    tab_contracts: Vec<String>,
) -> registry::InstantiateMsg {
    registry::InstantiateMsg {
        curation: curation.to_string(),
        timelock_secs: TIMELOCK,
        min_timelock_secs: MIN_TIMELOCK,
        max_settlement_window_secs: MAX_SETTLEMENT_WINDOW,
        tab_contracts,
        migrate_delay_secs: MIGRATE_DELAY,
    }
}

pub fn bond_instantiate(registry: &str) -> bond::InstantiateMsg {
    bond::InstantiateMsg {
        registry: registry.to_string(),
        notice_secs: NOTICE,
        credit_grace_secs: CREDIT_GRACE,
    }
}

pub fn book_instantiate(
    registry: &str,
    bond: &str,
    curation: &Addr,
    treasury: &Addr,
) -> book::InstantiateMsg {
    book::InstantiateMsg {
        registry: registry.to_string(),
        bond: bond.to_string(),
        curation: curation.to_string(),
        treasury: treasury.to_string(),
        protocol_fee_bps: FEE_BPS,
        cover_share_bps: COVER_SHARE_BPS,
        claim_max_age_secs: CLAIM_MAX_AGE,
        response_window_secs: RESPONSE_WINDOW,
        escalation_window_secs: ESCALATION_WINDOW,
        ruling_window_secs: RULING_WINDOW,
        dispute_cap_bps: DISPUTE_CAP_BPS,
        max_open_disputes: MAX_OPEN_DISPUTES,
        lost_dispute_cooldown_secs: LOST_DISPUTE_COOLDOWN,
        credit: vec![DenomCredit {
            denom: UMEC.to_string(),
            tier_two: CreditTerms {
                baseline: Uint128::new(BASELINE),
                ceiling: Uint128::new(CEILING),
            },
            min_counterparty_contribution: None,
            min_bond: Uint128::new(MIN_BOND),
        }],
        growth_factor_bps: GROWTH_BPS,
        ramp_secs: RAMP_SECS,
        min_settlement_window_secs: SETTLEMENT_WINDOW,
        min_dispute_window_secs: DISPUTE_WINDOW,
    }
}

pub fn multisig_instantiate(stewards: &[Addr; 3]) -> cw3_fixed_multisig::msg::InstantiateMsg {
    cw3_fixed_multisig::msg::InstantiateMsg {
        voters: stewards
            .iter()
            .map(|a| cw3_fixed_multisig::msg::Voter {
                addr: a.to_string(),
                weight: 1,
            })
            .collect(),
        threshold: Threshold::AbsoluteCount { weight: 2 },
        max_voting_period: Duration::Time(VOTING_SECS),
    }
}

// ------------------------------------------------------------------ keys

/// A test key: the private key is SHA-256 of a public seed. Never a real key.
pub struct Agent {
    pub key: SigningKey,
    pub addr: Addr,
    pub pubkey: Binary,
}

pub fn agent(seed: &str) -> Agent {
    let key = SigningKey::from_slice(&Sha256::digest(seed.as_bytes())).expect("valid scalar");
    let pubkey = Binary::from(key.verifying_key().to_sec1_bytes().to_vec());
    let canonical = secp256k1_canonical_address(&pubkey).expect("compressed key");
    let addr = MeApi::new().addr_humanize(&canonical).expect("humanize");
    Agent { key, addr, pubkey }
}

pub fn sign_digest(key: &SigningKey, digest: &[u8; 32]) -> Binary {
    let signature: Signature = key.sign_prehash(digest).expect("sign");
    Binary::from(signature.to_bytes().to_vec())
}

pub fn hash_of(text: &str) -> HexBinary {
    let digest: [u8; 32] = Sha256::digest(text.as_bytes()).into();
    HexBinary::from(digest)
}

// ------------------------------------------------------------------ responses

/// Every event of `kind` (for example `tab_settled`) in a response.
pub fn events_of<'a>(res: &'a AppResponse, kind: &str) -> Vec<&'a Event> {
    let ty = format!("wasm-{kind}");
    res.events.iter().filter(|e| e.ty == ty).collect()
}

/// The single event of `kind`.
pub fn one<'a>(res: &'a AppResponse, kind: &str) -> &'a Event {
    let found = events_of(res, kind);
    assert_eq!(found.len(), 1, "expected one {kind}, got {:?}", res.events);
    found[0]
}

pub fn attr<'a>(event: &'a Event, key: &str) -> &'a str {
    event
        .attributes
        .iter()
        .find(|a| a.key == key)
        .map(|a| a.value.as_str())
        .unwrap_or_else(|| panic!("{} has no {key}", event.ty))
}

/// Fails unless every `tab_*` event matches its spec, sub-messages included.
pub fn check_events(res: &AppResponse) {
    for event in &res.events {
        if event.ty.starts_with("wasm-tab_") {
            events::check(event).unwrap_or_else(|e| panic!("{e}"));
        }
    }
}

/// The error of a failed call, downcast to a contract's own error type.
pub fn err_as<E: std::error::Error + Send + Sync + 'static>(err: anyhow::Error) -> E {
    match err.downcast::<E>() {
        Ok(e) => e,
        Err(other) => panic!(
            "not the expected error type: {other:?} (root cause: {})",
            other.root_cause()
        ),
    }
}

// ------------------------------------------------------------------ world

/// The three keys of one registered service.
#[derive(Clone, Debug)]
pub struct ServiceKeys {
    pub owner: Addr,
    pub operator: Addr,
    pub collection: Addr,
    pub tool: String,
    pub price: u128,
}

/// The deployed Tab contracts with their curation, on the ME harness.
pub struct World {
    pub chain: MeChain,
    pub codes: Codes,
    pub deployer: Addr,
    pub treasury: Addr,
    pub stewards: [Addr; 3],
    pub curation: Addr,
    pub registry: Addr,
    pub bond: Addr,
    pub book: Addr,
    pub rounds: Addr,
    /// The person (level 2, home region) who registers every service.
    pub service_owner: Addr,
    pub services: BTreeMap<String, ServiceKeys>,
    /// Steps run so far; each one checked every invariant.
    pub steps: u32,
    /// The vault, once [`World::deploy_vault`] ran.
    pub vault: Option<Addr>,
    /// Coins sent to the vault by plain bank sends, which belong to nobody.
    pub vault_donations: u128,
    /// The vault's realised price and losses after the last step, to check
    /// that the price never falls without a realised loss.
    pub vault_watch: std::cell::Cell<Option<(u128, u128, u128)>>,
}

impl World {
    /// Everything instantiated, the registry listing only rounds: the state
    /// right after the deploy's instantiations, before the curation change
    /// that lists bond and book.
    pub fn genesis() -> Self {
        let mut chain = MeChain::new();
        let codes = store_codes(&mut chain);
        let deployer = chain.account("deployer");
        let treasury = chain.account("treasury");
        let stewards = [
            chain.account("steward-1"),
            chain.account("steward-2"),
            chain.account("steward-3"),
        ];
        for steward in &stewards {
            chain.fund(steward, 10 * MEC, UMEC);
        }
        let curation = chain
            .app
            .instantiate_contract(
                codes.multisig,
                deployer.clone(),
                &multisig_instantiate(&stewards),
                &[],
                "tab-curation",
                None,
            )
            .unwrap();
        // Rounds first: it depends on nothing, so it can be listed at genesis.
        let rounds = chain
            .app
            .instantiate_contract(
                codes.rounds,
                deployer.clone(),
                &rounds::InstantiateMsg {
                    max_chunk: MAX_CHUNK,
                },
                &[],
                "tab-rounds",
                Some(deployer.to_string()),
            )
            .unwrap();
        let registry = chain
            .app
            .instantiate_contract(
                codes.registry,
                deployer.clone(),
                &registry_instantiate(&curation, vec![rounds.to_string()]),
                &[],
                "tab-registry",
                Some(deployer.to_string()),
            )
            .unwrap();
        let bond = chain
            .app
            .instantiate_contract(
                codes.bond,
                deployer.clone(),
                &bond_instantiate(registry.as_str()),
                &[],
                "tab-bond",
                Some(registry.to_string()),
            )
            .unwrap();
        let book = chain
            .app
            .instantiate_contract(
                codes.book,
                deployer.clone(),
                &book_instantiate(registry.as_str(), bond.as_str(), &curation, &treasury),
                &[],
                "tab-book",
                Some(registry.to_string()),
            )
            .unwrap();
        // The registry administers rounds and itself.
        for contract in [&rounds, &registry] {
            chain
                .app
                .execute(
                    deployer.clone(),
                    CosmosMsg::Wasm(WasmMsg::UpdateAdmin {
                        contract_addr: contract.to_string(),
                        admin: registry.to_string(),
                    }),
                )
                .unwrap();
        }

        let service_owner = chain.account("services");
        chain.dids.found(
            &service_owner,
            DidRecord::active(SERVICES_DID, 2, HOME_REGION),
        );
        chain.fund(&service_owner, 1_000 * MEC, UMEC);

        let world = World {
            chain,
            codes,
            deployer,
            treasury,
            stewards,
            curation,
            registry,
            bond,
            book,
            rounds,
            service_owner,
            services: BTreeMap::new(),
            steps: 0,
            vault: None,
            vault_donations: 0,
            vault_watch: std::cell::Cell::new(None),
        };
        world.check_invariants();
        world
    }

    /// The full deploy: genesis, then curation lists bond and book.
    pub fn deploy() -> Self {
        let mut world = Self::genesis();
        world.list_tab_contracts();
        world
    }

    /// Queues `set_tab_contracts [rounds, bond, book]` through curation, shows
    /// that it waits the timelock, and applies it.
    pub fn list_tab_contracts(&mut self) {
        let contracts = vec![
            self.rounds.to_string(),
            self.bond.to_string(),
            self.book.to_string(),
        ];
        let id = self.curate_queue(
            ChangeTarget::Config {},
            Change::SetTabContracts { contracts },
        );
        let early = self.apply(id).unwrap_err();
        assert!(matches!(
            err_as::<tab_registry::ContractError>(early),
            tab_registry::ContractError::TimelockPending { .. }
        ));
        self.advance(TIMELOCK);
        self.apply(id).unwrap();
        assert_eq!(
            self.registry_config().tab_contracts,
            vec![self.rounds.clone(), self.bond.clone(), self.book.clone()]
        );
    }

    pub fn now(&self) -> u64 {
        self.chain.app.block_info().time.seconds()
    }

    /// Moves time forward; no state changes, so no invariant check.
    pub fn advance(&mut self, secs: u64) {
        self.chain.advance(secs);
    }

    pub fn account(&self, name: &str) -> Addr {
        self.chain.account(name)
    }

    /// A new person with an active ME ID, funded with 100 MEC.
    pub fn person(&mut self, name: &str, did: &str, level: u8, region: &str) -> Addr {
        let addr = self.account(name);
        self.chain
            .dids
            .found(&addr, DidRecord::active(did, level, region));
        self.chain.fund(&addr, 100 * MEC, UMEC);
        addr
    }

    /// The book's cover pool in umec.
    pub fn cover_pool(&self) -> u128 {
        let res: tab_types::book::CoverPoolResponse =
            self.book_query(&tab_types::book::QueryMsg::CoverPool {
                denom: UMEC.to_string(),
            });
        res.amount.u128()
    }

    pub fn balance(&self, who: &Addr) -> u128 {
        self.chain.balance(who, UMEC)
    }

    // -------------------------------------------------------------- steps

    /// Runs one execute: on success its `tab_*` events are checked; either
    /// way the invariants of every contract are checked afterwards.
    pub fn step<M: Serialize + std::fmt::Debug>(
        &mut self,
        sender: &Addr,
        contract: &Addr,
        msg: &M,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let res = self
            .chain
            .app
            .execute_contract(sender.clone(), contract.clone(), msg, funds);
        if let Ok(response) = &res {
            check_events(response);
        }
        self.steps += 1;
        self.check_invariants();
        res
    }

    /// A step that must succeed.
    pub fn ok<M: Serialize + std::fmt::Debug>(
        &mut self,
        sender: &Addr,
        contract: &Addr,
        msg: &M,
        funds: &[Coin],
    ) -> AppResponse {
        let contract = contract.clone();
        self.step(sender, &contract, msg, funds)
            .unwrap_or_else(|e| panic!("{msg:?} failed: {e:?}"))
    }

    pub fn book_exec(
        &mut self,
        sender: &Addr,
        msg: &book::ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let book = self.book.clone();
        self.step(sender, &book, msg, funds)
    }

    pub fn book_ok(&mut self, sender: &Addr, msg: book::ExecuteMsg, funds: &[Coin]) -> AppResponse {
        let book = self.book.clone();
        self.ok(sender, &book, &msg, funds)
    }

    pub fn book_err(
        &mut self,
        sender: &Addr,
        msg: book::ExecuteMsg,
        funds: &[Coin],
    ) -> tab_book::ContractError {
        err_as(
            self.book_exec(sender, &msg, funds)
                .expect_err("expected the book to refuse"),
        )
    }

    pub fn registry_exec(
        &mut self,
        sender: &Addr,
        msg: &registry::ExecuteMsg,
    ) -> anyhow::Result<AppResponse> {
        let registry = self.registry.clone();
        self.step(sender, &registry, msg, &[])
    }

    pub fn rounds_exec(
        &mut self,
        sender: &Addr,
        msg: &rounds::ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let rounds = self.rounds.clone();
        self.step(sender, &rounds, msg, funds)
    }

    pub fn rounds_ok(
        &mut self,
        sender: &Addr,
        msg: rounds::ExecuteMsg,
        funds: &[Coin],
    ) -> AppResponse {
        self.rounds_exec(sender, &msg, funds)
            .unwrap_or_else(|e| panic!("{msg:?} failed: {e:?}"))
    }

    // -------------------------------------------------------------- curation

    /// Sends `msg` to `contract` from curation through a real proposal:
    /// steward 1 proposes (its vote counts), steward 2 votes yes, steward 3
    /// executes.
    pub fn curate<M: Serialize>(
        &mut self,
        contract: &Addr,
        msg: &M,
    ) -> anyhow::Result<AppResponse> {
        let wasm = CosmosMsg::Wasm(WasmMsg::Execute {
            contract_addr: contract.to_string(),
            msg: to_json_binary(msg)?,
            funds: vec![],
        });
        let curation = self.curation.clone();
        let [proposer, voter, executor] = self.stewards.clone();
        let res = self.step(
            &proposer,
            &curation,
            &cw3_fixed_multisig::msg::ExecuteMsg::Propose {
                title: "curation".into(),
                description: "a Tab curation action".into(),
                msgs: vec![wasm],
                latest: None,
            },
            &[],
        )?;
        let id: u64 = res
            .events
            .iter()
            .filter(|e| e.ty == "wasm")
            .flat_map(|e| e.attributes.iter())
            .find(|a| a.key == "proposal_id")
            .expect("proposal id")
            .value
            .parse()?;
        // One vote is not a quorum: executing now fails.
        assert!(self
            .step(
                &executor,
                &curation,
                &cw3_fixed_multisig::msg::ExecuteMsg::Execute { proposal_id: id },
                &[],
            )
            .is_err());
        self.step(
            &voter,
            &curation,
            &cw3_fixed_multisig::msg::ExecuteMsg::Vote {
                proposal_id: id,
                vote: cw3::Vote::Yes,
            },
            &[],
        )?;
        self.step(
            &executor,
            &curation,
            &cw3_fixed_multisig::msg::ExecuteMsg::Execute { proposal_id: id },
            &[],
        )
    }

    /// Queues a registry change through curation and returns its id.
    pub fn curate_queue(&mut self, target: ChangeTarget, change: Change) -> u64 {
        let registry = self.registry.clone();
        let res = self
            .curate(
                &registry,
                &registry::ExecuteMsg::QueueChange { target, change },
            )
            .unwrap_or_else(|e| panic!("curation could not queue: {e:?}"));
        attr(
            one(&res, events::kind::CHANGE_QUEUED),
            events::key::CHANGE_ID,
        )
        .parse()
        .unwrap()
    }

    /// Applies a queued registry change as a stranger.
    pub fn apply(&mut self, change_id: u64) -> anyhow::Result<AppResponse> {
        let anyone = self.account("anyone");
        self.registry_exec(&anyone, &registry::ExecuteMsg::ApplyChange { change_id })
    }

    /// Curation makes a service Curated: queued through a proposal, refused
    /// before the timelock, applied after it.
    pub fn make_curated(&mut self, service_id: &str) {
        let owner_did = self.service(service_id).owner_did;
        let id = self.curate_queue(
            ChangeTarget::Service {
                service_id: service_id.to_string(),
            },
            Change::SetTier {
                tier: registry::ServiceTier::Curated,
                owner_did,
            },
        );
        self.advance(TIMELOCK - 1);
        assert!(self.apply(id).is_err(), "applied before the timelock");
        self.advance(1);
        let res = self.apply(id).unwrap();
        one(&res, events::kind::SERVICE_TIER);
        assert_eq!(
            self.service(service_id).tier,
            registry::ServiceTier::Curated
        );
    }

    /// Migrates `contract` to `new_code_id` through the registry's timelocked
    /// `migrate`: queued by a curation proposal, refused before the migrate
    /// delay (longer than the timelock), applied by anyone after it. Returns
    /// the apply response.
    pub fn migrate_through_registry(&mut self, contract: &Addr, new_code_id: u64) -> AppResponse {
        self.migrate_through_registry_with(contract, new_code_id, b"{}")
    }

    /// As [`World::migrate_through_registry`], with `msg` as the migrate message.
    pub fn migrate_through_registry_with(
        &mut self,
        contract: &Addr,
        new_code_id: u64,
        msg: &[u8],
    ) -> AppResponse {
        let id = self.curate_queue(
            ChangeTarget::Config {},
            Change::Migrate {
                contract: contract.to_string(),
                new_code_id,
                msg: Binary::from(msg.to_vec()),
            },
        );
        self.advance(TIMELOCK);
        assert!(self.apply(id).is_err(), "migrated after only the timelock");
        self.advance(MIGRATE_DELAY - TIMELOCK);
        let res = self.apply(id).unwrap();
        one(&res, events::kind::CHANGE_APPLIED);
        assert_eq!(self.contract_code(contract), new_code_id);
        res
    }

    // -------------------------------------------------------------- services

    /// Registers a service owned by [`World::service_owner`], with its own
    /// operator and collection keys, one tool at `price`, and the testnet windows;
    /// deposits `bond` umec as its Bond when above zero.
    pub fn register_service(&mut self, service_id: &str, tool: &str, price: u128, bond: u128) {
        let owner = self.service_owner.clone();
        self.register_service_as(&owner, service_id, tool, price, bond);
    }

    /// [`World::register_service`], owned by the service owner with ME ID
    /// `owner_did` (level 2, funded for Bonds), a person of their own: each
    /// distinct `owner_did` is a distinct counterparty for credit.
    pub fn register_service_owned_by(
        &mut self,
        owner_did: &str,
        service_id: &str,
        tool: &str,
        price: u128,
        bond: u128,
    ) {
        let owner = self.account(&format!("service owner {owner_did}"));
        self.chain
            .dids
            .found(&owner, DidRecord::active(owner_did, 2, HOME_REGION));
        self.chain.fund(&owner, bond + MEC, UMEC);
        self.register_service_as(&owner, service_id, tool, price, bond);
    }

    fn register_service_as(
        &mut self,
        owner: &Addr,
        service_id: &str,
        tool: &str,
        price: u128,
        bond: u128,
    ) {
        let owner = owner.clone();
        let operator = self.account(&format!("operator {service_id}"));
        let collection = self.account(&format!("collection {service_id}"));
        let res = self
            .registry_exec(
                &owner,
                &registry::ExecuteMsg::RegisterService {
                    service_id: service_id.to_string(),
                    operator: operator.to_string(),
                    collections: vec![Collection {
                        denom: UMEC.to_string(),
                        address: collection.to_string(),
                    }],
                    prices: vec![Price {
                        tool: tool.to_string(),
                        denom: UMEC.to_string(),
                        unit_price: Uint128::new(price),
                    }],
                    settlement_window_secs: SETTLEMENT_WINDOW,
                    dispute_window_secs: DISPUTE_WINDOW,
                },
            )
            .unwrap();
        one(&res, events::kind::SERVICE_REGISTERED);
        self.services.insert(
            service_id.to_string(),
            ServiceKeys {
                owner: owner.clone(),
                operator,
                collection,
                tool: tool.to_string(),
                price,
            },
        );
        if bond > 0 {
            self.deposit_bond(&owner, service_id, bond);
        }
    }

    /// The three demo services, each bonded with `bond` umec.
    pub fn register_demo_services(&mut self, bond: u128) {
        for (service_id, tool, price) in DEMO {
            self.register_service(service_id, tool, price, bond);
        }
    }

    pub fn deposit_bond(&mut self, from: &Addr, service_id: &str, amount: u128) {
        let bond = self.bond.clone();
        let res = self.ok(
            from,
            &bond,
            &bond::ExecuteMsg::Deposit {
                service_id: service_id.to_string(),
            },
            &coins(amount, UMEC),
        );
        one(&res, events::kind::BOND_DEPOSITED);
    }

    // -------------------------------------------------------------- owners and agents

    pub fn register_owner(&mut self, owner: &Addr) -> AppResponse {
        self.book_ok(
            owner,
            book::ExecuteMsg::RegisterOwner { guardian: None },
            &[],
        )
    }

    /// The agent key's consent to be added for `did` on this book.
    pub fn consent(&self, a: &Agent, did: &str) -> Binary {
        sign_digest(&a.key, &add_agent_digest(CHAIN_ID, self.book.as_str(), did))
    }

    pub fn add_agent(&mut self, owner: &Addr, did: &str, a: &Agent, cap: u128) -> AppResponse {
        let expiry = self.now() + YEAR;
        let signature = self.consent(a, did);
        self.book_ok(
            owner,
            book::ExecuteMsg::AddAgent {
                agent: a.addr.to_string(),
                pubkey: a.pubkey.clone(),
                caps: vec![AgentCap {
                    denom: UMEC.to_string(),
                    max_spend: Uint128::new(cap),
                }],
                expiry,
                label: "research bot".to_string(),
                signature,
                services: None,
            },
            &[],
        )
    }

    pub fn authorise(&mut self, a: &Agent, service_id: &str, max: u128) -> AppResponse {
        let expiry = self.now() + YEAR;
        self.book_ok(
            &a.addr,
            book::ExecuteMsg::Authorise {
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                max: Uint128::new(max),
                expiry,
            },
            &[],
        )
    }

    // -------------------------------------------------------------- metering

    /// A claim for `units` calls of `service_id`'s tool at its registered
    /// price, issued now with the agent's next nonce, signed by the agent.
    pub fn item(&self, a: &Agent, service_id: &str, units: u64) -> DeliveryItem {
        let keys = &self.services[service_id];
        let claim = Claim {
            chain_id: CHAIN_ID.to_string(),
            book: self.book.to_string(),
            service_id: service_id.to_string(),
            agent: a.addr.to_string(),
            denom: UMEC.to_string(),
            tool: keys.tool.clone(),
            units,
            unit_price: Uint128::new(keys.price),
            issued_at: self.now(),
            nonce: self.nonce(a, service_id) + 1,
            request_hash: None,
        };
        DeliveryItem {
            agent: claim.agent.clone(),
            service_id: claim.service_id.clone(),
            denom: claim.denom.clone(),
            tool: claim.tool.clone(),
            units: claim.units,
            expected_unit_price: claim.unit_price,
            issued_at: claim.issued_at,
            nonce: claim.nonce,
            delegate_pubkey: None,
            signature: sign_digest(&a.key, &claim_digest(&claim)),
            request_hash: None,
        }
    }

    /// Records `items` as the operator of `service_id`.
    pub fn record(
        &mut self,
        service_id: &str,
        items: Vec<DeliveryItem>,
    ) -> (AppResponse, RecordDeliveriesResult) {
        let operator = self.services[service_id].operator.clone();
        let res = self.book_ok(&operator, book::ExecuteMsg::RecordDeliveries { items }, &[]);
        let result = from_json(res.data.as_ref().expect("record data")).unwrap();
        (res, result)
    }

    /// Records one delivery; the reject code, or 0 when recorded.
    pub fn deliver(&mut self, a: &Agent, service_id: &str, units: u64) -> u16 {
        let item = self.item(a, service_id, units);
        let (_, result) = self.record(service_id, vec![item]);
        result.rejected.first().map(|r| r.code).unwrap_or(0)
    }

    /// Records one delivery that must succeed; its sequence number.
    pub fn deliver_ok(&mut self, a: &Agent, service_id: &str, units: u64) -> u64 {
        let item = self.item(a, service_id, units);
        let (_, result) = self.record(service_id, vec![item]);
        assert!(
            result.rejected.is_empty(),
            "rejected: {:?}",
            result.rejected
        );
        result.recorded[0].seq
    }

    /// Settles a tab through `through_seq`, paying `amount`.
    pub fn settle(
        &mut self,
        payer: &Addr,
        did: &str,
        service_id: &str,
        through_seq: u64,
        amount: u128,
    ) -> (AppResponse, SettleResult) {
        let funds = if amount == 0 {
            vec![]
        } else {
            coins(amount, UMEC)
        };
        let res = self.book_ok(
            payer,
            book::ExecuteMsg::Settle {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                through_seq,
            },
            &funds,
        );
        let result = from_json(res.data.as_ref().expect("settle data")).unwrap();
        (res, result)
    }

    /// Settles every unsettled delivery of `did` with `service_id` for its due.
    pub fn settle_all(&mut self, payer: &Addr, did: &str, service_id: &str) -> SettleResult {
        let tab = self.tab(did, service_id);
        let due = self.due(did, service_id, tab.last_seq).due.u128();
        self.settle(payer, did, service_id, tab.last_seq, due).1
    }

    pub fn settle_batch(
        &mut self,
        payer: &Addr,
        items: Vec<SettleItem>,
        amount: u128,
    ) -> SettleResult {
        let res = self.book_ok(
            payer,
            book::ExecuteMsg::SettleBatch { items },
            &coins(amount, UMEC),
        );
        from_json(res.data.as_ref().expect("settle data")).unwrap()
    }

    pub fn refresh_limit(&mut self, did: &str) -> AppResponse {
        let anyone = self.account("anyone");
        self.book_ok(
            &anyone,
            book::ExecuteMsg::RefreshLimit {
                did: did.to_string(),
                denom: UMEC.to_string(),
            },
            &[],
        )
    }

    // -------------------------------------------------------------- vault

    /// The one way a service's Bond can fall below what the vault requires:
    /// the vault stops answering (here it is migrated, through the registry's
    /// timelock, to code that refuses every query), the owner withdraws after
    /// the bond's extra notice for a silent vault, and the vault comes back.
    /// Leaves `keep` of the free Bond. Tests use it to reach losses beyond
    /// the Bond, which the vault's snapshots and recoveries are for.
    pub fn drain_bond_past_a_silent_vault(&mut self, service_id: &str, keep: u128) {
        let vault = self.vault_addr();
        let silent = self.chain.app.store_code(silent_contract());
        self.migrate_through_registry(&vault, silent);
        let free: bond::FreeResponse = self.query(
            &self.bond,
            &bond::QueryMsg::Free {
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
            },
        );
        let owner = self.service_owner.clone();
        let bond_addr = self.bond.clone();
        self.ok(
            &owner,
            &bond_addr,
            &bond::ExecuteMsg::RequestWithdraw {
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                amount: free.free - Uint128::new(keep),
            },
            &[],
        );
        self.advance(NOTICE);
        let withdraw = bond::ExecuteMsg::Withdraw {
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
        };
        assert!(
            self.step(&owner, &bond_addr, &withdraw, &[]).is_err(),
            "a silent vault holds the withdrawal one more notice"
        );
        self.advance(NOTICE);
        self.ok(&owner, &bond_addr, &withdraw, &[]);
        let code = self.codes.vault;
        self.migrate_through_registry(&vault, code);
    }

    /// Deploys the vault as the testnet deploy does: instantiated by the
    /// deployer with the registry as wasm admin; curation proposes it to the
    /// book and the bond; anyone accepts both after [`VAULT_WAIT`]; and only
    /// then curation lists it in the registry's `tab_contracts`.
    pub fn deploy_vault(&mut self, params: vault::VaultParams) -> Addr {
        let vault = self
            .chain
            .app
            .instantiate_contract(
                self.codes.vault,
                self.deployer.clone(),
                &vault::InstantiateMsg {
                    registry: self.registry.to_string(),
                    book: self.book.to_string(),
                    bond: self.bond.to_string(),
                    treasury: self.treasury.to_string(),
                    denom: UMEC.to_string(),
                    share_name: "Tab Vault MEC".to_string(),
                    share_symbol: "tvMEC".to_string(),
                    share_decimals: 8,
                    params,
                },
                &[],
                "tab-vault",
                Some(self.registry.to_string()),
            )
            .unwrap();
        self.vault = Some(vault.clone());
        let (book, bond) = (self.book.clone(), self.bond.clone());
        self.curate(
            &book,
            &book::ExecuteMsg::SetVault {
                vault: vault.to_string(),
            },
        )
        .unwrap();
        self.curate(
            &bond,
            &bond::ExecuteMsg::ProposeVault {
                vault: vault.to_string(),
            },
        )
        .unwrap();
        self.advance(VAULT_WAIT);
        let anyone = self.account("anyone");
        self.ok(&anyone, &book, &book::ExecuteMsg::AcceptVault {}, &[]);
        self.ok(&anyone, &bond, &bond::ExecuteMsg::AcceptVault {}, &[]);
        let id = self.curate_queue(
            ChangeTarget::Config {},
            Change::SetTabContracts {
                contracts: vec![
                    self.rounds.to_string(),
                    self.bond.to_string(),
                    self.book.to_string(),
                    vault.to_string(),
                ],
            },
        );
        self.advance(TIMELOCK);
        self.apply(id).unwrap();
        vault
    }

    /// The testnet vault's rates and caps (`TESTNET_VAULT` in
    /// `deploy/lib/params.mjs`, with three write-down windows), with no
    /// holding period (`min_hold_secs` 0) so tests may redeem at once; the
    /// hold has its own tests, and testnet runs it at 300 s.
    pub fn vault_params() -> vault::VaultParams {
        vault::VaultParams {
            advance_bps: 8_000,
            discount_bps: 150,
            bond_cover_bps: 9_500,
            did_cap_bps: 500,
            treasury_share_bps: 1_000,
            write_down_windows: 3,
            min_hold_secs: 0,
        }
    }

    pub fn vault_addr(&self) -> Addr {
        self.vault.clone().expect("the vault is deployed")
    }

    pub fn vault_exec(
        &mut self,
        sender: &Addr,
        msg: &vault::ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let vault = self.vault_addr();
        self.step(sender, &vault, msg, funds)
    }

    pub fn vault_ok(
        &mut self,
        sender: &Addr,
        msg: vault::ExecuteMsg,
        funds: &[Coin],
    ) -> AppResponse {
        self.vault_exec(sender, &msg, funds)
            .unwrap_or_else(|e| panic!("{msg:?} failed: {e:?}"))
    }

    pub fn vault_err(
        &mut self,
        sender: &Addr,
        msg: vault::ExecuteMsg,
        funds: &[Coin],
    ) -> tab_vault::ContractError {
        err_as(
            self.vault_exec(sender, &msg, funds)
                .expect_err("expected the vault to refuse"),
        )
    }

    pub fn vault_query<T: DeserializeOwned>(&self, msg: &vault::QueryMsg) -> T {
        self.query(&self.vault_addr(), msg)
    }

    pub fn vault_pool(&self) -> vault::PoolResponse {
        self.vault_query(&vault::QueryMsg::Pool {})
    }

    pub fn shares_of(&self, who: &Addr) -> u128 {
        let answer: vault::BalanceResponse = self.vault_query(&vault::QueryMsg::Balance {
            address: who.to_string(),
        });
        answer.balance.u128()
    }

    /// Deposits `amount` umec for `lender`; the shares minted.
    pub fn lend(&mut self, lender: &Addr, amount: u128) -> u128 {
        let res = self.vault_ok(lender, vault::ExecuteMsg::Deposit {}, &coins(amount, UMEC));
        attr(
            one(&res, events::kind::VAULT_DEPOSITED),
            events::key::SHARES,
        )
        .parse()
        .unwrap()
    }

    /// The service's operator takes an advance on `did`'s tab through `through_seq`.
    pub fn take_advance(
        &mut self,
        service_id: &str,
        did: &str,
        through_seq: u64,
    ) -> anyhow::Result<AppResponse> {
        let operator = self.services[service_id].operator.clone();
        self.vault_exec(
            &operator,
            &vault::ExecuteMsg::Advance {
                service_id: service_id.to_string(),
                did: did.to_string(),
                denom: UMEC.to_string(),
                through_seq,
            },
            &[],
        )
    }

    // -------------------------------------------------------------- queries

    pub fn query<T: DeserializeOwned, M: Serialize>(&self, contract: &Addr, msg: &M) -> T {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(contract, msg)
            .unwrap_or_else(|e| panic!("query failed: {e}"))
    }

    pub fn book_query<T: DeserializeOwned>(&self, msg: &book::QueryMsg) -> T {
        self.query(&self.book, msg)
    }

    pub fn registry_config(&self) -> registry::ConfigResponse {
        self.query(&self.registry, &registry::QueryMsg::Config {})
    }

    pub fn service(&self, service_id: &str) -> registry::ServiceInfo {
        let res: registry::ServiceResponse = self.query(
            &self.registry,
            &registry::QueryMsg::Service {
                service_id: service_id.to_string(),
            },
        );
        res.service
    }

    pub fn nonce(&self, a: &Agent, service_id: &str) -> u64 {
        let res: book::NonceResponse = self.book_query(&book::QueryMsg::Nonce {
            agent: a.addr.to_string(),
            service_id: service_id.to_string(),
        });
        res.nonce
    }

    pub fn tab(&self, did: &str, service_id: &str) -> TabInfo {
        let res: TabResponse = self.book_query(&book::QueryMsg::Tab {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
        });
        res.tab
    }

    pub fn deliveries(&self, did: &str, service_id: &str) -> Vec<Delivery> {
        let res: DeliveriesResponse = self.book_query(&book::QueryMsg::Deliveries {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
            start_after: None,
            limit: Some(100),
        });
        res.deliveries
    }

    /// The oldest financed delivery of a tab still owed in cash (open, not
    /// paid entirely from credit), found by reading the whole tab here in the
    /// test; `settled_seq + 1` when there is none (1 for a tab that does not
    /// exist), for the error paths.
    pub fn oldest_owed_financed(&self, did: &str, service_id: &str) -> u64 {
        let tab: TabResponse = match self.chain.app.wrap().query_wasm_smart(
            &self.book,
            &book::QueryMsg::Tab {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
            },
        ) {
            Ok(tab) => tab,
            Err(_) => return 1,
        };
        let tab = tab.tab;
        let mut start = tab.settled_seq;
        loop {
            let res: DeliveriesResponse = self.book_query(&book::QueryMsg::Deliveries {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                start_after: Some(start),
                limit: Some(100),
            });
            if res.deliveries.is_empty() {
                return tab.settled_seq + 1;
            }
            for d in res.deliveries {
                if d.seq > tab.financed_seq {
                    return tab.settled_seq + 1;
                }
                if d.state == book::DeliveryState::Open && d.from_prepaid < d.amount {
                    return d.seq;
                }
                start = d.seq;
            }
        }
    }

    /// `write_down` of a tab, naming its oldest financed delivery still owed in cash.
    pub fn write_down_msg(&self, did: &str, service_id: &str) -> vault::ExecuteMsg {
        vault::ExecuteMsg::WriteDown {
            did: did.to_string(),
            service_id: service_id.to_string(),
            seq: self.oldest_owed_financed(did, service_id),
        }
    }

    pub fn due(&self, did: &str, service_id: &str, through_seq: u64) -> DueResponse {
        self.book_query(&book::QueryMsg::Due {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
            through_seq,
        })
    }

    pub fn credit_limit(&self, did: &str) -> CreditLimitResponse {
        self.book_query(&book::QueryMsg::CreditLimit {
            did: did.to_string(),
            denom: UMEC.to_string(),
        })
    }

    pub fn headroom(&self, did: &str) -> HeadroomResponse {
        self.book_query(&book::QueryMsg::Headroom {
            did: did.to_string(),
            denom: UMEC.to_string(),
        })
    }

    pub fn history(&self, did: &str) -> Vec<SettlementRecord> {
        let mut out = vec![];
        let mut start_after = None;
        loop {
            let page: HistoryResponse = self.book_query(&book::QueryMsg::History {
                did: did.to_string(),
                denom: UMEC.to_string(),
                start_after,
                limit: Some(100),
            });
            let done = page.records.len() < 100;
            start_after = page.records.last().map(|r| r.index);
            out.extend(page.records.into_iter().map(|entry| entry.record));
            if done {
                return out;
            }
        }
    }

    pub fn dispute(&self, did: &str, service_id: &str, seq: u64) -> DisputeInfo {
        let res: DisputeResponse = self.book_query(&book::QueryMsg::Dispute {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
            seq,
        });
        res.dispute
    }

    /// The Bond of each service that counts toward credit (the bond's
    /// `credit`, what the book reads), from the bond contract.
    pub fn free_bonds(&self, service_ids: &[String]) -> Vec<BondEntry> {
        if service_ids.is_empty() {
            return vec![];
        }
        let res: bond::FreeSumResponse = self.query(
            &self.bond,
            &bond::QueryMsg::FreeSum {
                service_ids: service_ids.to_vec(),
                denom: UMEC.to_string(),
            },
        );
        res.entries
            .into_iter()
            .filter(|e| !e.credit.is_zero())
            .map(|e| BondEntry {
                service_id: e.service_id,
                denom: UMEC.to_string(),
                amount: e.credit,
            })
            .collect()
    }

    /// The person's counterparties in umec, from the book's storage.
    pub fn counterparties(&self, did: &str) -> Vec<String> {
        let storage = self.chain.app.contract_storage(&self.book);
        tab_book::state::COUNTERPARTIES
            .may_load(&*storage, (did, UMEC))
            .unwrap()
            .unwrap_or_default()
    }

    /// The limit `tab_limit::credit_limit` gives from what the contracts
    /// publish (the history query and the bond's free Bonds), for a tier-2
    /// person evaluated now. Tests compare it with the book's `credit_limit`.
    pub fn expected_limit(&self, did: &str) -> u128 {
        let history = self.history(did);
        let bonds = self.free_bonds(&self.counterparties(did));
        let params = LimitParams {
            denom: UMEC.to_string(),
            person_did: did.to_string(),
            terms: CreditTerms {
                baseline: Uint128::new(BASELINE),
                ceiling: Uint128::new(CEILING),
            },
            growth_factor_bps: GROWTH_BPS,
            ramp_secs: RAMP_SECS,
            evaluated_at: self.now(),
            min_counterparty_contribution: tab_limit::default_min_contribution(Uint128::new(
                BASELINE,
            )),
        };
        tab_limit::credit_limit(&history, &bonds, &params)
            .expect("limit")
            .u128()
    }

    /// The book's full recomputation, checked against [`World::expected_limit`].
    pub fn checked_limit(&self, did: &str) -> u128 {
        let limit = self.credit_limit(did);
        assert_eq!(
            limit.computed.u128(),
            self.expected_limit(did),
            "the book and tab-limit agree for {did}"
        );
        limit.computed.u128()
    }

    pub fn contract_code(&self, contract: &Addr) -> u64 {
        self.chain
            .app
            .wrap()
            .query_wasm_contract_info(contract)
            .unwrap()
            .code_id
    }

    pub fn contract_admin(&self, contract: &Addr) -> Option<String> {
        self.chain
            .app
            .wrap()
            .query_wasm_contract_info(contract)
            .unwrap()
            .admin
    }

    // -------------------------------------------------------------- invariants

    /// The invariants over all five contracts' storage and balances, the
    /// vault's once it is deployed.
    pub fn check_invariants(&self) {
        self.check_book();
        self.check_bond();
        self.check_rounds();
        self.check_vault();
        assert_eq!(
            self.balance(&self.registry),
            0,
            "the registry holds no funds"
        );
    }

    fn check_book(&self) {
        use tab_book::state::{
            AGENTS, AGENT_SPENT, AUTHS, DELIVERIES, DISPUTES, ESCROW, PERSON_DISPUTES, PERSON_OPEN,
            TABS,
        };
        use tab_types::book::{DeliveryState, DisputeStatus};

        let storage = self.chain.app.contract_storage(&self.book);
        let escrow = ESCROW
            .may_load(&*storage, UMEC)
            .unwrap()
            .unwrap_or_default()
            .u128();
        let held = tab_book::state::HELD_FOR_VAULT
            .may_load(&*storage, UMEC)
            .unwrap()
            .unwrap_or_default()
            .u128();
        let mut hooks = 0u128;
        for item in tab_book::state::VAULT_HOOKS.range(&*storage, None, None, Order::Ascending) {
            hooks += item.unwrap().1.amount.u128();
        }
        assert_eq!(held, hooks, "held money is the held hooks'");
        let pool = tab_book::state::COVER_POOL
            .may_load(&*storage, UMEC)
            .unwrap()
            .unwrap_or_default()
            .u128();
        assert_eq!(
            self.balance(&self.book),
            escrow + held + pool,
            "the book's balance equals its escrow plus money held for the vault plus the cover pool"
        );

        let mut person_open: BTreeMap<String, u128> = BTreeMap::new();
        let mut person_totals: BTreeMap<String, (u128, u128)> = BTreeMap::new();
        for item in TABS.range(&*storage, None, None, Order::Ascending) {
            let ((did, service_id, denom), tab) = item.unwrap();
            assert_eq!(denom, UMEC);
            let mut open = 0u128;
            let mut disputed = 0u128;
            let mut cum_total = 0u128;
            for seq in 1..=tab.last_seq {
                let d = DELIVERIES.load(&*storage, (tab.id, seq)).unwrap();
                assert_eq!(
                    d.amount.u128(),
                    u128::from(d.units) * d.unit_price.u128(),
                    "amount is units times price"
                );
                assert!(d.from_prepaid <= d.amount);
                cum_total += d.amount.u128();
                assert_eq!(d.cum_total.u128(), cum_total, "running total");
                if seq > tab.settled_seq {
                    if d.state == DeliveryState::Open {
                        open += (d.amount - d.from_prepaid).u128();
                    } else {
                        // A dispute escrows the cash part only.
                        disputed += (d.amount - d.from_prepaid).u128();
                    }
                }
            }
            assert_eq!(tab.open.u128(), open, "tab.open of {did} with {service_id}");
            assert_eq!(
                tab.disputed.u128(),
                disputed,
                "disputed of {did} with {service_id}"
            );
            assert!(tab.open_disputes.len() <= MAX_OPEN_DISPUTES as usize);
            let totals = person_totals.entry(did.clone()).or_default();
            totals.0 += tab.cum_total.u128() - tab.settled_cum_total.u128();
            totals.1 += disputed;
            *person_open.entry(did).or_default() += open;
        }
        for item in PERSON_DISPUTES.range(&*storage, None, None, Order::Ascending) {
            let ((did, _), totals) = item.unwrap();
            let expected = person_totals.remove(&did).unwrap_or_default();
            assert_eq!(
                (totals.unsettled.u128(), totals.disputed.u128()),
                expected,
                "unsettled and disputed totals of {did}"
            );
        }
        assert!(person_totals.values().all(|v| *v == (0, 0)));
        for item in PERSON_OPEN.range(&*storage, None, None, Order::Ascending) {
            let ((did, _), total) = item.unwrap();
            let expected = person_open.remove(&did).unwrap_or_default();
            assert_eq!(total.u128(), expected, "person open total of {did}");
        }
        assert!(person_open.values().all(|v| *v == 0));

        let mut unresolved = 0u128;
        for item in DISPUTES.range(&*storage, None, None, Order::Ascending) {
            let (_, d) = item.unwrap();
            if matches!(
                d.status,
                DisputeStatus::Open | DisputeStatus::Contested | DisputeStatus::Escalated
            ) {
                unresolved += d.amount.u128();
            }
        }
        assert_eq!(unresolved, escrow, "escrow equals unresolved disputes");

        for item in AGENTS.range(&*storage, None, None, Order::Ascending) {
            let (addr, record) = item.unwrap();
            for cap in &record.caps {
                let spent = AGENT_SPENT
                    .may_load(&*storage, (&addr, &cap.denom))
                    .unwrap()
                    .unwrap_or_default();
                assert!(spent <= cap.max_spend, "agent spent within its cap");
            }
        }
        for item in AUTHS.range(&*storage, None, None, Order::Ascending) {
            let (_, auth) = item.unwrap();
            assert!(auth.spent <= auth.max, "authorisation spent within its max");
        }
    }

    /// The vault's books against its balance, its own parts against each
    /// other, every financed tab against tab-book, and its realised share
    /// price against the last step.
    fn check_vault(&self) {
        use tab_book::state::{DELIVERIES, DISPUTES, TABS};
        use tab_types::book::{DeliveryState, DisputeStatus};
        use tab_vault::state::{
            BATCHES, DIDS, DISPUTE_LOSSES, ENTRIES, POOL, POSITIONS, QUEUE, SERVICES, WRITE_DOWNS,
        };
        let Some(vault) = &self.vault else {
            return;
        };
        let storage = self.chain.app.contract_storage(vault);
        let pool = POOL.load(&*storage).unwrap();
        assert_eq!(
            self.balance(vault),
            (pool.idle + pool.queue_cash + pool.recovery_cash + pool.payable).u128()
                + self.vault_donations,
            "the vault holds idle cash plus what it owes lenders and services, plus donations"
        );

        let mut advanced = 0u128;
        let mut holdback: BTreeMap<String, u128> = BTreeMap::new();
        let mut principal: BTreeMap<String, u128> = BTreeMap::new();
        let mut by_did: BTreeMap<String, u128> = BTreeMap::new();
        let mut positions: BTreeMap<(String, String), tab_vault::state::Position> = BTreeMap::new();
        for item in POSITIONS.range(&*storage, None, None, Order::Ascending) {
            let ((did, service_id), p) = item.unwrap();
            assert!(!p.face.is_zero(), "an empty position is removed");
            if p.written_down.is_none() {
                assert_eq!(
                    p.face,
                    p.principal + p.discount + p.holdback,
                    "face splits into principal, discount and holdback"
                );
            } else {
                assert!(p.principal.is_zero() && p.discount.is_zero() && p.holdback.is_zero());
            }
            advanced += p.principal.u128();
            *principal.entry(service_id.clone()).or_default() += p.principal.u128();
            *holdback.entry(service_id.clone()).or_default() += p.holdback.u128();
            *by_did.entry(did.clone()).or_default() += p.principal.u128();
            positions.insert((did, service_id), p);
        }
        assert_eq!(
            pool.advanced.u128(),
            advanced,
            "advanced is the positions' principal"
        );
        let (mut clawback, mut payable) = (0u128, 0u128);
        for item in SERVICES.range(&*storage, None, None, Order::Ascending) {
            let (service_id, s) = item.unwrap();
            assert_eq!(
                s.advanced.u128(),
                principal.remove(&service_id).unwrap_or_default()
            );
            assert_eq!(
                s.holdback.u128(),
                holdback.remove(&service_id).unwrap_or_default()
            );
            assert!(s.clawback <= s.holdback, "clawback stays within holdback");
            clawback += s.clawback.u128();
            payable += s.payable.u128();
        }
        assert!(principal.values().all(|v| *v == 0) && holdback.values().all(|v| *v == 0));
        assert_eq!(
            pool.clawback.u128(),
            clawback,
            "pool clawback is the services'"
        );
        assert_eq!(
            pool.payable.u128(),
            payable,
            "pool payable is the services'"
        );
        for item in DIDS.range(&*storage, None, None, Order::Ascending) {
            let (did, amount) = item.unwrap();
            assert_eq!(amount.u128(), by_did.remove(&did).unwrap_or_default());
        }
        assert!(by_did.values().all(|v| *v == 0));

        // Queue: shares and cash add up batch by batch.
        let queue = QUEUE.load(&*storage).unwrap();
        let mut queued = 0u128;
        let mut withdrawn = 0u128;
        let mut members: BTreeMap<u64, u128> = BTreeMap::new();
        for item in ENTRIES.range(&*storage, None, None, Order::Ascending) {
            let ((_, batch), entry) = item.unwrap();
            *members.entry(batch).or_default() += entry.shares.u128();
            withdrawn += entry.withdrawn.u128();
        }
        let mut cash = 0u128;
        for item in BATCHES.range(&*storage, None, None, Order::Ascending) {
            let (id, b) = item.unwrap();
            assert!(b.filled <= b.shares);
            assert_eq!(members.remove(&id).unwrap_or_default(), b.shares.u128());
            queued += (b.shares - b.filled).u128();
            cash += b.cash.u128();
            if id < queue.head {
                assert_eq!(b.filled, b.shares, "batches before the head are filled");
            }
            assert!(id <= queue.open);
        }
        assert!(members.values().all(|v| *v == 0));
        assert_eq!(queue.shares.u128(), queued, "queued shares");
        assert_eq!(
            pool.queue_cash.u128(),
            cash - withdrawn,
            "queue cash is filled minus withdrawn"
        );
        let mut recovery = 0u128;
        for item in WRITE_DOWNS.range(&*storage, None, None, Order::Ascending) {
            let (_, w) = item.unwrap();
            assert!(w.claimed <= w.recovered);
            recovery += (w.recovered - w.claimed).u128();
        }
        assert_eq!(
            pool.recovery_cash.u128(),
            recovery,
            "recovery cash is unclaimed recoveries"
        );

        // Every financed tab matches tab-book: the face still to come in is
        // the financed, unsettled, undisputed value plus financed disputes
        // not yet released or recorded as lost, plus money tab-book holds
        // for the vault because a hook failed. Only what this vault financed
        // counts (a replaced vault keeps its own).
        let book = self.chain.app.contract_storage(&self.book);
        let mut held: BTreeMap<(String, String), u128> = BTreeMap::new();
        for item in tab_book::state::VAULT_HOOKS.range(&*book, None, None, Order::Ascending) {
            let (_, hook) = item.unwrap();
            if hook.vault != *vault {
                continue;
            }
            // Outside a transaction every hook record is held money.
            *held.entry((hook.did, hook.service_id)).or_default() += hook.amount.u128();
        }
        let ours = |by: &Option<Addr>| by.as_ref().map_or(true, |by| by == vault);
        for item in TABS.range(&*book, None, None, Order::Ascending) {
            let ((did, service_id, _), tab) = item.unwrap();
            let mut face = held
                .remove(&(did.clone(), service_id.clone()))
                .unwrap_or_default();
            // An empty range when another vault financed the unpaid deliveries.
            let first = if ours(&tab.financed_by) {
                tab.settled_seq + 1
            } else {
                tab.financed_seq + 1
            };
            for seq in first..=tab.financed_seq {
                let d = DELIVERIES.load(&*book, (tab.id, seq)).unwrap();
                if d.state == DeliveryState::Open {
                    face += (d.amount - d.from_prepaid).u128();
                }
            }
            for dispute in DISPUTES.prefix((did.as_str(), service_id.as_str())).range(
                &*book,
                None,
                None,
                Order::Ascending,
            ) {
                let ((_, seq), d) = dispute.unwrap();
                if !d.financed || !ours(&d.vault) {
                    continue;
                }
                if d.vault.is_none() && seq > tab.financed_seq {
                    continue;
                }
                let pending = matches!(
                    d.status,
                    DisputeStatus::Open | DisputeStatus::Contested | DisputeStatus::Escalated
                );
                let unrecorded = d.status == DisputeStatus::Refunded
                    && !DISPUTE_LOSSES.has(&*storage, (did.as_str(), service_id.as_str(), seq));
                if pending || unrecorded {
                    face += d.amount.u128();
                }
            }
            let position = positions.remove(&(did.clone(), service_id.clone()));
            assert_eq!(
                position.as_ref().map(|p| p.face.u128()).unwrap_or_default(),
                face,
                "the vault's face for {did} with {service_id} matches tab-book"
            );
            if let Some(p) = position {
                assert_eq!(p.through_seq, tab.financed_seq);
            }
        }
        assert!(positions.is_empty(), "every position is a tab-book tab");

        // The realised share price never falls without a realised loss.
        let supply = cw20_base::state::TOKEN_INFO
            .load(&*storage)
            .unwrap()
            .total_supply;
        let assets = pool.total_assets().u128();
        let shares = (supply + queue.shares).u128();
        if let Some((a0, s0, losses0)) = self.vault_watch.get() {
            // Compared while shares exist on both sides; one share is worth
            // assets / shares, and nothing exists before the first deposit.
            if pool.losses.u128() == losses0 && s0 > 0 && shares > 0 {
                assert!(
                    Uint128::new(assets).full_mul(s0) >= Uint128::new(a0).full_mul(shares),
                    "the share price fell without a realised loss: {a0}/{s0} -> {assets}/{shares}"
                );
            }
        }
        self.vault_watch
            .set(Some((assets, shares, pool.losses.u128())));
    }

    fn check_bond(&self) {
        let storage = self.chain.app.contract_storage(&self.bond);
        let mut held = 0u128;
        for item in tab_bond::state::BONDS.range(&*storage, None, None, Order::Ascending) {
            let ((_, denom), position) = item.unwrap();
            assert_eq!(denom, UMEC);
            let free = position.free().expect("free never underflows");
            held += (free + position.pending).u128();
        }
        assert_eq!(
            self.balance(&self.bond),
            held,
            "the bond's balance equals free plus pending"
        );
    }

    fn check_rounds(&self) {
        use tab_types::rounds::{LineState, RoundStatus};
        let storage = self.chain.app.contract_storage(&self.rounds);
        let mut held = 0u128;
        for item in tab_rounds::state::ROUNDS.range(&*storage, None, None, Order::Ascending) {
            let (id, round) = item.unwrap();
            let (pool, paid, skipped, refunded) = (
                round.pool.u128(),
                round.paid.u128(),
                round.skipped.u128(),
                round.refunded.u128(),
            );
            if round.mode == tab_types::rounds::RoundMode::Merkle {
                // Leaves stay off chain: the claim set, the paid DIDs and the
                // paid addresses must agree with the counters, and claims stay
                // within the sealed total.
                let claims: Vec<LineState> = tab_rounds::state::CLAIMS
                    .prefix(id)
                    .range(&*storage, None, None, Order::Ascending)
                    .map(|item| item.unwrap().1)
                    .collect();
                let paid_leaves = claims.iter().filter(|s| **s == LineState::Paid).count();
                assert_eq!(
                    claims.len() as u32,
                    round.processed,
                    "round {id}: processed"
                );
                assert!(claims.iter().all(|s| *s != LineState::Pending));
                let paid_dids = tab_rounds::state::PAID_DIDS
                    .prefix(id)
                    .range(&*storage, None, None, Order::Ascending)
                    .count();
                assert_eq!(
                    paid_dids, paid_leaves,
                    "round {id}: one paid DID per paid leaf"
                );
                let paid_addresses = tab_rounds::state::PAID_ADDRESSES
                    .prefix(id)
                    .range(&*storage, None, None, Order::Ascending)
                    .count();
                assert_eq!(
                    paid_addresses, paid_leaves,
                    "round {id}: one paid address per paid leaf"
                );
                assert!(
                    paid + skipped <= round.total.u128(),
                    "round {id}: claims within the sealed total"
                );
                assert!(
                    round.total <= round.pool,
                    "round {id}: total within the pool"
                );
                assert!(tab_rounds::state::LINES
                    .prefix(id)
                    .range(&*storage, None, None, Order::Ascending)
                    .next()
                    .is_none());
            } else {
                let mut lines_paid = 0u128;
                let mut lines_skipped = 0u128;
                for line in tab_rounds::state::LINES.prefix(id).range(
                    &*storage,
                    None,
                    None,
                    Order::Ascending,
                ) {
                    let (_, line) = line.unwrap();
                    match line.state {
                        LineState::Paid => lines_paid += line.amount.u128(),
                        LineState::Skipped { .. } => lines_skipped += line.amount.u128(),
                        LineState::Pending => {}
                    }
                }
                assert_eq!(paid, lines_paid, "round {id}: paid is the paid lines");
                assert_eq!(
                    skipped, lines_skipped,
                    "round {id}: skipped is the skipped lines"
                );
            }
            match round.status {
                RoundStatus::Closed | RoundStatus::Cancelled => {
                    assert_eq!(
                        paid + skipped + refunded,
                        pool,
                        "round {id}: paid plus skipped plus refunded is the pool"
                    );
                }
                _ => {
                    assert!(paid + skipped <= pool, "round {id}: paid within the pool");
                    assert_eq!(refunded, 0);
                    held += pool - paid;
                }
            }
        }
        assert_eq!(
            self.balance(&self.rounds),
            held,
            "the rounds contract holds exactly the unpaid pools of open rounds"
        );
    }
}
