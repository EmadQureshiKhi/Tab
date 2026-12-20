//! The metering claim an agent signs for each delivery, and agent key rules.
//!
//! # Claim bytes
//!
//! Eleven lines joined by `\n`, with no trailing newline:
//!
//! ```text
//! tab-on-me/claim/v1
//! <chain id, from env.block.chain_id>
//! <tab-book contract address>
//! <service id>
//! <agent address>
//! <denom>
//! <tool>
//! <units, decimal>
//! <unit price in base units, decimal>
//! <issued-at, seconds, decimal>
//! <nonce, decimal>
//! ```
//!
//! Numbers are plain decimal with no sign, separators or leading zeros.
//! No field may contain a line break; tab-book only builds claim bytes from
//! fields it has already validated (addresses, a registered service and tool,
//! an accepted denom), so this holds by construction.
//!
//! The digest is SHA-256 of those bytes. The signature is a 64-byte compact
//! secp256k1 signature (`r` then `s`) over the digest, carried as base64
//! `Binary`. Signers produce low-S signatures; the chain's verifier also
//! accepts high-S ones, which is harmless because a delivery is identified by
//! the claim digest and a strictly rising nonce, never by signature bytes.
//!
//! The chain id and the tab-book address bind a claim to one deployment, the
//! service id and agent to one tab, the price to the registry price the agent
//! saw, and the nonce makes every claim single-use.
//!
//! # Claims bound to a request (tab-book 0.6.0 on)
//!
//! A claim may also carry `request_hash`, the 32-byte hash of the exact HTTP
//! request the agent sent. Its bytes are then twelve lines: the first line is
//! `tab-on-me/claim/v2` instead of `tab-on-me/claim/v1`, lines two to eleven
//! are as above, and the twelfth is the request hash as 64 lowercase hex
//! digits. A claim without one keeps the eleven-line v1 bytes, so every v1
//! signature stays valid.
//!
//! The request hash is SHA-256 of:
//!
//! ```text
//! tab-on-me/request/v1\n<METHOD>\n<path>\n<body>
//! ```
//!
//! `<METHOD>` is the HTTP method in upper case (`POST`), `<path>` the request
//! target as sent (it starts with `/` and keeps any `?query`; Tab's SDK and
//! gateway take it as a URL parser gives the path and query), and
//! `<body>` the raw body bytes, possibly empty, with nothing after them.
//! Neither the method nor the path can hold a line break, so the body needs no
//! framing. `request_hash` builds it. tab-book cannot see the request: it
//! verifies the signature over the v2 bytes and stores the hash with the
//! delivery; the service (the gateway) checks the hash against the request it
//! answered and refuses a mismatch before serving.
//!
//! # Adding an agent
//!
//! `add_agent` carries the agent key's signature over SHA-256 of four lines
//! joined by `\n`, with no trailing newline:
//!
//! ```text
//! tab-on-me/add-agent/v1
//! <chain id>
//! <tab-book contract address>
//! <the owner's DID>
//! ```
//!
//! So a key becomes an agent only with its holder's consent, for one person
//! on one deployment: nobody can squat someone else's key. Same signature
//! format as a claim (64-byte compact, low-S). `add_agent_bytes` and
//! `add_agent_digest` build it; `golden/claims.json` has vectors.
//!
//! # Keys
//!
//! Agent and delegate keys are plain secp256k1 keys, given as 33-byte
//! compressed public keys. An agent's address is the Cosmos one,
//! `bech32("me", RIPEMD-160(SHA-256(pubkey)))`; tab-book derives it from the
//! pubkey and refuses a mismatch. Owners are never identified by key type:
//! ME Pass wallets may use other key schemes, and `DidInfo.pubkey` must never
//! be used for anything.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{Api, CanonicalAddr, HexBinary, Uint128, VerificationError};
use ripemd::Ripemd160;
use sha2::{Digest, Sha256};
use thiserror::Error;

/// First line of every claim; a new format gets a new version line.
pub const CLAIM_DOMAIN: &str = "tab-on-me/claim/v1";
/// First line of a claim bound to a request (`request_hash` set).
pub const CLAIM_DOMAIN_V2: &str = "tab-on-me/claim/v2";
/// First line of the bytes a request hash is taken over.
pub const REQUEST_DOMAIN: &str = "tab-on-me/request/v1";
/// Length of a request hash.
pub const REQUEST_HASH_LEN: usize = 32;
/// First line of the consent an agent key signs to be added to a person.
pub const ADD_AGENT_DOMAIN: &str = "tab-on-me/add-agent/v1";
/// How far `issued_at` may be ahead of block time. Blocks lag wall-clock time
/// by a few seconds, so a fresh claim can look slightly early; more than this
/// is refused (`ClaimFromFuture`). The age limit is the book's
/// `claim_max_age_secs` (300 s).
pub const CLAIM_MAX_FUTURE_SECS: u64 = 60;
/// Length of a compact signature.
pub const SIGNATURE_LEN: usize = 64;
/// Length of a compressed secp256k1 public key.
pub const PUBKEY_LEN: usize = 33;

/// Everything an agent signs for one delivery.
#[cw_serde]
pub struct Claim {
    /// Chain id, for example `mechain_400-1`.
    pub chain_id: String,
    /// The tab-book contract address.
    pub book: String,
    /// The service that delivered.
    pub service_id: String,
    /// The agent's address.
    pub agent: String,
    /// Denom of the charge.
    pub denom: String,
    /// The tool called.
    pub tool: String,
    /// Units delivered; at least 1.
    pub units: u64,
    /// The registry price per unit the agent agreed to, in base units.
    pub unit_price: Uint128,
    /// When the agent signed, in seconds.
    pub issued_at: u64,
    /// Strictly rising per (agent, service).
    pub nonce: u64,
    /// SHA-256 of the request (see [`request_hash`]); `Some` makes the claim v2.
    #[serde(default)]
    pub request_hash: Option<HexBinary>,
}

/// The exact bytes an agent signs (hashed first).
pub fn claim_bytes(claim: &Claim) -> Vec<u8> {
    let domain = if claim.request_hash.is_some() {
        CLAIM_DOMAIN_V2
    } else {
        CLAIM_DOMAIN
    };
    let mut lines = vec![
        domain.to_string(),
        claim.chain_id.clone(),
        claim.book.clone(),
        claim.service_id.clone(),
        claim.agent.clone(),
        claim.denom.clone(),
        claim.tool.clone(),
        claim.units.to_string(),
        claim.unit_price.to_string(),
        claim.issued_at.to_string(),
        claim.nonce.to_string(),
    ];
    if let Some(hash) = &claim.request_hash {
        lines.push(hash.to_hex());
    }
    lines.join("\n").into_bytes()
}

/// SHA-256 of `tab-on-me/request/v1`, the upper-case method, the request
/// target (path and query, as sent) and the raw body, the first three each
/// followed by `\n`: what a claim's `request_hash` holds.
pub fn request_hash(method: &str, path: &str, body: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for part in [REQUEST_DOMAIN, method, path] {
        hasher.update(part.as_bytes());
        hasher.update(b"\n");
    }
    hasher.update(body);
    hasher.finalize().into()
}

/// SHA-256 of [`claim_bytes`]; also stored with each delivery as `claim_hash`.
pub fn claim_digest(claim: &Claim) -> [u8; 32] {
    Sha256::digest(claim_bytes(claim)).into()
}

/// The exact bytes an agent key signs to consent to `add_agent` (hashed first).
pub fn add_agent_bytes(chain_id: &str, book: &str, owner_did: &str) -> Vec<u8> {
    [ADD_AGENT_DOMAIN, chain_id, book, owner_did]
        .join("\n")
        .into_bytes()
}

/// SHA-256 of [`add_agent_bytes`].
pub fn add_agent_digest(chain_id: &str, book: &str, owner_did: &str) -> [u8; 32] {
    Sha256::digest(add_agent_bytes(chain_id, book, owner_did)).into()
}

/// Whether `signature` (64 bytes) by `pubkey` (33 bytes) signs `claim`.
pub fn verify_claim(
    api: &dyn Api,
    claim: &Claim,
    pubkey: &[u8],
    signature: &[u8],
) -> Result<bool, VerificationError> {
    api.secp256k1_verify(&claim_digest(claim), signature, pubkey)
}

/// A public key that cannot be an agent or delegate key.
#[derive(Error, Debug, PartialEq, Eq)]
pub enum KeyError {
    #[error("public key must be {PUBKEY_LEN} bytes (compressed secp256k1), got {0}")]
    Length(usize),
    #[error("public key must start with 0x02 or 0x03 (compressed secp256k1)")]
    Prefix,
}

/// The canonical (20-byte) address of a compressed secp256k1 key:
/// RIPEMD-160 of SHA-256 of the key. Humanize it with `deps.api.addr_humanize`.
pub fn secp256k1_canonical_address(pubkey: &[u8]) -> Result<CanonicalAddr, KeyError> {
    if pubkey.len() != PUBKEY_LEN {
        return Err(KeyError::Length(pubkey.len()));
    }
    if !matches!(pubkey[0], 0x02 | 0x03) {
        return Err(KeyError::Prefix);
    }
    let hashed = Ripemd160::digest(Sha256::digest(pubkey));
    Ok(CanonicalAddr::from(&hashed[..]))
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::MockApi;
    use cosmwasm_std::HexBinary;
    use k256::ecdsa::signature::hazmat::PrehashSigner;
    use k256::ecdsa::{Signature, SigningKey};

    use super::*;

    pub(crate) fn sample() -> Claim {
        Claim {
            chain_id: "mechain_400-1".into(),
            book: "me1book".into(),
            service_id: "tab.demo.a".into(),
            agent: "me1agent".into(),
            denom: "umec".into(),
            tool: "verify".into(),
            units: 3,
            unit_price: Uint128::new(100_000),
            issued_at: 1_797_120_000,
            nonce: 42,
            request_hash: None,
        }
    }

    #[test]
    fn bytes_are_eleven_lines_without_a_trailing_newline() {
        let text = String::from_utf8(claim_bytes(&sample())).unwrap();
        assert_eq!(
            text,
            "tab-on-me/claim/v1\nmechain_400-1\nme1book\ntab.demo.a\nme1agent\numec\nverify\n3\n100000\n1797120000\n42"
        );
        assert_eq!(text.lines().count(), 11);
        assert!(!text.ends_with('\n'));
    }

    #[test]
    fn every_field_changes_the_digest() {
        let base = claim_digest(&sample());
        let changes: Vec<fn(&mut Claim)> = vec![
            |c| c.chain_id.push('x'),
            |c| c.book.push('x'),
            |c| c.service_id.push('x'),
            |c| c.agent.push('x'),
            |c| c.denom.push('x'),
            |c| c.tool.push('x'),
            |c| c.units += 1,
            |c| c.unit_price += Uint128::one(),
            |c| c.issued_at += 1,
            |c| c.nonce += 1,
        ];
        for change in changes {
            let mut c = sample();
            change(&mut c);
            assert_ne!(claim_digest(&c), base);
        }
    }

    #[test]
    fn a_request_hash_makes_twelve_lines_under_the_v2_domain() {
        let hash = request_hash("POST", "/tools/verify?x=1", b"{\"a\":1}");
        let claim = Claim {
            request_hash: Some(HexBinary::from(hash.as_slice())),
            ..sample()
        };
        let text = String::from_utf8(claim_bytes(&claim)).unwrap();
        let v1 = String::from_utf8(claim_bytes(&sample())).unwrap();
        assert_eq!(
            text,
            format!(
                "{}\n{}",
                v1.replacen("tab-on-me/claim/v1", "tab-on-me/claim/v2", 1),
                HexBinary::from(hash.as_slice()).to_hex()
            )
        );
        assert_eq!(text.lines().count(), 12);
        assert_ne!(claim_digest(&claim), claim_digest(&sample()));
        // Every byte of the request changes the hash.
        let expected: [u8; 32] =
            Sha256::digest(b"tab-on-me/request/v1\nPOST\n/tools/verify?x=1\n{\"a\":1}").into();
        assert_eq!(hash, expected);
        for other in [
            request_hash("GET", "/tools/verify?x=1", b"{\"a\":1}"),
            request_hash("POST", "/tools/verify?x=2", b"{\"a\":1}"),
            request_hash("POST", "/tools/verify?x=1", b"{\"a\":2}"),
            request_hash("POST", "/tools/verify?x=1", b""),
        ] {
            assert_ne!(other, hash);
        }
    }

    #[test]
    fn add_agent_bytes_are_four_lines() {
        let text = String::from_utf8(add_agent_bytes("mechain_400-1", "me1book", "42")).unwrap();
        assert_eq!(text, "tab-on-me/add-agent/v1\nmechain_400-1\nme1book\n42");
        let expected: [u8; 32] = Sha256::digest(text.as_bytes()).into();
        assert_eq!(add_agent_digest("mechain_400-1", "me1book", "42"), expected);
    }

    #[test]
    fn digest_is_sha256_of_the_bytes() {
        let expected: [u8; 32] = Sha256::digest(claim_bytes(&sample())).into();
        assert_eq!(claim_digest(&sample()), expected);
    }

    #[test]
    fn verify_accepts_the_signer_and_nothing_else() {
        let api = MockApi::default();
        let key = SigningKey::from_slice(&Sha256::digest(b"claim test key")).unwrap();
        let pubkey = key.verifying_key().to_sec1_bytes();
        let signature: Signature = key.sign_prehash(&claim_digest(&sample())).unwrap();
        let sig = signature.to_bytes();
        assert!(verify_claim(&api, &sample(), &pubkey, &sig).unwrap());

        let mut other = sample();
        other.nonce += 1;
        assert!(!verify_claim(&api, &other, &pubkey, &sig).unwrap());

        let stranger = SigningKey::from_slice(&Sha256::digest(b"another key")).unwrap();
        let stranger_pub = stranger.verifying_key().to_sec1_bytes();
        assert!(!verify_claim(&api, &sample(), &stranger_pub, &sig).unwrap());

        assert!(verify_claim(&api, &sample(), &pubkey, &sig[..63]).is_err());
    }

    #[test]
    fn canonical_address_of_a_known_key() {
        // The compressed public key of private key 1 (the curve generator).
        let generator = HexBinary::from_hex(
            "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
        )
        .unwrap();
        let canonical = secp256k1_canonical_address(generator.as_slice()).unwrap();
        assert_eq!(
            HexBinary::from(canonical.as_slice()).to_hex(),
            "751e76e8199196d454941c45d1b3a323f1433bd6"
        );
    }

    #[test]
    fn refuses_malformed_keys() {
        assert_eq!(
            secp256k1_canonical_address(&[2u8; 32]),
            Err(KeyError::Length(32))
        );
        assert_eq!(
            secp256k1_canonical_address(&[4u8; 65]),
            Err(KeyError::Length(65))
        );
        assert_eq!(
            secp256k1_canonical_address(&[4u8; 33]),
            Err(KeyError::Prefix)
        );
    }
}
