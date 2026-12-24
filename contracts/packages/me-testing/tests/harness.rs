//! Self-tests: what a contract sees through the harness must match the chain.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{
    coin, coins, to_json_binary, to_json_vec, BankMsg, Binary, Coin, ContractResult, CosmosMsg,
    CustomMsg, Deps, DepsMut, Empty, Env, MessageInfo, QueryRequest, Response, StdError, StdResult,
    SystemResult,
};
use me_testing::cw_multi_test::{AppResponse, ContractWrapper, Executor};
use me_testing::{
    DidRecord, DID_NOT_FOUND_ERROR, DID_QUERY_PATH, INVALID_ADDRESS_ERROR, MEC, UMEC,
};

// ------------------------------------------------------------------ a contract's own message type

/// ME Network's custom message, as a contract may write it for itself. Only
/// its JSON matters to the chain, so `Other` is a message ME does not know.
#[cw_serde]
enum MeMsg {
    MultiSend {
        amount: Vec<Coin>,
        output: Vec<MultiSendOutput>,
    },
    Other {
        amount: Vec<Coin>,
    },
}

#[cw_serde]
struct MultiSendOutput {
    address: String,
    amount: Vec<Coin>,
}

impl CustomMsg for MeMsg {}

type MeChain = me_testing::MeChain<MeMsg>;

// ------------------------------------------------------------------ a probe contract

#[cw_serde]
struct Empty_ {}

#[cw_serde]
enum ProbeQuery {
    /// Runs one Stargate query with raw bytes and reports what came back.
    Raw { path: String, data: Binary },
}

#[cw_serde]
struct RawAnswer {
    ok: bool,
    text: String,
}

#[cw_serde]
enum ProbeExecute {
    Send {
        msg: MeMsg,
    },
    /// Emits one attribute, in a custom event of type `ty` if given.
    Emit {
        ty: Option<String>,
        key: String,
        value: String,
    },
}

fn instantiate(_: DepsMut, _: Env, _: MessageInfo, _: Empty_) -> StdResult<Response<MeMsg>> {
    Ok(Response::new())
}

fn execute(_: DepsMut, _: Env, _: MessageInfo, msg: ProbeExecute) -> StdResult<Response<MeMsg>> {
    Ok(match msg {
        ProbeExecute::Send { msg } => Response::new().add_message(CosmosMsg::Custom(msg)),
        ProbeExecute::Emit {
            ty: None,
            key,
            value,
        } => Response::new().add_attribute(key, value),
        ProbeExecute::Emit {
            ty: Some(ty),
            key,
            value,
        } => Response::new().add_event(cosmwasm_std::Event::new(ty).add_attribute(key, value)),
    })
}

fn query(deps: Deps, _: Env, msg: ProbeQuery) -> StdResult<Binary> {
    let ProbeQuery::Raw { path, data } = msg;
    let request: QueryRequest<Empty> = QueryRequest::Stargate { path, data };
    let answer = match deps.querier.raw_query(&to_json_vec(&request)?) {
        SystemResult::Ok(ContractResult::Ok(bin)) => RawAnswer {
            ok: true,
            text: String::from_utf8(bin.to_vec())
                .map_err(|e| StdError::generic_err(e.to_string()))?,
        },
        SystemResult::Ok(ContractResult::Err(text)) => RawAnswer { ok: false, text },
        SystemResult::Err(e) => RawAnswer {
            ok: false,
            text: format!("system: {e}"),
        },
    };
    to_json_binary(&answer)
}

fn did_bytes(address: &str) -> Binary {
    let mut out = vec![0x0a, address.len() as u8];
    out.extend_from_slice(address.as_bytes());
    Binary::from(out)
}

struct Setup {
    chain: MeChain,
    probe: cosmwasm_std::Addr,
}

fn setup() -> Setup {
    let mut chain = MeChain::new();
    let code = chain
        .app
        .store_code(Box::new(ContractWrapper::new(execute, instantiate, query)));
    let admin = chain.people.level_two.clone();
    let probe = chain
        .app
        .instantiate_contract(code, admin, &Empty_ {}, &[], "probe", None)
        .unwrap();
    Setup { chain, probe }
}

impl Setup {
    fn raw(&self, path: &str, data: Binary) -> RawAnswer {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(
                &self.probe,
                &ProbeQuery::Raw {
                    path: path.to_string(),
                    data,
                },
            )
            .unwrap()
    }

    fn did(&self, address: &str) -> RawAnswer {
        self.raw(DID_QUERY_PATH, did_bytes(address))
    }
}

// ------------------------------------------------------------------ Did answers

#[test]
fn found_level_two_is_the_chain_proto_json() {
    let s = setup();
    let who = s.chain.people.level_two.to_string();
    let answer = s.did(&who);
    assert!(answer.ok);
    assert_eq!(
        answer.text,
        format!(
            r#"{{"info":{{"did":"2612120000001","address":"{who}","pubkey":"","status":"DID_STATUS_ACTIVE","regionId":"ken","kycLevel":"KYC_LEVEL_TWO","sub_account":"{}"}}}}"#,
            s.chain.people.sub_account
        )
    );
}

#[test]
fn level_one_inactive_and_wrong_region_read_as_set() {
    let s = setup();
    let p = &s.chain.people;
    assert!(s
        .did(p.level_one.as_str())
        .text
        .contains(r#""kycLevel":"KYC_LEVEL_ONE""#));
    assert!(s
        .did(p.inactive.as_str())
        .text
        .contains(r#""status":"DID_STATUS_INACTIVE""#));
    assert!(s
        .did(p.wrong_region.as_str())
        .text
        .contains(r#""regionId":"nga""#));
}

#[test]
fn unknown_and_sub_account_addresses_get_the_exact_code_111_text() {
    let s = setup();
    for who in [
        &s.chain.people.no_id,
        &s.chain.people.sub_account,
        &s.chain.account("stranger"),
    ] {
        let answer = s.did(who.as_str());
        assert_eq!(
            (answer.ok, answer.text.as_str()),
            (false, DID_NOT_FOUND_ERROR),
            "{who}"
        );
    }
    assert_eq!(DID_NOT_FOUND_ERROR, "codespace: did, code: 111");
}

#[test]
fn non_111_errors_get_their_exact_text() {
    let s = setup();
    let answer = s.did(s.chain.people.query_error.as_str());
    assert_eq!(
        (answer.ok, answer.text.as_str()),
        (false, INVALID_ADDRESS_ERROR)
    );
    assert_eq!(INVALID_ADDRESS_ERROR, "codespace: undefined, code: 1");
}

#[test]
fn invalid_addresses_and_requests_get_the_chain_text() {
    let s = setup();
    for bad in [
        "me1invalid",
        "",
        "cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq",
    ] {
        assert_eq!(s.did(bad).text, INVALID_ADDRESS_ERROR, "{bad:?}");
    }
    assert_eq!(
        s.raw(DID_QUERY_PATH, Binary::from(vec![0x12, 0x01, 0x00]))
            .text,
        INVALID_ADDRESS_ERROR
    );
}

#[test]
fn uppercase_addresses_resolve_like_on_chain() {
    let s = setup();
    let upper = s.chain.people.level_two.as_str().to_uppercase();
    let answer = s.did(&upper);
    assert!(answer.ok);
    // The record names the lowercase main address, as the chain does.
    assert!(answer.text.contains(s.chain.people.level_two.as_str()));
}

#[test]
fn other_paths_are_refused() {
    let s = setup();
    let answer = s.raw("/cosmos.bank.v1beta1.Query/AllBalances", Binary::default());
    assert!(!answer.ok);
    assert!(answer.text.contains("not allowed"), "{}", answer.text);
}

#[test]
fn table_changes_are_visible_mid_test_and_reads_are_counted() {
    let s = setup();
    let who = s.chain.people.level_one.clone();
    s.chain.dids.reset_reads();
    assert!(s.did(who.as_str()).text.contains("KYC_LEVEL_ONE"));
    s.chain.dids.set_level(&who, 2);
    assert!(s.did(who.as_str()).text.contains("KYC_LEVEL_TWO"));
    s.chain.dids.deactivate(&who);
    assert!(s.did(who.as_str()).text.contains("DID_STATUS_INACTIVE"));
    s.chain.dids.not_found(&who);
    assert_eq!(s.did(who.as_str()).text, DID_NOT_FOUND_ERROR);
    s.chain.dids.found(
        &who,
        DidRecord::active("9", 2, "phl").with_kyc_name("KYC_LEVEL_SIX"),
    );
    assert!(s.did(who.as_str()).text.contains("KYC_LEVEL_SIX"));
    assert_eq!(s.chain.dids.reads_of(&who), 5);
    assert_eq!(s.chain.dids.reads(), 5);
}

// ------------------------------------------------------------------ multi_send

fn out(address: &cosmwasm_std::Addr, amount: Vec<cosmwasm_std::Coin>) -> MultiSendOutput {
    MultiSendOutput {
        address: address.to_string(),
        amount,
    }
}

impl Setup {
    fn send(&mut self, msg: MeMsg) -> anyhow::Result<AppResponse> {
        let sender = self.chain.people.level_two.clone();
        self.chain.app.execute_contract(
            sender,
            self.probe.clone(),
            &ProbeExecute::Send { msg },
            &[],
        )
    }
}

#[test]
fn multi_send_pays_every_output_from_the_contract() {
    let mut s = setup();
    let (a, b) = (s.chain.account("a"), s.chain.account("b"));
    let probe = s.probe.clone();
    s.chain.fund(&probe, 10 * MEC, UMEC);
    s.send(MeMsg::MultiSend {
        amount: coins(3 * MEC, UMEC),
        output: vec![out(&a, coins(MEC, UMEC)), out(&b, coins(2 * MEC, UMEC))],
    })
    .unwrap();
    assert_eq!(s.chain.balance(&a, UMEC), MEC);
    assert_eq!(s.chain.balance(&b, UMEC), 2 * MEC);
    assert_eq!(s.chain.balance(&probe, UMEC), 7 * MEC);
}

/// me-hub answers `unknown variant of MeMsg` for any custom message but `multi_send`.
#[test]
fn any_other_custom_message_fails() {
    let mut s = setup();
    let err = s
        .send(MeMsg::Other {
            amount: coins(1, UMEC),
        })
        .unwrap_err();
    assert!(
        format!("{err:#}").contains("unknown variant of MeMsg"),
        "{err:#}"
    );
}

#[test]
fn multi_send_with_no_outputs_is_a_no_op() {
    let mut s = setup();
    s.send(MeMsg::MultiSend {
        amount: coins(5, UMEC),
        output: vec![],
    })
    .unwrap();
}

/// Every one of these is refused by ME Hub's bank too, but the last: it reads
/// an address in capitals and pays it.
#[test]
fn a_send_to_what_is_no_normal_address_fails_and_moves_nothing() {
    let mut s = setup();
    let (from, a) = (s.chain.people.level_two.clone(), s.chain.account("a"));
    let held = s.chain.balance(&from, UMEC);
    let bad_checksum = {
        let last = if a.as_str().ends_with('q') { "p" } else { "q" };
        format!("{}{last}", &a.as_str()[..a.as_str().len() - 1])
    };
    let mixed = a.as_str().replacen("me1", "Me1", 1);
    let capitals = a.as_str().to_uppercase();
    for (to_address, expected) in [
        (
            "",
            "invalid to address: empty address string is not allowed",
        ),
        (
            "  ",
            "invalid to address: empty address string is not allowed",
        ),
        (
            "not an address",
            "invalid to address: decoding bech32 failed",
        ),
        (
            "cosmos1qypqxpq9qcrsszg2pvxq6rs0zqg3yyc5lzv7xu",
            "invalid to address: decoding bech32 failed",
        ),
        (&bad_checksum, "invalid to address: decoding bech32 failed"),
        (&mixed, "invalid to address: decoding bech32 failed"),
        (&capitals, "invalid to address: decoding bech32 failed"),
    ] {
        let err = s
            .chain
            .app
            .execute(
                from.clone(),
                CosmosMsg::Bank(BankMsg::Send {
                    to_address: to_address.into(),
                    amount: coins(MEC, UMEC),
                }),
            )
            .expect_err(to_address);
        let text = format!("{err:#}");
        assert!(text.contains(expected), "expected {expected:?} in {text}");
    }
    assert_eq!(s.chain.balance(&from, UMEC), held);
    assert_eq!(s.chain.balance(&a, UMEC), 0);
}

#[test]
fn multi_send_failures_move_nothing() {
    let mut s = setup();
    let (a, b) = (s.chain.account("a"), s.chain.account("b"));
    let probe = s.probe.clone();
    s.chain.fund(&probe, 10, UMEC);
    s.chain.fund(&probe, 10, "uusdt");
    let cases: Vec<(MeMsg, &str)> = vec![
        (
            MeMsg::MultiSend {
                amount: coins(3, UMEC),
                output: vec![out(&a, coins(1, UMEC)), out(&b, coins(1, UMEC))],
            },
            "sum inputs != sum outputs",
        ),
        (
            MeMsg::MultiSend {
                amount: coins(1, UMEC),
                output: vec![out(&a, coins(1, UMEC)), out(&b, coins(0, UMEC))],
            },
            "invalid coins",
        ),
        (
            MeMsg::MultiSend {
                amount: coins(1, UMEC),
                output: vec![MultiSendOutput {
                    address: "me1invalid".into(),
                    amount: coins(1, UMEC),
                }],
            },
            "invalid output address",
        ),
        (
            MeMsg::MultiSend {
                amount: coins(1, UMEC),
                output: vec![MultiSendOutput {
                    address: a.as_str().to_uppercase(),
                    amount: coins(1, UMEC),
                }],
            },
            "invalid output address",
        ),
        (
            MeMsg::MultiSend {
                amount: vec![coin(1, "uusdt"), coin(1, UMEC)],
                output: vec![out(&a, vec![coin(1, "uusdt"), coin(1, UMEC)])],
            },
            "not sorted",
        ),
        (
            MeMsg::MultiSend {
                amount: vec![],
                output: vec![out(&a, vec![])],
            },
            "no coins",
        ),
        (
            MeMsg::MultiSend {
                amount: coins(2, "u"),
                output: vec![out(&a, coins(2, "u"))],
            },
            "invalid denom",
        ),
        (
            MeMsg::MultiSend {
                amount: coins(11, UMEC),
                output: vec![out(&a, coins(11, UMEC))],
            },
            "Overflow",
        ),
    ];
    for (msg, expected) in cases {
        let err = s.send(msg).unwrap_err();
        let chain_of_errors = format!("{err:#}");
        assert!(
            chain_of_errors.contains(expected),
            "expected {expected:?} in {chain_of_errors}"
        );
        assert_eq!(s.chain.balance(&probe, UMEC), 10);
        assert_eq!(s.chain.balance(&a, UMEC), 0);
        assert_eq!(s.chain.balance(&b, UMEC), 0);
    }
}

// ------------------------------------------------------------------ addresses

#[test]
fn accounts_are_20_byte_me_addresses_and_validation_is_strict() {
    use cosmwasm_std::Api;
    let chain = MeChain::new();
    let alice = chain.account("alice");
    assert!(alice.as_str().starts_with("me1"));
    assert_eq!(
        chain
            .app
            .api()
            .addr_canonicalize(alice.as_str())
            .unwrap()
            .len(),
        20
    );
    assert_eq!(
        chain.app.api().addr_validate(alice.as_str()).unwrap(),
        alice
    );
    assert!(chain
        .app
        .api()
        .addr_validate(&alice.as_str().to_uppercase())
        .is_err());
    assert!(chain.app.api().addr_validate("cosmos1abc").is_err());
}

#[test]
fn the_people_start_funded_at_genesis() {
    let mut chain = MeChain::new();
    for who in chain.people.all() {
        assert_eq!(chain.balance(who, UMEC), me_testing::STARTING_MEC * MEC);
    }
    let t0 = chain.app.block_info().time.seconds();
    chain.advance(60);
    assert_eq!(chain.app.block_info().time.seconds(), t0 + 60);
    assert_eq!(chain.app.block_info().chain_id, "mechain_400-1");
}

// ------------------------------------------------------------------ the chain rules

impl Setup {
    fn emit(&mut self, ty: Option<&str>, key: &str, value: &str) -> anyhow::Result<AppResponse> {
        let sender = self.chain.people.level_two.clone();
        let msg = ProbeExecute::Emit {
            ty: ty.map(String::from),
            key: key.into(),
            value: value.into(),
        };
        self.chain
            .app
            .execute_contract(sender, self.probe.clone(), &msg, &[])
    }
}

/// wasmd 0.43 fails a transaction whose contract emits an attribute value
/// that is empty after trimming, or a custom event type of two characters or fewer.
#[test]
fn events_are_checked_like_wasmd_0_43() {
    let mut s = setup();
    assert!(s.emit(None, "fine", "value").is_ok());
    assert!(s.emit(Some("my_event"), "fine", "value").is_ok());
    for (ty, key, value) in [
        (None, "region", ""),
        (None, "region", "   "),
        (Some("my_event"), "sub_account", ""),
        (Some("ab"), "k", "v"),
        (Some(" ab "), "k", "v"),
    ] {
        let err = s.emit(ty, key, value).unwrap_err();
        assert!(
            format!("{err:#}").contains("wasmd 0.43"),
            "{ty:?} {key} {value:?}: {err:#}"
        );
    }
}

/// The bank refuses to pay a module account, so a send or a multi_send
/// output to one fails the whole message.
#[test]
fn module_accounts_cannot_receive() {
    let mut s = setup();
    let fee_collector = cosmwasm_std::Addr::unchecked("me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2");
    let payer = s.chain.people.level_two.clone();
    assert!(s
        .chain
        .app
        .send_tokens(payer.clone(), fee_collector.clone(), &coins(1, UMEC))
        .is_err());
    let probe = s.probe.clone();
    s.chain.fund(&probe, 10, UMEC);
    let a = s.chain.account("a");
    let err = s
        .send(MeMsg::MultiSend {
            amount: coins(2, UMEC),
            output: vec![out(&a, coins(1, UMEC)), out(&fee_collector, coins(1, UMEC))],
        })
        .unwrap_err();
    assert!(
        format!("{err:#}").contains("not allowed to receive funds"),
        "{err:#}"
    );
    assert_eq!(s.chain.balance(&a, UMEC), 0, "nothing moved");
    assert_eq!(s.chain.balance(&probe, UMEC), 10);
}

/// bech32 accepts all-lowercase or all-uppercase, never mixed case.
#[test]
fn mixed_case_addresses_are_invalid() {
    let s = setup();
    let lower = s.chain.people.level_two.to_string();
    let mut mixed: Vec<char> = lower.chars().collect();
    let letter = (3..mixed.len())
        .find(|i| mixed[*i].is_ascii_lowercase())
        .expect("a letter");
    mixed[letter] = mixed[letter].to_ascii_uppercase();
    let mixed: String = mixed.into_iter().collect();
    assert_ne!(mixed, lower);
    assert_eq!(s.did(&mixed).text, INVALID_ADDRESS_ERROR);
    assert!(s.did(&lower.to_uppercase()).ok);
}

// ------------------------------------------------------------------ contracts with no custom message

/// A contract that returns a plain `Response`, on a chain that needs no type named.
mod plain {
    use super::*;

    pub fn instantiate(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
        Ok(Response::new())
    }

    /// Sends the caller's coins to `msg`, an address.
    pub fn execute(_: DepsMut, _: Env, info: MessageInfo, msg: String) -> StdResult<Response> {
        Ok(Response::new().add_message(cosmwasm_std::BankMsg::Send {
            to_address: msg,
            amount: info.funds,
        }))
    }

    pub fn query(_: Deps, _: Env, _: Empty) -> StdResult<Binary> {
        to_json_binary("hello")
    }
}

#[test]
fn a_contract_with_no_custom_message_runs_on_the_default_chain() {
    let mut chain: me_testing::MeChain = me_testing::MeChain::new();
    let code = chain.app.store_code(Box::new(ContractWrapper::new(
        plain::execute,
        plain::instantiate,
        plain::query,
    )));
    let who = chain.people.level_one.clone();
    let contract = chain
        .app
        .instantiate_contract(code, who.clone(), &Empty {}, &[], "plain", None)
        .unwrap();
    assert!(contract.as_str().starts_with("me1"));
    let friend = chain.account("friend");
    chain
        .app
        .execute_contract(who.clone(), contract.clone(), &friend, &coins(7, UMEC))
        .unwrap();
    assert_eq!(chain.balance(&friend, UMEC), 7);

    // The chain cannot read an empty custom message, and neither can this one.
    let err = chain
        .app
        .execute(who, CosmosMsg::Custom(Empty {}))
        .unwrap_err();
    assert!(
        format!("{err:#}").contains("unknown variant of MeMsg"),
        "{err:#}"
    );
}

#[test]
fn a_plain_contract_can_share_a_chain_with_one_that_sends_multi_send() {
    let mut s = setup();
    let code = s
        .chain
        .app
        .store_code(Box::new(ContractWrapper::new_with_empty(
            plain::execute,
            plain::instantiate,
            plain::query,
        )));
    let who = s.chain.people.level_two.clone();
    let plain = s
        .chain
        .app
        .instantiate_contract(code, who, &Empty {}, &[], "plain", None)
        .unwrap();
    let said: String = s
        .chain
        .app
        .wrap()
        .query_wasm_smart(&plain, &Empty {})
        .unwrap();
    assert_eq!(said, "hello");
}

#[test]
fn stargate_messages_are_not_run() {
    let mut s = setup();
    let who = s.chain.people.level_two.clone();
    let err = s
        .chain
        .app
        .execute(
            who,
            CosmosMsg::Stargate {
                type_url: "/cosmos.bank.v1beta1.MsgSend".into(),
                value: Binary::default(),
            },
        )
        .unwrap_err();
    assert!(
        format!("{err:#}").contains("no Stargate messages"),
        "{err:#}"
    );
}
