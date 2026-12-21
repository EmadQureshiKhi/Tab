//! Golden files other implementations must match, rebuilt here and compared
//! with the tracked copies so code and files cannot drift apart:
//!
//! - `golden/claims.json`: claim bytes, digests and RFC 6979 signatures from
//!   fixed test keys, agent addresses from public keys, and split hashes.
//! - `../../EVENTS.md`: the event reference, generated from `events::SPEC`.
//!
//! To regenerate after an intended change:
//!
//! ```text
//! TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types --test golden
//! ```

use std::path::{Path, PathBuf};

use cosmwasm_std::{Api, Binary, HexBinary, Uint128};
use cw_multi_test::MockApiBech32;
use k256::ecdsa::signature::hazmat::PrehashSigner;
use k256::ecdsa::{Signature, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tab_types::claim::{
    add_agent_bytes, add_agent_digest, claim_bytes, claim_digest, request_hash,
    secp256k1_canonical_address, Claim,
};
use tab_types::events::events_markdown;
use tab_types::rounds::{split_bytes, split_hash};

/// Round id, split version and lines `(address, amount, note hash)`.
type SplitCase<'a> = (u64, u32, Vec<(&'a str, Uint128, &'a HexBinary)>);

const AGENT_KEY_SEED: &str = "tab-on-me golden claim key v1";
const DELEGATE_KEY_SEED: &str = "tab-on-me golden delegate key v1";

fn hex(bytes: &[u8]) -> String {
    HexBinary::from(bytes).to_hex()
}

/// A test key: the private key is SHA-256 of a public ASCII seed. Never a real key.
fn key(seed: &str) -> SigningKey {
    SigningKey::from_slice(&Sha256::digest(seed.as_bytes())).expect("valid scalar")
}

fn address(api: &MockApiBech32, pubkey: &[u8]) -> String {
    let canonical = secp256k1_canonical_address(pubkey).expect("compressed key");
    api.addr_humanize(&canonical)
        .expect("humanize")
        .into_string()
}

fn key_json(api: &MockApiBech32, seed: &str) -> Value {
    let k = key(seed);
    let pubkey = k.verifying_key().to_sec1_bytes();
    json!({
        "seed": seed,
        "derivation": "private key = SHA-256 of the seed's ASCII bytes",
        "private_key_hex": hex(&Sha256::digest(seed.as_bytes())),
        "public_key_hex": hex(&pubkey),
        "address": address(api, &pubkey),
    })
}

fn sign(seed: &str, digest: &[u8; 32]) -> [u8; 64] {
    let signature: Signature = key(seed).sign_prehash(digest).expect("sign");
    assert!(signature.normalize_s().is_none(), "signatures are low-S");
    signature.to_bytes().into()
}

fn claim_cases(api: &MockApiBech32) -> Vec<(&'static str, &'static str, Claim)> {
    let agent = address(api, &key(AGENT_KEY_SEED).verifying_key().to_sec1_bytes());
    let book_testnet = api.addr_make("tab-book testnet").into_string();
    let book_mainnet = api.addr_make("tab-book mainnet").into_string();
    let base = Claim {
        chain_id: "mechain_400-1".into(),
        book: book_testnet,
        service_id: "tab.demo.a".into(),
        agent,
        denom: "umec".into(),
        tool: "verify".into(),
        units: 1,
        unit_price: Uint128::new(100_000),
        issued_at: 1_797_120_000,
        nonce: 1,
        request_hash: None,
    };
    vec![
        ("one call on testnet", AGENT_KEY_SEED, base.clone()),
        (
            "many units at a large price",
            AGENT_KEY_SEED,
            Claim {
                units: 1_000_000,
                unit_price: Uint128::new(12_345_678_901_234_567_890),
                nonce: 9_007_199_254_740_991,
                ..base.clone()
            },
        ),
        (
            "mainnet, another denom and tool",
            AGENT_KEY_SEED,
            Claim {
                chain_id: "me-chain".into(),
                book: book_mainnet,
                service_id: "svc-x.y_z".into(),
                denom: "uusdt".into(),
                tool: "summarise.v2".into(),
                units: 12,
                unit_price: Uint128::new(250),
                issued_at: 1_797_200_000,
                nonce: 1_797_200_000_123,
                ..base.clone()
            },
        ),
        (
            "largest numbers the types allow",
            AGENT_KEY_SEED,
            Claim {
                units: u64::MAX,
                unit_price: Uint128::MAX,
                issued_at: u64::MAX,
                nonce: u64::MAX,
                ..base.clone()
            },
        ),
        (
            "signed by a delegate key",
            DELEGATE_KEY_SEED,
            Claim { nonce: 2, ..base },
        ),
    ]
}

/// One request: method, path (with query) and body.
type Request = (&'static str, &'static str, &'static [u8]);

/// Claims bound to their request (v2), with the request each was made for.
fn request_claim_cases(api: &MockApiBech32) -> Vec<(&'static str, &'static str, Request, Claim)> {
    let base = claim_cases(api).remove(0).2;
    let bind = |claim: Claim, request: Request| Claim {
        request_hash: Some(HexBinary::from(
            request_hash(request.0, request.1, request.2).as_slice(),
        )),
        ..claim
    };
    let post: Request = (
        "POST",
        "/v1/services/tab.demo.a/tools/verify",
        br#"{"text":"hello"}"#,
    );
    let get: Request = (
        "GET",
        "/v1/services/tab.demo.a/tools/verify?q=a%20b&n=2",
        b"",
    );
    let lines: Request = (
        "POST",
        "/v1/services/tab.demo.a/tools/verify",
        b"line one\nline two\n",
    );
    vec![
        (
            "one call on testnet, bound to its POST request",
            AGENT_KEY_SEED,
            post,
            bind(
                Claim {
                    nonce: 3,
                    ..base.clone()
                },
                post,
            ),
        ),
        (
            "a GET with a query string and no body",
            AGENT_KEY_SEED,
            get,
            bind(
                Claim {
                    nonce: 4,
                    ..base.clone()
                },
                get,
            ),
        ),
        (
            "signed by a delegate key, a body with line breaks",
            DELEGATE_KEY_SEED,
            lines,
            bind(Claim { nonce: 5, ..base }, lines),
        ),
    ]
}

fn claim_json(claim: &Claim) -> Value {
    let mut fields = json!({
        "chain_id": claim.chain_id,
        "book": claim.book,
        "service_id": claim.service_id,
        "agent": claim.agent,
        "denom": claim.denom,
        "tool": claim.tool,
        "units": claim.units.to_string(),
        "unit_price": claim.unit_price.to_string(),
        "issued_at": claim.issued_at.to_string(),
        "nonce": claim.nonce.to_string(),
    });
    if let Some(hash) = &claim.request_hash {
        fields["request_hash"] = json!(hash.to_hex());
    }
    fields
}

/// Name, chain id, book address and owner DID of each add-agent vector.
fn add_agent_cases(api: &MockApiBech32) -> Vec<(&'static str, String, String, &'static str)> {
    vec![
        (
            "agent for a level-2 person on testnet",
            "mechain_400-1".into(),
            api.addr_make("tab-book testnet").into_string(),
            "2612120000001",
        ),
        (
            "the same key for another person on mainnet",
            "me-chain".into(),
            api.addr_make("tab-book mainnet").into_string(),
            "1000000000002",
        ),
    ]
}

fn render_claims() -> String {
    let api = MockApiBech32::new("me");
    let claims: Vec<Value> = claim_cases(&api)
        .into_iter()
        .map(|(name, signer, claim)| {
            let bytes = claim_bytes(&claim);
            let digest = claim_digest(&claim);
            let signature = sign(signer, &digest);
            json!({
                "name": name,
                "signer_seed": signer,
                "claim": claim_json(&claim),
                "bytes_text": String::from_utf8(bytes.clone()).expect("ASCII"),
                "bytes_hex": hex(&bytes),
                "digest_hex": hex(&digest),
                "signature_hex": hex(&signature),
                "signature_base64": Binary::from(signature.to_vec()).to_base64(),
            })
        })
        .collect();

    let request_claims: Vec<Value> = request_claim_cases(&api)
        .into_iter()
        .map(|(name, signer, (method, path, body), claim)| {
            let bytes = claim_bytes(&claim);
            let digest = claim_digest(&claim);
            let signature = sign(signer, &digest);
            json!({
                "name": name,
                "signer_seed": signer,
                "request": {
                    "method": method,
                    "path": path,
                    "body_hex": hex(body),
                    "hash_hex": hex(&request_hash(method, path, body)),
                },
                "claim": claim_json(&claim),
                "bytes_text": String::from_utf8(bytes.clone()).expect("ASCII"),
                "bytes_hex": hex(&bytes),
                "digest_hex": hex(&digest),
                "signature_hex": hex(&signature),
                "signature_base64": Binary::from(signature.to_vec()).to_base64(),
            })
        })
        .collect();

    let note_a = HexBinary::from(Sha256::digest(b"task 1: water point repair").to_vec());
    let note_b = HexBinary::from(Sha256::digest(b"task 2: clean-up crew").to_vec());
    let payee_a = api.addr_make("payee a").into_string();
    let payee_b = api.addr_make("payee b").into_string();
    let split_cases: Vec<SplitCase> = vec![
        (
            1,
            1,
            vec![
                (&payee_a, Uint128::new(150_000_000), &note_a),
                (&payee_b, Uint128::new(50_000_000), &note_b),
            ],
        ),
        (42, 3, vec![(&payee_b, Uint128::new(1), &note_b)]),
        (7, 0, vec![]),
    ];
    let splits: Vec<Value> = split_cases
        .iter()
        .map(|(round_id, version, lines)| {
            json!({
                "round_id": round_id.to_string(),
                "split_version": version.to_string(),
                "lines": lines.iter().map(|(address, amount, note)| json!({
                    "address": address,
                    "amount": amount.to_string(),
                    "note_hash": note.to_hex(),
                })).collect::<Vec<_>>(),
                "bytes_text": String::from_utf8(split_bytes(*round_id, *version, lines)).expect("ASCII"),
                "hash_hex": hex(&split_hash(*round_id, *version, lines)),
            })
        })
        .collect();

    let add_agent: Vec<Value> = add_agent_cases(&api)
        .into_iter()
        .map(|(name, chain_id, book, did)| {
            let bytes = add_agent_bytes(&chain_id, &book, did);
            let digest = add_agent_digest(&chain_id, &book, did);
            let signature = sign(AGENT_KEY_SEED, &digest);
            json!({
                "name": name,
                "signer_seed": AGENT_KEY_SEED,
                "chain_id": chain_id,
                "book": book,
                "owner_did": did,
                "bytes_text": String::from_utf8(bytes.clone()).expect("ASCII"),
                "bytes_hex": hex(&bytes),
                "digest_hex": hex(&digest),
                "signature_hex": hex(&signature),
                "signature_base64": Binary::from(signature.to_vec()).to_base64(),
            })
        })
        .collect();

    let generator =
        HexBinary::from_hex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
            .unwrap();
    let addresses = vec![
        json!({"public_key_hex": generator.to_hex(), "address": address(&api, generator.as_slice())}),
        json!({"public_key_hex": hex(&key(AGENT_KEY_SEED).verifying_key().to_sec1_bytes()), "address": address(&api, &key(AGENT_KEY_SEED).verifying_key().to_sec1_bytes())}),
        json!({"public_key_hex": hex(&key(DELEGATE_KEY_SEED).verifying_key().to_sec1_bytes()), "address": address(&api, &key(DELEGATE_KEY_SEED).verifying_key().to_sec1_bytes())}),
    ];

    let file = json!({
        "schema": "tab-types claim vectors v1",
        "generated_by": "TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types --test golden",
        "claim_format": "lines `tab-on-me/claim/v1`, chain id, tab-book address, service id, agent, denom, tool, units, unit price, issued-at seconds, nonce, joined by \\n with no trailing newline; digest = SHA-256 of the bytes; signature = 64-byte compact secp256k1 (r then s, low-S, RFC 6979 deterministic) over the digest",
        "address_format": "bech32 with prefix `me` of RIPEMD-160(SHA-256(33-byte compressed public key))",
        "add_agent_format": "lines `tab-on-me/add-agent/v1`, chain id, tab-book address, owner DID, joined by \\n with no trailing newline; digest = SHA-256 of the bytes; signature = 64-byte compact secp256k1 by the agent key over the digest, as for claims",
        "request_claim_format": "a claim bound to its request: the claim lines with the first one `tab-on-me/claim/v2` and a twelfth line, the request hash as 64 lowercase hex digits; request hash = SHA-256 of `tab-on-me/request/v1\\n<METHOD>\\n<path>\\n<body>`, the method in upper case, the path as sent with any query, the body raw and possibly empty; digest and signature as for claims (tab-book 0.6.0 on)",
        "split_format": "lines `tab-on-me/split/v1`, round id, split version, then `<address> <amount> <note hash hex>` per line, joined by \\n with no trailing newline; hash = SHA-256 of the bytes",
        "integers": "every integer is a decimal string",
        "test_keys": "the private keys below are derived from public seeds for these vectors only and are not secrets; never use them for funds",
        "keys": {"agent": key_json(&api, AGENT_KEY_SEED), "delegate": key_json(&api, DELEGATE_KEY_SEED)},
        "claims": claims,
        "request_claims": request_claims,
        "add_agent": add_agent,
        "addresses": addresses,
        "splits": splits,
    });
    format!("{}\n", serde_json::to_string_pretty(&file).unwrap())
}

fn compare_or_write(path: &Path, fresh: &str) {
    if std::env::var_os("TAB_TYPES_WRITE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, fresh).unwrap();
        return;
    }
    let tracked = std::fs::read_to_string(path).unwrap_or_default();
    assert!(
        tracked == fresh,
        "{} is missing or out of date; regenerate with TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types --test golden",
        path.display()
    );
}

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

#[test]
fn claim_vectors_match_the_tracked_file() {
    let fresh = render_claims();
    serde_json::from_str::<Value>(&fresh).expect("valid JSON");
    compare_or_write(&manifest_dir().join("golden").join("claims.json"), &fresh);
}

#[test]
fn every_vector_signature_verifies_on_the_cosmwasm_verifier() {
    let api = MockApiBech32::new("me");
    for (name, signer, claim) in claim_cases(&api) {
        let digest = claim_digest(&claim);
        let signature = sign(signer, &digest);
        let pubkey = key(signer).verifying_key().to_sec1_bytes();
        assert!(
            api.secp256k1_verify(&digest, &signature, &pubkey).unwrap(),
            "{name}"
        );
    }
}

#[test]
fn every_request_claim_signature_verifies_and_differs_from_v1() {
    let api = MockApiBech32::new("me");
    for (name, signer, _, claim) in request_claim_cases(&api) {
        let digest = claim_digest(&claim);
        let signature = sign(signer, &digest);
        let pubkey = key(signer).verifying_key().to_sec1_bytes();
        assert!(
            api.secp256k1_verify(&digest, &signature, &pubkey).unwrap(),
            "{name}"
        );
        let unbound = Claim {
            request_hash: None,
            ..claim
        };
        assert!(
            !api.secp256k1_verify(&claim_digest(&unbound), &signature, &pubkey)
                .unwrap(),
            "{name}"
        );
    }
}

#[test]
fn every_add_agent_vector_verifies_on_the_cosmwasm_verifier() {
    let api = MockApiBech32::new("me");
    let pubkey = key(AGENT_KEY_SEED).verifying_key().to_sec1_bytes();
    for (name, chain_id, book, did) in add_agent_cases(&api) {
        let digest = add_agent_digest(&chain_id, &book, did);
        let signature = sign(AGENT_KEY_SEED, &digest);
        assert!(
            api.secp256k1_verify(&digest, &signature, &pubkey).unwrap(),
            "{name}"
        );
    }
}

#[test]
fn events_reference_matches_the_tracked_file() {
    compare_or_write(&manifest_dir().join("../../EVENTS.md"), &events_markdown());
}
