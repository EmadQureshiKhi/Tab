//! Multi-contract tests for Tab: tab-registry, tab-bond, tab-book and
//! tab-rounds together, with the stock cw3-fixed-multisig (2 of 3) as
//! curation, on the `tab_testing` harness (ME ID reads, `multi_send`, blocked
//! accounts and wasmd 0.43's event rules).
//!
//! [`World::deploy`] deploys in the order the testnet deploy uses: curation,
//! rounds, the registry (listing rounds), bond and book, each Tab contract's
//! wasm admin handed to the registry (the registry administers itself too),
//! and then the full `tab_contracts` list queued through a curation proposal
//! and applied after the 120 s timelock. Parameters are the film and testnet
//! values. A deploy can instead list bond and book at genesis, at their
//! predicted instantiate2 addresses (`tests/deploy.rs`).
//!
//! Every execute goes through [`World::step`], which checks every `tab_*`
//! event against its spec and then the invariants of all four contracts, so
//! "after every step" is literal. This crate holds tests only and is never
//! built for chain.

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
use tab_types::{bond, book, events, registry, rounds, MeMsg};

// ------------------------------------------------------------------ parameters

/// Registry timelock on testnet and in the film.
pub const TIMELOCK: u64 = 120;
/// The registry's least delay of a migration on testnet and in the film:
/// above the Bond notice and the dispute windows together.
pub const MIGRATE_DELAY: u64 = 1_800;
/// Longest settlement window a service may choose on testnet.
pub const MAX_SETTLEMENT_WINDOW: u64 = 300;
/// The demo services' windows (apps/services/services.json).
pub const SETTLEMENT_WINDOW: u64 = 300;
pub const DISPUTE_WINDOW: u64 = 240;
pub const RESPONSE_WINDOW: u64 = 120;
pub const ESCALATION_WINDOW: u64 = 120;
pub const RULING_WINDOW: u64 = 300;
/// Bond withdrawal notice: settlement plus response, escalation and ruling.
pub const NOTICE: u64 = SETTLEMENT_WINDOW + RESPONSE_WINDOW + ESCALATION_WINDOW + RULING_WINDOW;
/// Age ramp: 30 minutes on testnet.
pub const RAMP_SECS: u64 = 1_800;
/// One ramp step: 60 s.
pub const RAMP_STEP: u64 = RAMP_SECS / 30;
/// Tier-2 baseline and ceiling: 0.2 MEC and 2 MEC.
pub const BASELINE: u128 = 20_000_000;
pub const CEILING: u128 = 200_000_000;
pub const GROWTH_BPS: u32 = 5_000;
pub const FEE_BPS: u16 = 50;
pub const CLAIM_MAX_AGE: u64 = 300;
pub const DISPUTE_CAP_BPS: u16 = 2_000;
pub const MAX_OPEN_DISPUTES: u32 = 16;
pub const MAX_CHUNK: u32 = 100;
/// How long a curation proposal stays open.
pub const VOTING_SECS: u64 = 7 * 86_400;
/// Agent and authorisation expiry used by the tests.
pub const YEAR: u64 = 365 * 86_400;

/// The demo services, their tools and prices (apps/services/services.json).
pub const SERVICE_A: &str = "tab.demo.a";
pub const SERVICE_B: &str = "tab.demo.b";
pub const SERVICE_C: &str = "tab.demo.c";
pub const DEMO: [(&str, &str, u128); 3] = [
    (SERVICE_A, "quote.generate", 1_000_000),
    (SERVICE_B, "text.stats", 500_000),
    (SERVICE_C, "meid.lookup", 2_000_000),
];

/// DIDs of the cast in `tab_testing::MeChain`.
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
            .with_migrate(contract::migrate),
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
}

pub fn store_codes(chain: &mut MeChain) -> Codes {
    Codes {
        multisig: chain.app.store_code(multisig_contract()),
        registry: chain.app.store_code(registry_contract()),
        bond: chain.app.store_code(bond_contract()),
        book: chain.app.store_code(book_contract()),
        rounds: chain.app.store_code(rounds_contract()),
    }
}

pub fn registry_instantiate(
    curation: &Addr,
    tab_contracts: Vec<String>,
) -> registry::InstantiateMsg {
    registry::InstantiateMsg {
        curation: curation.to_string(),
        timelock_secs: TIMELOCK,
        max_settlement_window_secs: MAX_SETTLEMENT_WINDOW,
        tab_contracts,
        migrate_delay_secs: MIGRATE_DELAY,
    }
}

pub fn bond_instantiate(registry: &str) -> bond::InstantiateMsg {
    bond::InstantiateMsg {
        registry: registry.to_string(),
        notice_secs: NOTICE,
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
        claim_max_age_secs: CLAIM_MAX_AGE,
        response_window_secs: RESPONSE_WINDOW,
        escalation_window_secs: ESCALATION_WINDOW,
        ruling_window_secs: RULING_WINDOW,
        dispute_cap_bps: DISPUTE_CAP_BPS,
        max_open_disputes: MAX_OPEN_DISPUTES,
        credit: vec![DenomCredit {
            denom: UMEC.to_string(),
            tier_two: CreditTerms {
                baseline: Uint128::new(BASELINE),
                ceiling: Uint128::new(CEILING),
            },
            min_counterparty_contribution: None,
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
        let id = self.curate_queue(
            ChangeTarget::Config {},
            Change::Migrate {
                contract: contract.to_string(),
                new_code_id,
                msg: Binary::from(b"{}".to_vec()),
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
    /// operator and collection keys, one tool at `price`, and the film windows;
    /// deposits `bond` umec as its Bond when above zero.
    pub fn register_service(&mut self, service_id: &str, tool: &str, price: u128, bond: u128) {
        let owner = self.service_owner.clone();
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

    /// Adds `amount` of prepaid credit to an existing tab, as a settle surplus
    /// left it before tab-book 0.4.0 (the coins went to the service then, so
    /// the book's balance is unchanged). Nothing on chain creates credit now.
    pub fn seed_credit(&mut self, did: &str, service_id: &str, amount: u128) {
        let book = self.book.clone();
        let mut storage = self.chain.app.contract_storage_mut(&book);
        let key = (did, service_id, UMEC);
        let mut tab = tab_book::state::TABS
            .load(storage.as_ref(), key)
            .expect("a tab to credit");
        tab.prepaid += Uint128::new(amount);
        tab_book::state::TABS
            .save(storage.as_mut(), key, &tab)
            .unwrap();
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

    /// Free Bond of each service, from the bond contract.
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
            .filter(|e| !e.free.is_zero())
            .map(|e| BondEntry {
                service_id: e.service_id,
                denom: UMEC.to_string(),
                amount: e.free,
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

    /// The invariants of BRIEF 6.10 over all four contracts' storage and
    /// balances.
    pub fn check_invariants(&self) {
        self.check_book();
        self.check_bond();
        self.check_rounds();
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
        assert_eq!(
            self.balance(&self.book),
            escrow,
            "the book's balance equals its escrow"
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
            let mut lines_paid = 0u128;
            let mut lines_skipped = 0u128;
            for line in
                tab_rounds::state::LINES
                    .prefix(id)
                    .range(&*storage, None, None, Order::Ascending)
            {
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
