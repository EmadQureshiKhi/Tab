//! Shared harness: tab-book with registry, bond and vault test doubles on the
//! ME harness. The book is instantiated at the address the golden claim
//! vectors were signed for, so golden signatures verify on chain unchanged.

#![allow(dead_code)]

pub mod doubles;

use std::cell::Cell;

use cosmwasm_std::{
    coins, from_json, to_json_binary, Addr, Api, Binary, Coin, Empty, Event, Storage, Uint128,
};
use cw_multi_test::{
    AddressGenerator, AppBuilder, AppResponse, ContractWrapper, Executor, MockAddressGenerator,
    WasmKeeper,
};
use k256::ecdsa::signature::hazmat::PrehashSigner;
use k256::ecdsa::{Signature, SigningKey};
use sha2::{Digest, Sha256};
use tab_book::contract;
use tab_book::state::{DELIVERIES, ESCROW, TABS};
use tab_book::ContractError;
use tab_limit::CreditTerms;
use tab_testing::{
    genesis_block, CheckedWasm, DidStargate, DidTable, MeApi, MeApp, MeBank, MeChain, MeMsgModule,
    CHAIN_ID, MEC, STARTING_MEC, UMEC,
};
use tab_types::book::{
    AgentCap, AgentResponse, CreditLimitResponse, DeliveriesResponse, Delivery, DeliveryItem,
    DenomCredit, DisputeResponse, DueResponse, ExecuteMsg, HeadroomResponse, HistoryResponse,
    InstantiateMsg, OwnerResponse, QueryMsg, RecordDeliveriesResult, SettleResult, TabInfo,
    TabResponse,
};
use tab_types::claim::{add_agent_digest, claim_digest, secp256k1_canonical_address, Claim};
use tab_types::events;
use tab_types::registry::{CollectionInfo, ServiceInfo, ServiceTier};
use tab_types::MeMsg;

use doubles::{BondControl, RegistryControl, RegistryInit, VaultInit, VaultQuery};

pub const SERVICE: &str = "tab.demo.a";
pub const SERVICE_B: &str = "tab.demo.b";
pub const TOOL: &str = "verify";
pub const PRICE: u128 = 100_000;
/// Testnet terms: 0.2 MEC baseline, 2 MEC ceiling.
pub const BASELINE: u128 = 20_000_000;
pub const CEILING: u128 = 200_000_000;
/// Least free Bond for a settlement to count as bonded: a quarter of the
/// ceiling, the production rule.
pub const MIN_BOND: u128 = CEILING / 4;
pub const SETTLEMENT_WINDOW: u64 = 300;
pub const DISPUTE_WINDOW: u64 = 240;
pub const RESPONSE_WINDOW: u64 = 120;
pub const ESCALATION_WINDOW: u64 = 120;
pub const RULING_WINDOW: u64 = 300;
pub const RAMP_SECS: u64 = 1_800;
pub const FEE_BPS: u16 = 50;
/// The cover pool's share of each fee, as in production.
pub const COVER_SHARE_BPS: u16 = 5_000;
/// How long a lost dispute takes the cap exemption away: the testnet value.
pub const LOST_DISPUTE_COOLDOWN: u64 = 600;

/// The part of a protocol fee the treasury receives: the fee less the cover
/// pool's share, which is rounded down.
pub fn treasury_part(fee: u128) -> u128 {
    fee - fee * u128::from(COVER_SHARE_BPS) / 10_000
}
pub const CLAIM_MAX_AGE: u64 = 300;
pub const YEAR: u64 = 365 * 86_400;
/// Free Bond of the default service: 10 MEC.
pub const BOND: u128 = 10 * MEC;
/// The second denom (USDT on mainnet), for tests across denoms.
pub const UUSDT: &str = "uusdt";
/// Every denom the tests use.
pub const DENOMS: [&str; 2] = [UMEC, UUSDT];
/// The registry's timelock: 120 s, as on testnet.
pub const REGISTRY_TIMELOCK: u64 = 120;
/// The bond double's withdrawal notice: short, so the vault delay (141 s)
/// is just longer than the registry's timelock.
pub const BOND_NOTICE: u64 = 70;
/// How long a proposed vault waits: the bond's wait, twice its notice plus
/// one second (longer than the registry's timelock here).
pub const VAULT_DELAY: u64 = 2 * BOND_NOTICE + 1;

/// The tab-book address in `golden/claims.json`.
pub const GOLDEN_BOOK: &str = "me1tflrngnw4p7846nqgrksmuzn58gmjj69t8jyys4xng47ljglxk3ql7w59h";
pub const AGENT_SEED: &str = "tab-on-me golden claim key v1";
pub const DELEGATE_SEED: &str = "tab-on-me golden delegate key v1";
/// DIDs of the people in `tab_testing::MeChain`.
pub const DID_TWO: &str = "2612120000001";

/// The ME ID of the owner `put_service` gives a service: each service its
/// own, so every service is a distinct counterparty unless a test says otherwise.
pub fn service_owner_did(service_id: &str) -> String {
    format!("owner of {service_id}")
}
pub const DID_TWO_B: &str = "2612120000002";
pub const DID_ONE: &str = "2612120000003";

/// Gives the first book instance the golden address; everything else as on chain.
struct BookAddress {
    book_code: u64,
    used: Cell<bool>,
}

impl AddressGenerator for BookAddress {
    fn contract_address(
        &self,
        api: &dyn Api,
        storage: &mut dyn Storage,
        code_id: u64,
        instance_id: u64,
    ) -> anyhow::Result<Addr> {
        if code_id == self.book_code && !self.used.get() {
            self.used.set(true);
            return Ok(Addr::unchecked(GOLDEN_BOOK));
        }
        MockAddressGenerator.contract_address(api, storage, code_id, instance_id)
    }
}

/// The book's code id: it is stored first.
pub const BOOK_CODE: u64 = 1;

fn build_app(dids: &DidTable, funded: &[(Addr, Vec<Coin>)]) -> MeApp {
    AppBuilder::new_custom()
        .with_bank(MeBank::new())
        .with_api(MeApi::new())
        .with_custom(MeMsgModule)
        .with_wasm(CheckedWasm(
            WasmKeeper::<MeMsg, Empty>::new().with_address_generator(BookAddress {
                book_code: BOOK_CODE,
                used: Cell::new(false),
            }),
        ))
        .with_stargate(DidStargate::new(dids.clone()))
        .with_block(genesis_block())
        .build(|router, _api, storage| {
            for (addr, amount) in funded {
                router
                    .bank
                    .init_balance(storage, addr, amount.clone())
                    .expect("initial balance");
            }
        })
}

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

/// The agent key's consent to be added for `did` on the golden book.
pub fn consent(key: &SigningKey, did: &str) -> Binary {
    let digest = add_agent_digest(CHAIN_ID, GOLDEN_BOOK, did);
    let signature: Signature = key.sign_prehash(&digest).expect("sign");
    Binary::from(signature.to_bytes().to_vec())
}

pub fn sign(key: &SigningKey, claim: &Claim) -> Binary {
    let signature: Signature = key.sign_prehash(&claim_digest(claim)).expect("sign");
    Binary::from(signature.to_bytes().to_vec())
}

/// Checks every Tab event in a response against its spec.
pub fn check_events(res: &AppResponse) {
    for event in &res.events {
        if event.ty.starts_with("wasm-tab_") {
            events::check(event).unwrap_or_else(|e| panic!("{e}"));
        }
    }
}

/// Every event of `kind` (for example `tab_settled`) in a response.
pub fn events_of<'a>(res: &'a AppResponse, kind: &str) -> Vec<&'a Event> {
    let ty = format!("wasm-{kind}");
    res.events.iter().filter(|e| e.ty == ty).collect()
}

pub fn attr<'a>(event: &'a Event, key: &str) -> &'a str {
    event
        .attributes
        .iter()
        .find(|a| a.key == key)
        .map(|a| a.value.as_str())
        .unwrap_or_else(|| panic!("{} has no {key}", event.ty))
}

/// The single event of `kind`.
pub fn one<'a>(res: &'a AppResponse, kind: &str) -> &'a Event {
    let found = events_of(res, kind);
    assert_eq!(found.len(), 1, "expected one {kind}, got {found:?}");
    found[0]
}

pub fn contract_err(err: anyhow::Error) -> ContractError {
    match err.downcast::<ContractError>() {
        Ok(e) => e,
        Err(other) => panic!("not a ContractError: {other:?}"),
    }
}

pub fn umec(amount: u128) -> Vec<Coin> {
    coins(amount, UMEC)
}

pub struct Book {
    pub chain: MeChain,
    pub book: Addr,
    pub registry: Addr,
    pub bond: Addr,
    pub vault: Addr,
    pub curation: Addr,
    pub treasury: Addr,
    pub operator: Addr,
    pub service_owner: Addr,
    pub collection: Addr,
    /// The operator of each service the harness created.
    pub operators: std::collections::BTreeMap<String, Addr>,
}

pub fn instantiate_msg(
    registry: &Addr,
    bond: &Addr,
    curation: &Addr,
    treasury: &Addr,
) -> InstantiateMsg {
    InstantiateMsg {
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
        dispute_cap_bps: 2_000,
        max_open_disputes: 16,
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
        growth_factor_bps: 5_000,
        ramp_secs: RAMP_SECS,
        min_settlement_window_secs: SETTLEMENT_WINDOW,
        min_dispute_window_secs: DISPUTE_WINDOW,
    }
}

impl Book {
    /// The book, the doubles and one curated, bonded service `tab.demo.a`
    /// pricing `verify` at 0.001 MEC.
    pub fn new() -> Self {
        Self::with(|_| {})
    }

    /// As [`Book::new`], with the instantiate message adjusted first.
    pub fn with(adjust: impl FnOnce(&mut InstantiateMsg)) -> Self {
        let mut chain = MeChain::new();
        let funded: Vec<(Addr, Vec<Coin>)> = chain
            .people
            .all()
            .into_iter()
            .map(|a| (a.clone(), coins(STARTING_MEC * MEC, UMEC)))
            .collect();
        chain.app = build_app(&chain.dids, &funded);

        let book_code = chain.app.store_code(Box::new(
            ContractWrapper::new(contract::execute, contract::instantiate, contract::query)
                .with_migrate(contract::migrate)
                .with_reply(contract::reply),
        ));
        assert_eq!(book_code, BOOK_CODE);
        let registry_code = chain.app.store_code(doubles::registry_contract());
        let bond_code = chain.app.store_code(doubles::bond_contract());
        let vault_code = chain.app.store_code(doubles::vault_contract());

        let deployer = chain.account("deployer");
        let curation = chain.account("curation");
        let registry = chain
            .app
            .instantiate_contract(
                registry_code,
                deployer.clone(),
                &RegistryInit {
                    curation: curation.to_string(),
                    timelock_secs: REGISTRY_TIMELOCK,
                },
                &[],
                "registry",
                None,
            )
            .unwrap();
        let bond = chain
            .app
            .instantiate_contract(bond_code, deployer.clone(), &Empty {}, &[], "bond", None)
            .unwrap();
        let treasury = chain.account("treasury");
        let mut msg = instantiate_msg(&registry, &bond, &curation, &treasury);
        adjust(&mut msg);
        let book = chain
            .app
            .instantiate_contract(
                book_code,
                deployer.clone(),
                &msg,
                &[],
                "tab-book",
                Some(deployer.to_string()),
            )
            .unwrap();
        assert_eq!(book.as_str(), GOLDEN_BOOK);
        let vault = chain
            .app
            .instantiate_contract(
                vault_code,
                deployer,
                &VaultInit {
                    book: book.to_string(),
                },
                &[],
                "vault",
                None,
            )
            .unwrap();

        let operator = chain.account("operator-a");
        let service_owner = chain.account("service-owner-a");
        let collection = chain.account("collection-a");
        let mut t = Book {
            chain,
            book,
            registry,
            bond,
            vault,
            curation,
            treasury,
            operator: operator.clone(),
            service_owner: service_owner.clone(),
            collection: collection.clone(),
            operators: std::collections::BTreeMap::new(),
        };
        t.operators.insert(SERVICE.to_string(), operator.clone());
        t.put_service(
            SERVICE,
            &operator,
            &service_owner,
            &collection,
            ServiceTier::Curated,
        );
        t.set_price(SERVICE, TOOL, UMEC, Some(PRICE));
        t.set_free(SERVICE, UMEC, BOND);
        t
    }

    pub fn now(&self) -> u64 {
        self.chain.app.block_info().time.seconds()
    }

    pub fn advance(&mut self, secs: u64) {
        self.chain.advance(secs);
    }

    // -------------------------------------------------------------- doubles

    pub fn put_service(
        &mut self,
        service_id: &str,
        operator: &Addr,
        owner: &Addr,
        collection: &Addr,
        tier: ServiceTier,
    ) {
        let service = ServiceInfo {
            service_id: service_id.to_string(),
            owner: owner.clone(),
            owner_did: service_owner_did(service_id),
            operator: operator.clone(),
            collections: vec![CollectionInfo {
                denom: UMEC.to_string(),
                address: collection.clone(),
            }],
            settlement_window_secs: SETTLEMENT_WINDOW,
            dispute_window_secs: DISPUTE_WINDOW,
            tier,
            paused: false,
            registered_at: self.now(),
        };
        self.control_registry(RegistryControl::Put { service });
    }

    /// Gives a service added by `add_service` another owner ME ID in the registry.
    pub fn set_service_owner_did(&mut self, service_id: &str, tier: ServiceTier, owner_did: &str) {
        let service = ServiceInfo {
            service_id: service_id.to_string(),
            owner: self.chain.account(&format!("owner {service_id}")),
            owner_did: owner_did.to_string(),
            operator: self.chain.account(&format!("operator {service_id}")),
            collections: vec![CollectionInfo {
                denom: UMEC.to_string(),
                address: self.chain.account(&format!("collection {service_id}")),
            }],
            settlement_window_secs: SETTLEMENT_WINDOW,
            dispute_window_secs: DISPUTE_WINDOW,
            tier,
            paused: false,
            registered_at: self.now(),
        };
        self.put_service_info(service);
    }

    pub fn put_service_info(&mut self, service: ServiceInfo) {
        self.control_registry(RegistryControl::Put { service });
    }

    pub fn control_registry(&mut self, msg: RegistryControl) {
        let admin = self.chain.account("test-admin");
        self.chain
            .app
            .execute_contract(admin, self.registry.clone(), &msg, &[])
            .unwrap();
    }

    pub fn set_price(&mut self, service_id: &str, tool: &str, denom: &str, price: Option<u128>) {
        self.control_registry(RegistryControl::SetPrice {
            service_id: service_id.to_string(),
            tool: tool.to_string(),
            denom: denom.to_string(),
            unit_price: price.map(Uint128::new),
        });
    }

    pub fn set_free(&mut self, service_id: &str, denom: &str, amount: u128) {
        let admin = self.chain.account("test-admin");
        self.chain
            .app
            .execute_contract(
                admin,
                self.bond.clone(),
                &BondControl::SetFree {
                    service_id: service_id.to_string(),
                    denom: denom.to_string(),
                    amount: Uint128::new(amount),
                },
                &[],
            )
            .unwrap();
    }

    /// What the bond double answers as counting toward credit beside the free
    /// Bond; `None` leaves the field out, as a bond before 0.4.0 does.
    pub fn set_credit(&mut self, service_id: &str, denom: &str, amount: Option<u128>) {
        let admin = self.chain.account("test-admin");
        self.chain
            .app
            .execute_contract(
                admin,
                self.bond.clone(),
                &BondControl::SetCredit {
                    service_id: service_id.to_string(),
                    denom: denom.to_string(),
                    amount: amount.map(Uint128::new),
                },
                &[],
            )
            .unwrap();
    }

    /// A second curated, bonded service with its own operator and collection.
    pub fn add_service(&mut self, service_id: &str, tier: ServiceTier, bond: u128) -> (Addr, Addr) {
        let operator = self.chain.account(&format!("operator {service_id}"));
        let collection = self.chain.account(&format!("collection {service_id}"));
        let owner = self.chain.account(&format!("owner {service_id}"));
        self.put_service(service_id, &operator, &owner, &collection, tier);
        self.operators
            .insert(service_id.to_string(), operator.clone());
        self.set_price(service_id, TOOL, UMEC, Some(PRICE));
        if bond > 0 {
            self.set_free(service_id, UMEC, bond);
        }
        (operator, collection)
    }

    pub fn control_bond(&mut self, msg: BondControl) {
        let admin = self.chain.account("test-admin");
        self.chain
            .app
            .execute_contract(admin, self.bond.clone(), &msg, &[])
            .unwrap();
    }

    /// Curation proposes the vault double, time passes the vault delay and
    /// anyone accepts it.
    pub fn set_vault(&mut self) {
        let curation = self.curation.clone();
        let vault = self.vault.to_string();
        self.ok(&curation, ExecuteMsg::SetVault { vault });
        self.advance(VAULT_DELAY);
        let anyone = self.chain.account("anyone");
        self.ok(&anyone, ExecuteMsg::AcceptVault {});
    }

    /// The vault double finances `did`'s tab with `service_id` through
    /// `through_seq`, paying the service the whole face newly financed (one
    /// base unit when that cannot be read, for calls that must fail).
    pub fn finance(
        &mut self,
        did: &str,
        service_id: &str,
        through_seq: u64,
    ) -> anyhow::Result<AppResponse> {
        let face = self
            .chain
            .app
            .wrap()
            .query_wasm_smart::<DueResponse>(
                &self.book,
                &QueryMsg::Due {
                    did: did.to_string(),
                    service_id: service_id.to_string(),
                    denom: UMEC.to_string(),
                    through_seq,
                },
            )
            .map(|d| d.due.u128() - d.financed.u128())
            .unwrap_or(1)
            .max(1);
        let vault = self.vault.clone();
        self.chain.fund(&vault, face, UMEC);
        self.exec(
            &vault,
            &ExecuteMsg::SetFinanced {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                through_seq,
            },
            &coins(face, UMEC),
        )
    }

    pub fn vault_received(&self, did: &str, service_id: &str, denom: &str) -> u128 {
        let got: Uint128 = self
            .chain
            .app
            .wrap()
            .query_wasm_smart(
                &self.vault,
                &VaultQuery::Received {
                    did: did.to_string(),
                    service_id: service_id.to_string(),
                    denom: denom.to_string(),
                },
            )
            .unwrap();
        got.u128()
    }

    pub fn vault_calls(&self) -> Vec<doubles::VaultCall> {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(&self.vault, &VaultQuery::Calls {})
            .unwrap()
    }

    // -------------------------------------------------------------- book

    pub fn exec(
        &mut self,
        sender: &Addr,
        msg: &ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let res = self
            .chain
            .app
            .execute_contract(sender.clone(), self.book.clone(), msg, funds)?;
        check_events(&res);
        Ok(res)
    }

    pub fn ok(&mut self, sender: &Addr, msg: ExecuteMsg) -> AppResponse {
        self.exec(sender, &msg, &[])
            .unwrap_or_else(|e| panic!("{msg:?} failed: {e:?}"))
    }

    pub fn ok_with(&mut self, sender: &Addr, msg: ExecuteMsg, funds: &[Coin]) -> AppResponse {
        self.exec(sender, &msg, funds)
            .unwrap_or_else(|e| panic!("{msg:?} failed: {e:?}"))
    }

    pub fn err(&mut self, sender: &Addr, msg: ExecuteMsg) -> ContractError {
        self.err_with(sender, msg, &[])
    }

    pub fn err_with(&mut self, sender: &Addr, msg: ExecuteMsg, funds: &[Coin]) -> ContractError {
        contract_err(
            self.exec(sender, &msg, funds)
                .expect_err("expected the message to fail"),
        )
    }

    pub fn register(&mut self, owner: &Addr) -> AppResponse {
        self.ok(owner, ExecuteMsg::RegisterOwner { guardian: None })
    }

    pub fn add_agent(&mut self, owner: &Addr, agent: &Agent, cap: u128) -> AppResponse {
        let expiry = self.now() + YEAR;
        let did: OwnerResponse = self.query(&QueryMsg::OwnerByAddress {
            address: owner.to_string(),
        });
        let signature = consent(&agent.key, &did.owner.did);
        self.ok(
            owner,
            ExecuteMsg::AddAgent {
                agent: agent.addr.to_string(),
                pubkey: agent.pubkey.clone(),
                caps: vec![AgentCap {
                    denom: UMEC.to_string(),
                    max_spend: Uint128::new(cap),
                }],
                expiry,
                label: "research bot".to_string(),
                signature,
                services: None,
            },
        )
    }

    pub fn authorise(&mut self, agent: &Agent, service_id: &str, max: u128) -> AppResponse {
        let expiry = self.now() + YEAR;
        self.ok(
            &agent.addr,
            ExecuteMsg::Authorise {
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                max: Uint128::new(max),
                expiry,
            },
        )
    }

    /// The standard person: `level_two` registered, the golden agent key with
    /// a 100 MEC cap, authorised for `tab.demo.a` up to 100 MEC.
    pub fn ready() -> (Self, Agent) {
        let mut t = Self::new();
        let owner = t.chain.people.level_two.clone();
        t.register(&owner);
        let a = agent(AGENT_SEED);
        t.add_agent(&owner, &a, 100 * MEC);
        t.authorise(&a, SERVICE, 100 * MEC);
        (t, a)
    }

    pub fn owner_two(&self) -> Addr {
        self.chain.people.level_two.clone()
    }

    pub fn claim(
        &self,
        a: &Agent,
        service_id: &str,
        units: u64,
        price: u128,
        issued_at: u64,
        nonce: u64,
    ) -> Claim {
        Claim {
            chain_id: self.chain.app.block_info().chain_id,
            book: self.book.to_string(),
            service_id: service_id.to_string(),
            agent: a.addr.to_string(),
            denom: UMEC.to_string(),
            tool: TOOL.to_string(),
            units,
            unit_price: Uint128::new(price),
            issued_at,
            nonce,
            request_hash: None,
        }
    }

    /// A signed item in `denom`, issued now.
    pub fn item_in(
        &self,
        a: &Agent,
        service_id: &str,
        denom: &str,
        units: u64,
        price: u128,
        nonce: u64,
    ) -> DeliveryItem {
        let mut claim = self.claim(a, service_id, units, price, self.now(), nonce);
        claim.denom = denom.to_string();
        item_from(&claim, sign(&a.key, &claim), None)
    }

    /// A signed item for `units` of `verify` at `price`, issued now.
    pub fn item(
        &self,
        a: &Agent,
        service_id: &str,
        units: u64,
        price: u128,
        nonce: u64,
    ) -> DeliveryItem {
        let claim = self.claim(a, service_id, units, price, self.now(), nonce);
        item_from(&claim, sign(&a.key, &claim), None)
    }

    /// Records items as `operator`.
    pub fn record_as(
        &mut self,
        operator: &Addr,
        items: Vec<DeliveryItem>,
    ) -> (AppResponse, RecordDeliveriesResult) {
        let res = self.ok(operator, ExecuteMsg::RecordDeliveries { items });
        let result: RecordDeliveriesResult =
            from_json(res.data.as_ref().expect("result data")).unwrap();
        (res, result)
    }

    /// The next nonce of `a` with `service_id`.
    pub fn next_nonce(&self, a: &Agent, service_id: &str) -> u64 {
        let res: tab_types::book::NonceResponse = self.query(&QueryMsg::Nonce {
            agent: a.addr.to_string(),
            service_id: service_id.to_string(),
        });
        res.nonce + 1
    }

    /// Records one delivery of `units` calls by `a` with `service_id` at its
    /// registry price, as that service's operator. Returns the reject code, or
    /// 0 when recorded.
    pub fn deliver(&mut self, a: &Agent, service_id: &str, units: u64) -> u16 {
        let nonce = self.next_nonce(a, service_id);
        let item = self.item(a, service_id, units, PRICE, nonce);
        let operator = self.operators[service_id].clone();
        let (_, result) = self.record_as(&operator, vec![item]);
        match result.rejected.first() {
            Some(r) => r.code,
            None => 0,
        }
    }

    /// Records one delivery that must succeed; returns its sequence number.
    pub fn deliver_ok(&mut self, a: &Agent, service_id: &str, units: u64) -> u64 {
        let nonce = self.next_nonce(a, service_id);
        let item = self.item(a, service_id, units, PRICE, nonce);
        let operator = self.operators[service_id].clone();
        let (_, result) = self.record_as(&operator, vec![item]);
        assert!(
            result.rejected.is_empty(),
            "rejected: {:?}",
            result.rejected
        );
        result.recorded[0].seq
    }

    /// Records items as the default operator.
    pub fn record(&mut self, items: Vec<DeliveryItem>) -> (AppResponse, RecordDeliveriesResult) {
        let operator = self.operator.clone();
        self.record_as(&operator, items)
    }

    /// Records one item and returns its reject code, or 0 when it was recorded.
    pub fn record_code(&mut self, item: DeliveryItem) -> u16 {
        let (_, result) = self.record(vec![item]);
        match result.rejected.first() {
            Some(r) => r.code,
            None => 0,
        }
    }

    pub fn settle(
        &mut self,
        payer: &Addr,
        did: &str,
        service_id: &str,
        through_seq: u64,
        amount: u128,
    ) -> (AppResponse, SettleResult) {
        let funds = if amount == 0 { vec![] } else { umec(amount) };
        let res = self.ok_with(
            payer,
            ExecuteMsg::Settle {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                through_seq,
            },
            &funds,
        );
        let result: SettleResult = from_json(res.data.as_ref().expect("settle data")).unwrap();
        (res, result)
    }

    pub fn query<T: serde::de::DeserializeOwned>(&self, msg: &QueryMsg) -> T {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(&self.book, msg)
            .unwrap_or_else(|e| panic!("{msg:?}: {e}"))
    }

    pub fn query_err(&self, msg: &QueryMsg) -> String {
        self.chain
            .app
            .wrap()
            .query_wasm_smart::<cosmwasm_std::Empty>(&self.book, msg)
            .expect_err("expected the query to fail")
            .to_string()
    }

    pub fn tab(&self, did: &str, service_id: &str) -> TabInfo {
        let res: TabResponse = self.query(&QueryMsg::Tab {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
        });
        res.tab
    }

    pub fn deliveries(&self, did: &str, service_id: &str) -> Vec<Delivery> {
        let mut out = vec![];
        let mut start_after = None;
        loop {
            let page: DeliveriesResponse = self.query(&QueryMsg::Deliveries {
                did: did.to_string(),
                service_id: service_id.to_string(),
                denom: UMEC.to_string(),
                start_after,
                limit: Some(100),
            });
            let done = page.deliveries.len() < 100;
            start_after = page.deliveries.last().map(|d| d.seq);
            out.extend(page.deliveries);
            if done {
                return out;
            }
        }
    }

    pub fn due(&self, did: &str, service_id: &str, through_seq: u64) -> DueResponse {
        self.query(&QueryMsg::Due {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
            through_seq,
        })
    }

    /// The stored owner record, fields the query does not show included.
    pub fn owner_record(&self, did: &str) -> tab_book::state::OwnerRecord {
        let storage = self.chain.app.contract_storage(&self.book);
        tab_book::state::OWNERS.load(&*storage, did).unwrap()
    }

    pub fn owner(&self, did: &str) -> tab_types::book::Owner {
        let res: OwnerResponse = self.query(&QueryMsg::Owner {
            did: did.to_string(),
        });
        res.owner
    }

    pub fn agent_info(&self, a: &Addr) -> tab_types::book::AgentInfo {
        let res: AgentResponse = self.query(&QueryMsg::Agent {
            agent: a.to_string(),
        });
        res.agent
    }

    pub fn headroom(&self, did: &str) -> HeadroomResponse {
        self.query(&QueryMsg::Headroom {
            did: did.to_string(),
            denom: UMEC.to_string(),
        })
    }

    pub fn credit_limit(&self, did: &str) -> CreditLimitResponse {
        self.query(&QueryMsg::CreditLimit {
            did: did.to_string(),
            denom: UMEC.to_string(),
        })
    }

    pub fn history(&self, did: &str) -> HistoryResponse {
        self.query(&QueryMsg::History {
            did: did.to_string(),
            denom: UMEC.to_string(),
            start_after: None,
            limit: Some(100),
        })
    }

    pub fn dispute(&self, did: &str, service_id: &str, seq: u64) -> tab_types::book::DisputeInfo {
        let res: DisputeResponse = self.query(&QueryMsg::Dispute {
            did: did.to_string(),
            service_id: service_id.to_string(),
            denom: UMEC.to_string(),
            seq,
        });
        res.dispute
    }

    pub fn balance(&self, who: &Addr) -> u128 {
        self.chain.balance(who, UMEC)
    }

    /// The escrow the book holds in `denom`, read from its storage.
    pub fn escrow(&self, denom: &str) -> u128 {
        let storage = self.chain.app.contract_storage(&self.book);
        ESCROW
            .may_load(&*storage, denom)
            .unwrap()
            .unwrap_or_default()
            .u128()
    }

    /// The cover pool in `denom`, as the book's query gives it.
    pub fn cover_pool(&self, denom: &str) -> u128 {
        let res: tab_types::book::CoverPoolResponse = self.query(&QueryMsg::CoverPool {
            denom: denom.to_string(),
        });
        res.amount.u128()
    }

    /// Checks the book-wide invariants over every tab, delivery,
    /// dispute, agent and authorisation in storage. Callers never lower a cap
    /// or an authorisation below what was spent, which the book allows and
    /// treats as "no more spending".
    pub fn check_invariants(&self) {
        use std::collections::BTreeMap;

        use cosmwasm_std::Order;
        use tab_book::state::{AGENTS, AGENT_SPENT, AUTHS, DISPUTES, PERSON_DISPUTES, PERSON_OPEN};
        use tab_types::book::{DeliveryState, DisputeStatus};

        // The book's bank balance equals the escrow plus the cover pool, in
        // every denom (no vault hook is held in these tests).
        for denom in DENOMS {
            assert_eq!(
                self.chain.balance(&self.book, denom),
                self.escrow(denom) + self.cover_pool(denom),
                "balance equals escrow plus the cover pool in {denom}"
            );
        }
        let storage = self.chain.app.contract_storage(&self.book);

        let mut person_open: BTreeMap<(String, String), u128> = BTreeMap::new();
        let mut person_totals: BTreeMap<(String, String), (u128, u128)> = BTreeMap::new();
        for item in TABS.range(&*storage, None, None, Order::Ascending) {
            let ((did, service_id, denom), tab) = item.unwrap();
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
                cum_total += d.amount.u128();
                assert_eq!(d.cum_total.u128(), cum_total, "running total");
                if seq > tab.settled_seq {
                    // No prepaid credit since 0.6.0: nothing unsettled was paid from it.
                    assert!(d.from_prepaid.is_zero());
                    assert_eq!(d.cum_prepaid, tab.settled_cum_prepaid);
                    if d.state == DeliveryState::Open {
                        open += d.amount.u128();
                    } else {
                        disputed += d.amount.u128();
                    }
                }
            }
            assert!(tab.prepaid.is_zero(), "no prepaid credit");
            assert_eq!(tab.cum_prepaid, tab.settled_cum_prepaid);
            assert_eq!(tab.open.u128(), open, "tab.open of {did} with {service_id}");
            assert_eq!(
                tab.disputed.u128(),
                disputed,
                "unsettled disputed value of {did} with {service_id}"
            );
            assert!(tab.open_disputes.len() <= 16);
            let totals = person_totals
                .entry((did.clone(), denom.clone()))
                .or_default();
            totals.0 += tab.cum_total.u128() - tab.settled_cum_total.u128();
            totals.1 += disputed;
            *person_open.entry((did, denom)).or_default() += open;
        }
        for item in PERSON_DISPUTES.range(&*storage, None, None, Order::Ascending) {
            let ((did, denom), totals) = item.unwrap();
            let expected = person_totals
                .remove(&(did.clone(), denom))
                .unwrap_or_default();
            assert_eq!(
                (totals.unsettled.u128(), totals.disputed.u128()),
                expected,
                "unsettled and disputed totals of {did}"
            );
        }
        assert!(
            person_totals.values().all(|v| *v == (0, 0)),
            "a tab total without person dispute totals"
        );
        for item in PERSON_OPEN.range(&*storage, None, None, Order::Ascending) {
            let ((did, denom), total) = item.unwrap();
            let expected = person_open
                .remove(&(did.clone(), denom))
                .unwrap_or_default();
            assert_eq!(total.u128(), expected, "person open total of {did}");
        }
        assert!(
            person_open.values().all(|v| *v == 0),
            "a tab total without a person total"
        );

        // The escrow is exactly the unresolved disputes.
        let mut unresolved: BTreeMap<String, u128> = BTreeMap::new();
        for item in DISPUTES.range(&*storage, None, None, Order::Ascending) {
            let ((_, _, (denom, _)), d) = item.unwrap();
            if matches!(
                d.status,
                DisputeStatus::Open | DisputeStatus::Contested | DisputeStatus::Escalated
            ) {
                *unresolved.entry(denom).or_default() += d.amount.u128();
            }
        }
        for denom in DENOMS {
            assert_eq!(
                unresolved.get(denom).copied().unwrap_or_default(),
                self.escrow(denom),
                "escrow equals unresolved disputes in {denom}"
            );
        }

        // Spending never passes a cap or an authorisation.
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
}

/// A delivery item from a claim and its signature.
pub fn item_from(claim: &Claim, signature: Binary, delegate: Option<Binary>) -> DeliveryItem {
    DeliveryItem {
        agent: claim.agent.clone(),
        service_id: claim.service_id.clone(),
        denom: claim.denom.clone(),
        tool: claim.tool.clone(),
        units: claim.units,
        expected_unit_price: claim.unit_price,
        issued_at: claim.issued_at,
        nonce: claim.nonce,
        delegate_pubkey: delegate,
        signature,
        request_hash: None,
    }
}

/// The JSON bytes of a value (for raw comparisons).
pub fn json<T: serde::Serialize>(value: &T) -> Binary {
    to_json_binary(value).unwrap()
}
