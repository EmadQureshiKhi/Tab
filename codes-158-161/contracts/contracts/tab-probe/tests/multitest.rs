//! tab-probe on the ME harness: every execute and query, success and failure.

use cosmwasm_std::{coin, coins, Addr, Binary, Event, Uint128};
use cw_multi_test::{AppResponse, ContractWrapper, Executor};
use k256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use me_id::{Lookup, MeId};
use sha2::{Digest, Sha256};
use tab_probe::contract::{self, MAX_BENCH_RECORDS, MAX_OUTPUTS};
use tab_probe::msg::{
    DidRawOutcome, DidRawResponse, ExecuteMsg, InstantiateMsg, MigrateMsg, Output, QueryMsg,
    WhoisResponse,
};
use tab_probe::{bench, ContractError};
use tab_testing::{
    MeChain, DID_NOT_FOUND_ERROR, HOME_REGION, INVALID_ADDRESS_ERROR, MEC, OTHER_REGION, UMEC,
};

struct Probe {
    chain: MeChain,
    addr: Addr,
    code_id: u64,
    admin: Addr,
}

fn setup() -> Probe {
    let mut chain = MeChain::new();
    let code_id = chain.app.store_code(Box::new(
        ContractWrapper::new(contract::execute, contract::instantiate, contract::query)
            .with_migrate(contract::migrate),
    ));
    let admin = chain.account("deployer");
    let addr = chain
        .app
        .instantiate_contract(
            code_id,
            admin.clone(),
            &InstantiateMsg {},
            &[],
            "tab-probe",
            Some(admin.to_string()),
        )
        .unwrap();
    Probe {
        chain,
        addr,
        code_id,
        admin,
    }
}

fn attr(res: &AppResponse, key: &str) -> Option<String> {
    res.events
        .iter()
        .filter(|e| e.ty == "wasm")
        .flat_map(|e: &Event| e.attributes.iter())
        .find(|a| a.key == key)
        .map(|a| a.value.clone())
}

fn contract_err(err: anyhow::Error) -> ContractError {
    err.downcast::<ContractError>().expect("a ContractError")
}

impl Probe {
    fn exec(
        &mut self,
        sender: &Addr,
        msg: &ExecuteMsg,
        funds: &[cosmwasm_std::Coin],
    ) -> anyhow::Result<AppResponse> {
        self.chain
            .app
            .execute_contract(sender.clone(), self.addr.clone(), msg, funds)
    }

    fn whoami(&mut self, sender: &Addr) -> anyhow::Result<AppResponse> {
        self.exec(sender, &ExecuteMsg::Whoami {}, &[])
    }

    fn whois(&self, address: &str) -> cosmwasm_std::StdResult<WhoisResponse> {
        self.chain.app.wrap().query_wasm_smart(
            &self.addr,
            &QueryMsg::Whois {
                address: address.to_string(),
            },
        )
    }

    fn did_raw(&self, address: &str) -> DidRawResponse {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(
                &self.addr,
                &QueryMsg::DidRaw {
                    address: address.to_string(),
                },
            )
            .unwrap()
    }
}

// ------------------------------------------------------------------ instantiate and migrate

#[test]
fn instantiate_records_the_version_and_refuses_funds() {
    let mut p = setup();
    let info = cw2::query_contract_info(&p.chain.app.wrap(), &p.addr).unwrap();
    assert_eq!(
        (info.contract.as_str(), info.version.as_str()),
        ("tab-probe", env!("CARGO_PKG_VERSION"))
    );

    let rich = p.chain.people.level_two.clone();
    let err = p
        .chain
        .app
        .instantiate_contract(
            p.code_id,
            rich,
            &InstantiateMsg {},
            &coins(1, UMEC),
            "paid",
            None,
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

#[test]
fn admin_can_migrate() {
    let mut p = setup();
    p.chain
        .app
        .migrate_contract(p.admin.clone(), p.addr.clone(), &MigrateMsg {}, p.code_id)
        .unwrap();
}

// ------------------------------------------------------------------ whoami

#[test]
fn whoami_level_two_emits_the_whole_record() {
    let mut p = setup();
    let who = p.chain.people.level_two.clone();
    let res = p.whoami(&who).unwrap();
    assert_eq!(attr(&res, "found").as_deref(), Some("true"));
    assert_eq!(attr(&res, "did").as_deref(), Some("2612120000001"));
    assert_eq!(attr(&res, "active").as_deref(), Some("true"));
    assert_eq!(attr(&res, "kyc_level").as_deref(), Some("2"));
    assert_eq!(attr(&res, "region").as_deref(), Some(HOME_REGION));
    assert_eq!(
        attr(&res, "sub_account"),
        Some(p.chain.people.sub_account.to_string())
    );
    assert_eq!(attr(&res, "main").as_deref(), Some("true"));
    assert_eq!(attr(&res, "tier").as_deref(), Some("2"));
    assert_eq!(p.chain.dids.reads_of(&who), 1, "one live read");
}

#[test]
fn whoami_tiers_for_each_identity_case() {
    let mut p = setup();
    let people = p.chain.people.clone();
    for (who, found, tier, region) in [
        (&people.level_one, "true", "1", Some(HOME_REGION)),
        (&people.inactive, "true", "0", Some(HOME_REGION)),
        (&people.wrong_region, "true", "2", Some(OTHER_REGION)),
        (&people.no_id, "false", "0", None),
        (&people.sub_account, "false", "0", None),
    ] {
        let res = p.whoami(who).unwrap();
        assert_eq!(attr(&res, "found").as_deref(), Some(found), "{who}");
        assert_eq!(attr(&res, "tier").as_deref(), Some(tier), "{who}");
        assert_eq!(attr(&res, "region").as_deref(), region, "{who}");
    }
    let res = p.whoami(&people.inactive).unwrap();
    assert_eq!(attr(&res, "active").as_deref(), Some("false"));
}

#[test]
fn whoami_aborts_on_a_non_111_error() {
    let mut p = setup();
    let who = p.chain.people.query_error.clone();
    let err = contract_err(p.whoami(&who).unwrap_err());
    assert_eq!(
        err,
        ContractError::MeId(me_id::MeIdError::MeIdQueryFailed {
            reason: INVALID_ADDRESS_ERROR.to_string()
        })
    );
}

#[test]
fn whoami_reads_live_each_time() {
    let mut p = setup();
    let who = p.chain.people.level_one.clone();
    assert_eq!(attr(&p.whoami(&who).unwrap(), "tier").as_deref(), Some("1"));
    p.chain.dids.set_level(&who, 2);
    assert_eq!(attr(&p.whoami(&who).unwrap(), "tier").as_deref(), Some("2"));
    p.chain.dids.deactivate(&who);
    assert_eq!(attr(&p.whoami(&who).unwrap(), "tier").as_deref(), Some("0"));
}

#[test]
fn whoami_unknown_kyc_name_aborts() {
    let mut p = setup();
    let who = p.chain.account("future-level");
    p.chain.dids.found(
        &who,
        tab_testing::DidRecord::active("77", 2, HOME_REGION).with_kyc_name("KYC_LEVEL_SIX"),
    );
    let err = contract_err(p.whoami(&who).unwrap_err());
    assert!(
        matches!(
            err,
            ContractError::MeId(me_id::MeIdError::MalformedResponse { .. })
        ),
        "{err}"
    );
}

/// H1: wasmd 0.43 fails a transaction on an empty attribute value, so
/// `whoami` writes `none` for an empty sub-account or region.
#[test]
fn h1_whoami_writes_none_for_empty_values() {
    let mut p = setup();
    let level_one = p.chain.people.level_one.clone();
    let res = p.whoami(&level_one).unwrap();
    assert_eq!(attr(&res, "sub_account").as_deref(), Some("none"));
    let no_region = p.chain.account("no-region");
    p.chain
        .dids
        .found(&no_region, tab_testing::DidRecord::active("78", 2, ""));
    let res = p.whoami(&no_region).unwrap();
    assert_eq!(attr(&res, "region").as_deref(), Some("none"));
    assert_eq!(attr(&res, "tier").as_deref(), Some("2"));
}

#[test]
fn whoami_refuses_funds() {
    let mut p = setup();
    let who = p.chain.people.level_two.clone();
    let err = contract_err(
        p.exec(&who, &ExecuteMsg::Whoami {}, &coins(1, UMEC))
            .unwrap_err(),
    );
    assert!(matches!(err, ContractError::Payment(_)));
}

// ------------------------------------------------------------------ whois and did_raw

#[test]
fn whois_returns_the_parsed_lookup() {
    let p = setup();
    let who = p.chain.people.level_two.to_string();
    let res = p.whois(&who).unwrap();
    assert_eq!(res.tier, 2);
    assert_eq!(
        res.lookup,
        Lookup::Found(MeId {
            did: "2612120000001".into(),
            address: who.clone(),
            active: true,
            kyc_level: 2,
            region_id: HOME_REGION.into(),
            sub_account: p.chain.people.sub_account.to_string(),
        })
    );
    let none = p.whois(p.chain.people.no_id.as_str()).unwrap();
    assert_eq!((none.lookup, none.tier), (Lookup::NotFound, 0));
    let level_one = p.whois(p.chain.people.level_one.as_str()).unwrap();
    assert_eq!(level_one.tier, 1);
}

#[test]
fn whois_fails_on_invalid_addresses_and_query_errors() {
    let p = setup();
    let err = p.whois("me1invalid").unwrap_err().to_string();
    assert!(err.contains("Invalid input"), "{err}");
    let upper = p.chain.people.level_two.as_str().to_uppercase();
    assert!(
        p.whois(&upper).is_err(),
        "non-normalised addresses are refused"
    );
    let err = p
        .whois(p.chain.people.query_error.as_str())
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("ME ID query failed: codespace: undefined, code: 1"),
        "{err}"
    );
}

#[test]
fn did_raw_returns_the_document_verbatim() {
    let p = setup();
    let who = p.chain.people.level_one.to_string();
    let res = p.did_raw(&who);
    assert_eq!(res.outcome, DidRawOutcome::Ok);
    assert_eq!(
        res.text,
        format!(
            r#"{{"info":{{"did":"2612120000003","address":"{who}","pubkey":"","status":"DID_STATUS_ACTIVE","regionId":"ken","kycLevel":"KYC_LEVEL_ONE","sub_account":""}}}}"#
        )
    );
    assert_eq!(res.raw, Some(Binary::from(res.text.as_bytes())));
}

#[test]
fn did_raw_returns_error_texts_verbatim_without_validating() {
    let p = setup();
    for (address, text) in [
        (p.chain.people.no_id.to_string(), DID_NOT_FOUND_ERROR),
        (p.chain.account("fresh").to_string(), DID_NOT_FOUND_ERROR),
        ("me1invalid".to_string(), INVALID_ADDRESS_ERROR),
        (String::new(), INVALID_ADDRESS_ERROR),
    ] {
        let res = p.did_raw(&address);
        assert_eq!(
            (res.outcome, res.text.as_str(), res.raw),
            (DidRawOutcome::Error, text, None),
            "{address:?}"
        );
    }
}

// ------------------------------------------------------------------ verify_sig

fn signed(message: &[u8]) -> (Binary, Binary, Binary) {
    let key = SigningKey::from_slice(&Sha256::digest(b"probe test key")).unwrap();
    let digest = Sha256::digest(message);
    let signature: Signature = key.sign_prehash(&digest).unwrap();
    let pubkey = key.verifying_key().to_sec1_bytes();
    (
        Binary::from(pubkey.to_vec()),
        Binary::from(digest.to_vec()),
        Binary::from(signature.to_bytes().to_vec()),
    )
}

#[test]
fn verify_sig_accepts_a_valid_signature() {
    let mut p = setup();
    let (pubkey, digest, signature) = signed(b"tab-on-me/claim/v1");
    assert_eq!(pubkey.len(), 33);
    let who = p.chain.people.no_id.clone();
    let res = p
        .exec(
            &who,
            &ExecuteMsg::VerifySig {
                pubkey,
                digest,
                signature,
            },
            &[],
        )
        .unwrap();
    assert_eq!(attr(&res, "valid").as_deref(), Some("true"));
}

#[test]
fn verify_sig_refuses_a_wrong_digest_or_key() {
    let mut p = setup();
    let (pubkey, _, signature) = signed(b"one message");
    let (other_key, other_digest, _) = signed(b"another message");
    let who = p.chain.people.no_id.clone();
    let err = p
        .exec(
            &who,
            &ExecuteMsg::VerifySig {
                pubkey,
                digest: other_digest.clone(),
                signature: signature.clone(),
            },
            &[],
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::InvalidSignature);

    let wrong_key = SigningKey::from_slice(&Sha256::digest(b"someone else")).unwrap();
    let wrong_pub = Binary::from(wrong_key.verifying_key().to_sec1_bytes().to_vec());
    let (_, digest, signature) = signed(b"x");
    let err = p
        .exec(
            &who,
            &ExecuteMsg::VerifySig {
                pubkey: wrong_pub,
                digest,
                signature,
            },
            &[],
        )
        .unwrap_err();
    assert_eq!(contract_err(err), ContractError::InvalidSignature);
    let _ = other_key;
}

#[test]
fn verify_sig_refuses_malformed_inputs() {
    let mut p = setup();
    let (pubkey, digest, signature) = signed(b"m");
    let who = p.chain.people.no_id.clone();
    for (pk, dg, sg) in [
        (
            Binary::from(vec![2u8; 10]),
            digest.clone(),
            signature.clone(),
        ),
        (
            pubkey.clone(),
            Binary::from(vec![0u8; 31]),
            signature.clone(),
        ),
        (pubkey.clone(), digest.clone(), Binary::from(vec![0u8; 65])),
    ] {
        let err = p
            .exec(
                &who,
                &ExecuteMsg::VerifySig {
                    pubkey: pk,
                    digest: dg,
                    signature: sg,
                },
                &[],
            )
            .unwrap_err();
        assert!(matches!(contract_err(err), ContractError::Verification(_)));
    }
    let err = p
        .exec(
            &who,
            &ExecuteMsg::VerifySig {
                pubkey,
                digest,
                signature,
            },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

// ------------------------------------------------------------------ multi_send

fn outputs(p: &Probe, n: usize, each: u128) -> Vec<Output> {
    (0..n)
        .map(|i| Output {
            address: p.chain.account(&format!("payee-{i}")).to_string(),
            amount: Uint128::new(each),
        })
        .collect()
}

#[test]
fn multi_send_pays_n_outputs_in_one_message() {
    for n in [1usize, 10, 100, MAX_OUTPUTS] {
        let mut p = setup();
        let payer = p.chain.people.level_two.clone();
        let outs = outputs(&p, n, 1_000);
        let total = 1_000 * n as u128;
        let before = p.chain.balance(&payer, UMEC);
        let res = p
            .exec(
                &payer,
                &ExecuteMsg::MultiSend {
                    outputs: outs.clone(),
                },
                &coins(total, UMEC),
            )
            .unwrap();
        assert_eq!(attr(&res, "outputs"), Some(n.to_string()));
        assert_eq!(attr(&res, "messages").as_deref(), Some("1"));
        for o in &outs {
            assert_eq!(p.chain.balance(&Addr::unchecked(&o.address), UMEC), 1_000);
        }
        assert_eq!(p.chain.balance(&payer, UMEC), before - total);
        assert_eq!(
            p.chain.balance(&p.addr, UMEC),
            0,
            "nothing stays in the probe"
        );
    }
}

#[test]
fn multi_send_merges_duplicates_and_drops_zeros() {
    let mut p = setup();
    let payer = p.chain.people.level_two.clone();
    let a = p.chain.account("a").to_string();
    let b = p.chain.account("b").to_string();
    let outs = vec![
        Output {
            address: a.clone(),
            amount: Uint128::new(5),
        },
        Output {
            address: b.clone(),
            amount: Uint128::zero(),
        },
        Output {
            address: a.clone(),
            amount: Uint128::new(7),
        },
    ];
    let res = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: outs },
            &coins(12, UMEC),
        )
        .unwrap();
    assert_eq!(attr(&res, "requested").as_deref(), Some("3"));
    assert_eq!(attr(&res, "outputs").as_deref(), Some("1"));
    assert_eq!(p.chain.balance(&Addr::unchecked(a), UMEC), 12);
}

#[test]
fn multi_send_failures() {
    let mut p = setup();
    let payer = p.chain.people.level_two.clone();
    let max = MAX_OUTPUTS;

    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: vec![] },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::OutputCount { got: 0, max }
    );

    let too_many = outputs(&p, max + 1, 1);
    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: too_many },
            &coins(max as u128 + 1, UMEC),
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::OutputCount { got: max + 1, max }
    );

    let two = outputs(&p, 2, 10);
    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend {
                outputs: two.clone(),
            },
            &coins(19, UMEC),
        )
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::FundsMismatch {
            outputs: Uint128::new(20),
            attached: Uint128::new(19),
            denom: UMEC.into()
        }
    );

    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend {
                outputs: two.clone(),
            },
            &[],
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));

    p.chain.fund(&payer, 100, "uusdt");
    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: two },
            &[coin(10, UMEC), coin(10, "uusdt")],
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));

    let bad = vec![Output {
        address: "me1invalid".into(),
        amount: Uint128::new(1),
    }];
    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: bad },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(
        contract_err(err),
        ContractError::MultiSend(tab_types::MultiSendError::InvalidAddress { .. })
    ));

    let overflow = vec![
        Output {
            address: p.chain.account("x").to_string(),
            amount: Uint128::MAX,
        },
        Output {
            address: p.chain.account("y").to_string(),
            amount: Uint128::one(),
        },
    ];
    let err = p
        .exec(
            &payer,
            &ExecuteMsg::MultiSend { outputs: overflow },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Std(_)));
}

// ------------------------------------------------------------------ limit_bench

#[test]
fn limit_bench_matches_an_independent_computation() {
    let mut p = setup();
    let who = p.chain.people.no_id.clone();
    let now = p.chain.app.block_info().time.seconds();
    for records in [0u32, 1, 3, 32, 128, MAX_BENCH_RECORDS] {
        let res = p
            .exec(&who, &ExecuteMsg::LimitBench { records }, &[])
            .unwrap();
        let expected = tab_limit::credit_limit(
            &bench::history(records, now),
            &bench::bonds(),
            &bench::params(now),
        )
        .unwrap();
        assert_eq!(
            attr(&res, "limit"),
            Some(expected.to_string()),
            "{records} records"
        );
        assert_eq!(attr(&res, "records"), Some(records.to_string()));
    }
    // The synthetic history reaches the growth path and stays under the ceiling.
    let full = tab_limit::credit_limit(
        &bench::history(512, now),
        &bench::bonds(),
        &bench::params(now),
    )
    .unwrap();
    assert!(
        full > Uint128::new(20_000_000) && full <= Uint128::new(200_000_000),
        "{full}"
    );
}

#[test]
fn limit_bench_refuses_513_records_and_funds() {
    let mut p = setup();
    let who = p.chain.people.no_id.clone();
    let err = p
        .exec(&who, &ExecuteMsg::LimitBench { records: 513 }, &[])
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TooManyRecords { got: 513, max: 512 }
    );
    let err = p
        .exec(
            &who,
            &ExecuteMsg::LimitBench { records: 1 },
            &coins(MEC, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}

// ------------------------------------------------------------------ limit_bench_storage

fn bench_storage(p: &mut Probe, records: u32) -> AppResponse {
    let who = p.chain.people.no_id.clone();
    p.exec(&who, &ExecuteMsg::LimitBenchStorage { records }, &[])
        .unwrap()
}

/// L4: the stored history is written once, then read back and computed on
/// every call, matching the same computation done in memory.
#[test]
fn l4_limit_bench_storage_writes_once_then_reads() {
    let mut p = setup();
    let first = bench_storage(&mut p, 128);
    assert_eq!(attr(&first, "written").as_deref(), Some("128"));
    let written_at = p.chain.app.block_info().time.seconds();
    p.chain.advance(60);
    let second = bench_storage(&mut p, 128);
    assert_eq!(attr(&second, "written").as_deref(), Some("0"));
    assert_eq!(attr(&second, "records").as_deref(), Some("128"));
    let now = p.chain.app.block_info().time.seconds();
    let expected = tab_limit::credit_limit(
        &bench::history(128, written_at),
        &bench::bonds(),
        &bench::params(now),
    )
    .unwrap();
    assert_eq!(attr(&second, "limit"), Some(expected.to_string()));

    // Growing writes only the missing records; shrinking removes the surplus.
    let grown = bench_storage(&mut p, 512);
    assert_eq!(
        (
            attr(&grown, "written").as_deref(),
            attr(&grown, "records").as_deref()
        ),
        (Some("384"), Some("512"))
    );
    let shrunk = bench_storage(&mut p, 32);
    assert_eq!(
        (
            attr(&shrunk, "written").as_deref(),
            attr(&shrunk, "records").as_deref()
        ),
        (Some("0"), Some("32"))
    );
}

#[test]
fn limit_bench_storage_refuses_513_and_funds() {
    let mut p = setup();
    let who = p.chain.people.no_id.clone();
    let err = p
        .exec(&who, &ExecuteMsg::LimitBenchStorage { records: 513 }, &[])
        .unwrap_err();
    assert_eq!(
        contract_err(err),
        ContractError::TooManyRecords { got: 513, max: 512 }
    );
    let err = p
        .exec(
            &who,
            &ExecuteMsg::LimitBenchStorage { records: 1 },
            &coins(1, UMEC),
        )
        .unwrap_err();
    assert!(matches!(contract_err(err), ContractError::Payment(_)));
}
