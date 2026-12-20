//! Test harness: tab-bond with a real tab-registry, the stock
//! cw3-fixed-multisig as curation (2 of 3) and a small mock vault.

#![allow(dead_code)]

use cosmwasm_std::{coin, coins, to_json_binary, Addr, Coin, CosmosMsg, Event, Uint128, WasmMsg};
use cw_multi_test::{AppResponse, Contract, ContractWrapper, Executor};
use cw_utils::{Duration, Threshold};
use tab_bond::contract;
use tab_bond::ContractError;
use tab_testing::{MeChain, UMEC};
use tab_types::bond::{
    ConfigResponse, ExecuteMsg, FreeResponse, InstantiateMsg, LedgerResponse, QueryMsg,
};
use tab_types::events;
use tab_types::registry::{self, Collection, Price};
use tab_types::MeMsg;

/// Registry maximum settlement window (testnet's 300 s).
pub const MAX_WINDOW: u64 = 300;
/// Bond notice: 300 s settlement + 120 s response + 120 s escalation + 300 s ruling.
pub const NOTICE: u64 = 840;
/// How long a requested withdrawal keeps counting toward credit, as on testnet.
pub const CREDIT_GRACE: u64 = 300;
/// From a vault proposal to the earliest acceptance: the longer of twice the
/// notice plus one second and the registry's migrate delay (the delay here).
pub const VAULT_DELAY: u64 = if 2 * NOTICE + 1 > MIGRATE_DELAY {
    2 * NOTICE + 1
} else {
    MIGRATE_DELAY
};
pub const TIMELOCK: u64 = 120;
/// The registry's timelock floor, as on testnet.
pub const MIN_TIMELOCK: u64 = 60;
/// The registry's least delay of a migration, as on testnet (above `NOTICE`).
pub const MIGRATE_DELAY: u64 = 1_800;
pub const VOTING_SECS: u64 = 7 * 86_400;
pub const USDT: &str = "uusdt";
/// The service most tests use, owned by the level-2 person, paid in umec and uusdt.
pub const SERVICE: &str = "tab.demo.search";
/// A second service, owned by the second level-2 person, paid in umec only.
pub const OTHER: &str = "tab.demo.other";

pub mod mock_vault {
    //! Answers `required_bond` from a table and forwards `take` to the bond,
    //! as the vault will.

    use cosmwasm_schema::cw_serde;
    use cosmwasm_std::{
        to_json_binary, Binary, Deps, DepsMut, Empty, Env, MessageInfo, Response, StdError,
        StdResult, Uint128, WasmMsg,
    };
    use cw_storage_plus::{Item, Map};
    use tab_types::vault::{RequiredBondResponse, VaultQueryMsg};

    #[cw_serde]
    pub enum ExecuteMsg {
        SetRequired {
            service_id: String,
            denom: String,
            required: Uint128,
        },
        /// Makes every `required_bond` query fail.
        SetFailing { failing: bool },
        Take {
            bond: String,
            service_id: String,
            denom: String,
            amount: Uint128,
            to: String,
        },
    }

    const REQUIRED: Map<(&str, &str), Uint128> = Map::new("required");
    const FAILING: Item<bool> = Item::new("failing");

    pub fn instantiate(
        _deps: DepsMut,
        _env: Env,
        _info: MessageInfo,
        _msg: Empty,
    ) -> StdResult<Response> {
        Ok(Response::new())
    }

    pub fn execute(
        deps: DepsMut,
        _env: Env,
        _info: MessageInfo,
        msg: ExecuteMsg,
    ) -> StdResult<Response> {
        match msg {
            ExecuteMsg::SetRequired {
                service_id,
                denom,
                required,
            } => {
                REQUIRED.save(deps.storage, (&service_id, &denom), &required)?;
                Ok(Response::new())
            }
            ExecuteMsg::SetFailing { failing } => {
                FAILING.save(deps.storage, &failing)?;
                Ok(Response::new())
            }
            ExecuteMsg::Take {
                bond,
                service_id,
                denom,
                amount,
                to,
            } => Ok(Response::new().add_message(WasmMsg::Execute {
                contract_addr: bond,
                msg: to_json_binary(&tab_types::bond::ExecuteMsg::Take {
                    service_id,
                    denom,
                    amount,
                    to,
                })?,
                funds: vec![],
            })),
        }
    }

    pub fn query(deps: Deps, _env: Env, msg: VaultQueryMsg) -> StdResult<Binary> {
        if FAILING.may_load(deps.storage)?.unwrap_or(false) {
            return Err(StdError::generic_err("vault unavailable"));
        }
        match msg {
            VaultQueryMsg::RequiredBond { service_id, denom } => {
                let required = REQUIRED
                    .may_load(deps.storage, (&service_id, &denom))?
                    .unwrap_or_default();
                to_json_binary(&RequiredBondResponse {
                    service_id,
                    denom,
                    required,
                })
            }
        }
    }
}

pub fn bond_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(
        ContractWrapper::new_with_empty(contract::execute, contract::instantiate, contract::query)
            .with_migrate_empty(contract::migrate),
    )
}

pub fn registry_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new_with_empty(
        tab_registry::contract::execute,
        tab_registry::contract::instantiate,
        tab_registry::contract::query,
    ))
}

pub fn multisig_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new_with_empty(
        cw3_fixed_multisig::contract::execute,
        cw3_fixed_multisig::contract::instantiate,
        cw3_fixed_multisig::contract::query,
    ))
}

pub fn vault_contract() -> Box<dyn Contract<MeMsg>> {
    Box::new(ContractWrapper::new_with_empty(
        mock_vault::execute,
        mock_vault::instantiate,
        mock_vault::query,
    ))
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

pub fn attr<'a>(event: &'a Event, key: &str) -> &'a str {
    event
        .attributes
        .iter()
        .find(|a| a.key == key)
        .map(|a| a.value.as_str())
        .unwrap_or_else(|| panic!("{} has no attribute {key}", event.ty))
}

/// The bond's own error, from a direct call or from inside a sub-message.
pub fn contract_err(err: anyhow::Error) -> ContractError {
    match err.downcast::<ContractError>() {
        Ok(e) => e,
        Err(err) => panic!("not a bond error: {err:?}"),
    }
}

pub struct Suite {
    pub chain: MeChain,
    pub bond: Addr,
    pub bond_code: u64,
    pub registry: Addr,
    pub registry_code: u64,
    pub multisig_code: u64,
    pub curation: Addr,
    pub stewards: [Addr; 3],
    /// A mock vault contract, not yet set on the bond.
    pub vault: Addr,
    /// Owner of [`SERVICE`].
    pub owner: Addr,
    /// Owner of [`OTHER`].
    pub other_owner: Addr,
    pub operator: Addr,
    pub stranger: Addr,
}

impl Suite {
    pub fn new() -> Self {
        let mut chain = MeChain::new();
        let bond_code = chain.app.store_code(bond_contract());
        let registry_code = chain.app.store_code(registry_contract());
        let multisig_code = chain.app.store_code(multisig_contract());
        let vault_code = chain.app.store_code(vault_contract());
        let deployer = chain.account("deployer");
        let stewards = [
            chain.account("steward-a"),
            chain.account("steward-b"),
            chain.account("steward-c"),
        ];
        let curation = chain
            .app
            .instantiate_contract(
                multisig_code,
                deployer.clone(),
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
            .unwrap();
        let registry = chain
            .app
            .instantiate_contract(
                registry_code,
                deployer.clone(),
                &registry::InstantiateMsg {
                    curation: curation.to_string(),
                    timelock_secs: TIMELOCK,
                    min_timelock_secs: MIN_TIMELOCK,
                    max_settlement_window_secs: MAX_WINDOW,
                    tab_contracts: vec![],
                    migrate_delay_secs: MIGRATE_DELAY,
                },
                &[],
                "tab-registry",
                None,
            )
            .unwrap();
        let bond = chain
            .app
            .instantiate_contract(
                bond_code,
                deployer.clone(),
                &InstantiateMsg {
                    registry: registry.to_string(),
                    notice_secs: NOTICE,
                    credit_grace_secs: CREDIT_GRACE,
                },
                &[],
                "tab-bond",
                Some(deployer.to_string()),
            )
            .unwrap();
        let vault = chain
            .app
            .instantiate_contract(
                vault_code,
                deployer,
                &cosmwasm_std::Empty {},
                &[],
                "mock-vault",
                Some(registry.to_string()),
            )
            .unwrap();

        let owner = chain.people.level_two.clone();
        let other_owner = chain.people.level_two_b.clone();
        let operator = chain.account("operator-bot");
        let stranger = chain.account("stranger");
        let collector = chain.account("collector");
        for (who, service_id, denoms) in [
            (&owner, SERVICE, vec![UMEC, USDT]),
            (&other_owner, OTHER, vec![UMEC]),
        ] {
            chain
                .app
                .execute_contract(
                    who.clone(),
                    registry.clone(),
                    &registry::ExecuteMsg::RegisterService {
                        service_id: service_id.to_string(),
                        operator: operator.to_string(),
                        collections: denoms
                            .iter()
                            .map(|d| Collection {
                                denom: d.to_string(),
                                address: collector.to_string(),
                            })
                            .collect(),
                        prices: vec![Price {
                            tool: "search".into(),
                            denom: UMEC.into(),
                            unit_price: Uint128::new(1_000),
                        }],
                        settlement_window_secs: MAX_WINDOW,
                        dispute_window_secs: MAX_WINDOW,
                    },
                    &[],
                )
                .unwrap();
        }
        // Everyone who deposits in these tests holds some uusdt as well.
        for who in [&owner, &other_owner, &stranger] {
            chain.fund(who, 1_000_000_000, USDT);
            chain.fund(who, 1_000_000_000, UMEC);
        }
        Suite {
            chain,
            bond,
            bond_code,
            registry,
            registry_code,
            multisig_code,
            curation,
            stewards,
            vault,
            owner,
            other_owner,
            operator,
            stranger,
        }
    }

    pub fn now(&self) -> u64 {
        self.chain.app.block_info().time.seconds()
    }

    /// Executes on the bond with `funds` and checks every event against the spec.
    pub fn exec_with(
        &mut self,
        sender: &Addr,
        msg: &ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let res = self
            .chain
            .app
            .execute_contract(sender.clone(), self.bond.clone(), msg, funds)?;
        check_events(&res);
        Ok(res)
    }

    pub fn exec(&mut self, sender: &Addr, msg: &ExecuteMsg) -> anyhow::Result<AppResponse> {
        self.exec_with(sender, msg, &[])
    }

    pub fn deposit(
        &mut self,
        sender: &Addr,
        service_id: &str,
        amount: u128,
        denom: &str,
    ) -> anyhow::Result<AppResponse> {
        self.exec_with(
            sender,
            &ExecuteMsg::Deposit {
                service_id: service_id.to_string(),
            },
            &coins(amount, denom),
        )
    }

    pub fn request(
        &mut self,
        sender: &Addr,
        service_id: &str,
        denom: &str,
        amount: u128,
    ) -> anyhow::Result<AppResponse> {
        self.exec(
            sender,
            &ExecuteMsg::RequestWithdraw {
                service_id: service_id.to_string(),
                denom: denom.to_string(),
                amount: Uint128::new(amount),
            },
        )
    }

    pub fn cancel(
        &mut self,
        sender: &Addr,
        service_id: &str,
        denom: &str,
    ) -> anyhow::Result<AppResponse> {
        self.exec(
            sender,
            &ExecuteMsg::CancelWithdraw {
                service_id: service_id.to_string(),
                denom: denom.to_string(),
            },
        )
    }

    pub fn withdraw(
        &mut self,
        sender: &Addr,
        service_id: &str,
        denom: &str,
    ) -> anyhow::Result<AppResponse> {
        self.exec(
            sender,
            &ExecuteMsg::Withdraw {
                service_id: service_id.to_string(),
                denom: denom.to_string(),
            },
        )
    }

    pub fn take_msg(service_id: &str, denom: &str, amount: u128, to: &str) -> ExecuteMsg {
        ExecuteMsg::Take {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
            amount: Uint128::new(amount),
            to: to.to_string(),
        }
    }

    /// Asks the mock vault to call `take` on the bond.
    pub fn vault_take(
        &mut self,
        service_id: &str,
        denom: &str,
        amount: u128,
        to: &str,
    ) -> anyhow::Result<AppResponse> {
        let anyone = self.stranger.clone();
        let res = self.chain.app.execute_contract(
            anyone,
            self.vault.clone(),
            &mock_vault::ExecuteMsg::Take {
                bond: self.bond.to_string(),
                service_id: service_id.to_string(),
                denom: denom.to_string(),
                amount: Uint128::new(amount),
                to: to.to_string(),
            },
            &[],
        )?;
        check_events(&res);
        Ok(res)
    }

    pub fn set_required(&mut self, service_id: &str, denom: &str, required: u128) {
        let anyone = self.stranger.clone();
        self.chain
            .app
            .execute_contract(
                anyone,
                self.vault.clone(),
                &mock_vault::ExecuteMsg::SetRequired {
                    service_id: service_id.to_string(),
                    denom: denom.to_string(),
                    required: Uint128::new(required),
                },
                &[],
            )
            .unwrap();
    }

    pub fn set_vault_failing(&mut self, failing: bool) {
        let anyone = self.stranger.clone();
        self.chain
            .app
            .execute_contract(
                anyone,
                self.vault.clone(),
                &mock_vault::ExecuteMsg::SetFailing { failing },
                &[],
            )
            .unwrap();
    }

    /// Sends `msg` to the bond from curation through a real 2-of-3 proposal.
    pub fn curate(&mut self, msg: &ExecuteMsg) -> anyhow::Result<AppResponse> {
        let bond = self.bond.clone();
        self.curate_on(&bond, msg)
    }

    /// Sends `msg` to `contract` from curation through a real 2-of-3 proposal.
    pub fn curate_on<M: serde::Serialize>(
        &mut self,
        contract: &Addr,
        msg: &M,
    ) -> anyhow::Result<AppResponse> {
        let wasm = CosmosMsg::Wasm(WasmMsg::Execute {
            contract_addr: contract.to_string(),
            msg: to_json_binary(msg)?,
            funds: vec![],
        });
        let res = self.chain.app.execute_contract(
            self.stewards[0].clone(),
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Propose {
                title: "bond".into(),
                description: "curation".into(),
                msgs: vec![wasm],
                latest: None,
            },
            &[],
        )?;
        let proposal_id: u64 = res
            .events
            .iter()
            .filter(|e| e.ty == "wasm")
            .flat_map(|e| e.attributes.iter())
            .find(|a| a.key == "proposal_id")
            .expect("proposal id")
            .value
            .parse()?;
        self.chain.app.execute_contract(
            self.stewards[1].clone(),
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Vote {
                proposal_id,
                vote: cw3::Vote::Yes,
            },
            &[],
        )?;
        let res = self.chain.app.execute_contract(
            self.stewards[2].clone(),
            self.curation.clone(),
            &cw3_fixed_multisig::msg::ExecuteMsg::Execute { proposal_id },
            &[],
        )?;
        check_events(&res);
        Ok(res)
    }

    /// Proposes the mock vault through curation and returns the proposal event's response.
    pub fn propose_vault(&mut self) -> anyhow::Result<AppResponse> {
        let vault = self.vault.to_string();
        self.curate(&ExecuteMsg::ProposeVault { vault })
    }

    pub fn accept_vault(&mut self) -> anyhow::Result<AppResponse> {
        let anyone = self.stranger.clone();
        self.exec(&anyone, &ExecuteMsg::AcceptVault {})
    }

    /// Sets the mock vault: proposal through curation, the delay, acceptance.
    pub fn install_vault(&mut self) -> AppResponse {
        self.propose_vault().unwrap();
        self.chain.advance(VAULT_DELAY);
        self.accept_vault().unwrap()
    }

    pub fn query<T: serde::de::DeserializeOwned>(
        &self,
        msg: &QueryMsg,
    ) -> cosmwasm_std::StdResult<T> {
        self.chain.app.wrap().query_wasm_smart(&self.bond, msg)
    }

    pub fn config(&self) -> ConfigResponse {
        self.query(&QueryMsg::Config {}).unwrap()
    }

    pub fn free(&self, service_id: &str, denom: &str) -> u128 {
        self.query::<FreeResponse>(&QueryMsg::Free {
            service_id: service_id.to_string(),
            denom: denom.to_string(),
        })
        .unwrap()
        .free
        .u128()
    }

    pub fn ledger(&self, service_id: &str) -> LedgerResponse {
        self.query(&QueryMsg::Ledger {
            service_id: service_id.to_string(),
        })
        .unwrap()
    }

    /// Checks that the bond's bank balance in each denom equals the sum over
    /// every position of `staked - withdrawn - taken`, which is `free + pending`.
    pub fn assert_balances_match_ledgers(&self) {
        for denom in [UMEC, USDT] {
            let mut sum = 0u128;
            for service_id in [SERVICE, OTHER] {
                for p in self.ledger(service_id).positions {
                    if p.denom == denom {
                        assert_eq!(
                            p.staked.u128() - p.withdrawn.u128() - p.taken.u128(),
                            p.free.u128() + p.pending.u128()
                        );
                        sum += p.free.u128() + p.pending.u128();
                    }
                }
            }
            assert_eq!(self.chain.balance(&self.bond, denom), sum, "{denom}");
        }
    }
}

pub fn one(amount: u128, denom: &str) -> Vec<Coin> {
    vec![coin(amount, denom)]
}
