//! Test harness: tab-registry on the ME chain harness, with the stock
//! cw3-fixed-multisig as curation (2 of 3 stewards).

#![allow(dead_code)]

use cosmwasm_std::{to_json_binary, Addr, CosmosMsg, Event, Uint128, WasmMsg};
use cw_multi_test::{AppResponse, Contract, ContractWrapper, Executor};
use cw_utils::{Duration, Threshold};
use tab_registry::contract;
use tab_registry::ContractError;
use tab_testing::MeChain;
use tab_types::events;
use tab_types::registry::{
    Change, ChangeTarget, Collection, ExecuteMsg, InstantiateMsg, PendingChange,
    PendingChangeResponse, Price, PriceResponse, PriceUpdate, QueryMsg, ServiceInfo,
    ServiceResponse, ServiceTier,
};
use tab_types::MeMsg;

/// The testnet timelock.
pub const TIMELOCK: u64 = 120;
/// The registry's timelock floor in most tests: 1 s, the lowest, so the tests
/// of other rules may set any timelock. The floor's own tests use
/// [`TESTNET_MIN_TIMELOCK`] through [`Suite::with_min_timelock`].
pub const MIN_TIMELOCK: u64 = 1;
/// The timelock floor on testnet.
pub const TESTNET_MIN_TIMELOCK: u64 = 60;
/// Least delay of a migration, as on testnet.
pub const MIGRATE_DELAY: u64 = 1_800;
/// The production maximum settlement window.
pub const MAX_WINDOW: u64 = 86_400;
/// How long a curation proposal stays open.
pub const VOTING_SECS: u64 = 7 * 86_400;
/// The service most tests use.
pub const SERVICE: &str = "tab.demo.search";
/// The DID of the harness's level-2 person, who owns [`SERVICE`] in most tests.
pub const OWNER_DID: &str = "2612120000001";

/// A tier change for a service owned by [`OWNER_DID`].
pub fn set_tier(tier: ServiceTier) -> Change {
    Change::SetTier {
        tier,
        owner_did: OWNER_DID.to_string(),
    }
}

pub fn registry_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(
        ContractWrapper::new_with_empty(contract::execute, contract::instantiate, contract::query)
            .with_migrate_empty(contract::migrate),
    )
}

pub fn multisig_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new_with_empty(
        cw3_fixed_multisig::contract::execute,
        cw3_fixed_multisig::contract::instantiate,
        cw3_fixed_multisig::contract::query,
    ))
}

/// Instantiates a 2-of-3 cw3-fixed-multisig over `stewards`.
pub fn instantiate_multisig(chain: &mut MeChain, code: u64, stewards: &[Addr; 3]) -> Addr {
    let deployer = chain.account("deployer");
    chain
        .app
        .instantiate_contract(
            code,
            deployer,
            &cw3_fixed_multisig::msg::InstantiateMsg {
                voters: stewards
                    .iter()
                    .map(|a| cw3_fixed_multisig::msg::Voter {
                        addr: a.to_string(),
                        weight: 1,
                    })
                    .collect(),
                threshold: Threshold::AbsoluteCount { weight: 2 },
                max_voting_period: Duration::Time(VOTING_SECS),
            },
            &[],
            "tab-curation",
            None,
        )
        .unwrap()
}

/// Runs `events::check` on every custom event of a response, sub-messages included.
pub fn check_events(res: &AppResponse) {
    for event in &res.events {
        if event.ty.starts_with("wasm-") {
            if let Err(err) = events::check(event) {
                panic!("{err}");
            }
        }
    }
}

/// The only custom event of `kind` in a response.
pub fn event<'a>(res: &'a AppResponse, kind: &str) -> &'a Event {
    let ty = format!("wasm-{kind}");
    let found: Vec<&Event> = res.events.iter().filter(|e| e.ty == ty).collect();
    assert_eq!(found.len(), 1, "expected one {ty} in {:?}", res.events);
    found[0]
}

/// Whether a response carries a custom event of `kind`.
pub fn has_event(res: &AppResponse, kind: &str) -> bool {
    let ty = format!("wasm-{kind}");
    res.events.iter().any(|e| e.ty == ty)
}

/// The value of `key` in `event`.
pub fn attr<'a>(event: &'a Event, key: &str) -> &'a str {
    event
        .attributes
        .iter()
        .find(|a| a.key == key)
        .map(|a| a.value.as_str())
        .unwrap_or_else(|| panic!("{} has no attribute {key}", event.ty))
}

/// The registry's own error, from a direct call or from inside a proposal.
pub fn contract_err(err: anyhow::Error) -> ContractError {
    match err.downcast::<ContractError>() {
        Ok(e) => e,
        Err(err) => {
            let text = err.root_cause().to_string();
            panic!("not a registry error: {err:?} (root cause: {text})")
        }
    }
}

pub fn collection(denom: &str, address: &Addr) -> Collection {
    Collection {
        denom: denom.to_string(),
        address: address.to_string(),
    }
}

pub fn price(tool: &str, denom: &str, unit_price: u128) -> Price {
    Price {
        tool: tool.to_string(),
        denom: denom.to_string(),
        unit_price: Uint128::new(unit_price),
    }
}

pub fn set_price(tool: &str, denom: &str, unit_price: u128) -> PriceUpdate {
    PriceUpdate {
        tool: tool.to_string(),
        denom: denom.to_string(),
        unit_price: Some(Uint128::new(unit_price)),
    }
}

pub fn remove_price(tool: &str, denom: &str) -> PriceUpdate {
    PriceUpdate {
        tool: tool.to_string(),
        denom: denom.to_string(),
        unit_price: None,
    }
}

pub fn service_target(service_id: &str) -> ChangeTarget {
    ChangeTarget::Service {
        service_id: service_id.to_string(),
    }
}

/// The fields of a `register_service`, to vary one at a time.
#[derive(Clone, Debug)]
pub struct Reg {
    pub service_id: String,
    pub operator: String,
    pub collections: Vec<Collection>,
    pub prices: Vec<Price>,
    pub settlement_window_secs: u64,
    pub dispute_window_secs: u64,
}

impl Reg {
    pub fn msg(&self) -> ExecuteMsg {
        ExecuteMsg::RegisterService {
            service_id: self.service_id.clone(),
            operator: self.operator.clone(),
            collections: self.collections.clone(),
            prices: self.prices.clone(),
            settlement_window_secs: self.settlement_window_secs,
            dispute_window_secs: self.dispute_window_secs,
        }
    }
}

pub struct Suite {
    pub chain: MeChain,
    pub registry: Addr,
    pub registry_code: u64,
    pub multisig_code: u64,
    /// The curation multisig.
    pub curation: Addr,
    pub stewards: [Addr; 3],
    /// The service owner most tests use (level 2).
    pub owner: Addr,
    /// The owner's separate operator key.
    pub operator: Addr,
    /// Where the service is paid in umec.
    pub collector: Addr,
    /// Someone with no role at all.
    pub stranger: Addr,
}

impl Suite {
    /// The registry with the testnet timelock and production maximum window.
    pub fn new() -> Self {
        Self::with_min_timelock(MIN_TIMELOCK)
    }

    /// As [`Suite::new`], with the timelock floor `min_timelock_secs`.
    pub fn with_min_timelock(min_timelock_secs: u64) -> Self {
        let mut chain = MeChain::new();
        let registry_code = chain.app.store_code(registry_contract());
        let multisig_code = chain.app.store_code(multisig_contract());
        let stewards = [
            chain.account("steward-a"),
            chain.account("steward-b"),
            chain.account("steward-c"),
        ];
        let curation = instantiate_multisig(&mut chain, multisig_code, &stewards);
        let deployer = chain.account("deployer");
        let registry = chain
            .app
            .instantiate_contract(
                registry_code,
                deployer.clone(),
                &InstantiateMsg {
                    curation: curation.to_string(),
                    timelock_secs: TIMELOCK,
                    min_timelock_secs,
                    max_settlement_window_secs: MAX_WINDOW,
                    tab_contracts: vec![],
                    migrate_delay_secs: MIGRATE_DELAY,
                },
                &[],
                "tab-registry",
                Some(deployer.to_string()),
            )
            .unwrap();
        let owner = chain.people.level_two.clone();
        let operator = chain.account("operator-bot");
        let collector = chain.account("collector");
        let stranger = chain.account("stranger");
        Suite {
            chain,
            registry,
            registry_code,
            multisig_code,
            curation,
            stewards,
            owner,
            operator,
            collector,
            stranger,
        }
    }

    pub fn now(&self) -> u64 {
        self.chain.app.block_info().time.seconds()
    }

    /// Executes on the registry and checks every event against the spec.
    pub fn exec(&mut self, sender: &Addr, msg: &ExecuteMsg) -> anyhow::Result<AppResponse> {
        let res =
            self.chain
                .app
                .execute_contract(sender.clone(), self.registry.clone(), msg, &[])?;
        check_events(&res);
        Ok(res)
    }

    /// The registration most tests use: umec only, two prices, 300 s / 240 s.
    pub fn reg(&self, service_id: &str) -> Reg {
        Reg {
            service_id: service_id.to_string(),
            operator: self.operator.to_string(),
            collections: vec![collection("umec", &self.collector)],
            prices: vec![
                price("search", "umec", 1_000),
                price("summarise", "umec", 2_500),
            ],
            settlement_window_secs: 300,
            dispute_window_secs: 240,
        }
    }

    pub fn register(&mut self, sender: &Addr, service_id: &str) -> anyhow::Result<AppResponse> {
        let msg = self.reg(service_id).msg();
        self.exec(sender, &msg)
    }

    /// Registers [`SERVICE`] for [`Suite::owner`].
    pub fn register_default(&mut self) -> AppResponse {
        let owner = self.owner.clone();
        self.register(&owner, SERVICE).unwrap()
    }

    pub fn queue(
        &mut self,
        sender: &Addr,
        target: ChangeTarget,
        change: Change,
    ) -> anyhow::Result<AppResponse> {
        self.exec(sender, &ExecuteMsg::QueueChange { target, change })
    }

    /// Queues a service change as the owner and returns its id.
    pub fn queue_service(&mut self, change: Change) -> u64 {
        let owner = self.owner.clone();
        let res = self.queue(&owner, service_target(SERVICE), change).unwrap();
        attr(
            event(&res, events::kind::CHANGE_QUEUED),
            events::key::CHANGE_ID,
        )
        .parse()
        .unwrap()
    }

    pub fn apply(&mut self, change_id: u64) -> anyhow::Result<AppResponse> {
        let anyone = self.stranger.clone();
        self.exec(&anyone, &ExecuteMsg::ApplyChange { change_id })
    }

    pub fn cancel(&mut self, sender: &Addr, change_id: u64) -> anyhow::Result<AppResponse> {
        self.exec(sender, &ExecuteMsg::CancelChange { change_id })
    }

    /// Proposes `msgs` to the multisig and returns the proposal id; the
    /// proposer's own vote counts as one yes.
    pub fn propose(&mut self, msgs: Vec<CosmosMsg>) -> anyhow::Result<u64> {
        let proposer = self.stewards[0].clone();
        let res = self.chain.app.execute_contract(
            proposer,
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Propose {
                title: "registry change".into(),
                description: "curation".into(),
                msgs,
                latest: None,
            },
            &[],
        )?;
        let id = res
            .events
            .iter()
            .filter(|e| e.ty == "wasm")
            .flat_map(|e| e.attributes.iter())
            .find(|a| a.key == "proposal_id")
            .expect("proposal id")
            .value
            .parse()?;
        Ok(id)
    }

    pub fn vote_yes(&mut self, steward: usize, proposal_id: u64) -> anyhow::Result<AppResponse> {
        let voter = self.stewards[steward].clone();
        self.chain.app.execute_contract(
            voter,
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Vote {
                proposal_id,
                vote: cw3::Vote::Yes,
            },
            &[],
        )
    }

    pub fn execute_proposal(&mut self, proposal_id: u64) -> anyhow::Result<AppResponse> {
        let anyone = self.stewards[2].clone();
        let res = self.chain.app.execute_contract(
            anyone,
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Execute { proposal_id },
            &[],
        )?;
        check_events(&res);
        Ok(res)
    }

    /// Sends `msg` to the registry from curation through a real proposal:
    /// steward a proposes, steward b votes yes, steward c executes.
    pub fn curate(&mut self, msg: &ExecuteMsg) -> anyhow::Result<AppResponse> {
        let wasm = CosmosMsg::Wasm(WasmMsg::Execute {
            contract_addr: self.registry.to_string(),
            msg: to_json_binary(msg)?,
            funds: vec![],
        });
        let id = self.propose(vec![wasm])?;
        self.vote_yes(1, id)?;
        self.execute_proposal(id)
    }

    /// Queues a change through curation and returns its id.
    pub fn curate_queue(&mut self, target: ChangeTarget, change: Change) -> u64 {
        let res = self
            .curate(&ExecuteMsg::QueueChange { target, change })
            .unwrap();
        attr(
            event(&res, events::kind::CHANGE_QUEUED),
            events::key::CHANGE_ID,
        )
        .parse()
        .unwrap()
    }

    pub fn query<T: serde::de::DeserializeOwned>(
        &self,
        msg: &QueryMsg,
    ) -> cosmwasm_std::StdResult<T> {
        self.chain.app.wrap().query_wasm_smart(&self.registry, msg)
    }

    pub fn service(&self, service_id: &str) -> ServiceInfo {
        self.query::<ServiceResponse>(&QueryMsg::Service {
            service_id: service_id.to_string(),
        })
        .unwrap()
        .service
    }

    pub fn price_of(&self, service_id: &str, tool: &str, denom: &str) -> Option<u128> {
        self.query::<PriceResponse>(&QueryMsg::Price {
            service_id: service_id.to_string(),
            tool: tool.to_string(),
            denom: denom.to_string(),
        })
        .unwrap()
        .unit_price
        .map(|p| p.u128())
    }

    pub fn pending(&self, change_id: u64) -> cosmwasm_std::StdResult<PendingChange> {
        self.query::<PendingChangeResponse>(&QueryMsg::PendingChange { change_id })
            .map(|r| r.change)
    }
}
