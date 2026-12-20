//! Read a person's ME ID on chain from a CosmWasm contract on ME Network.
//!
//! ME Hub lets contracts run one identity query through Stargate,
//! `/metaearth.did.Query/Did`. The request is the protobuf message
//! `QueryDid { string address = 1; }` and the answer is `QueryDidResponse { DidInfo info = 1; }`.
//!
//! wasmd 0.43 hands the answer back as the proto-JSON document itself, for example
//! `{"info":{"did":"2612129581092","status":"DID_STATUS_ACTIVE","regionId":"me_earth","kycLevel":"KYC_LEVEL_TWO",...}}`,
//! so the request goes through `raw_query` and the bytes are parsed here.
//! Protobuf bytes are accepted as a fallback, only when the answer starts with `0x0a`.
//!
//! Outcomes, and why each maps where it does:
//! - an answer that parses and names the queried address is [`Lookup::Found`];
//! - an answer whose record names the queried address as its `sub_account` is
//!   [`Lookup::NotFound`]: that address is not a main address (today's chain
//!   answers code 111 for a sub-account, so this guards a future change);
//! - an error that names the codespace `did` and code 111 (the chain saying
//!   "no ME ID for this address"; wasmd writes it `codespace: did, code: 111`)
//!   is [`Lookup::NotFound`]. The pair is parsed from the text
//!   ([`error_code`]), so words around it do not matter, but the text must
//!   name exactly one codespace and one code, well formed;
//! - every other error, and every answer that cannot be read exactly, is a
//!   [`MeIdError`] that must abort the transaction: a missing or unknown
//!   status or KYC level, an empty `did` or `address`, or a record for another
//!   address. Treating an outage or a format change as "no ID" would refuse
//!   real people or skip their payouts silently.
//!
//! `DidInfo.pubkey` is deliberately not exposed.
//! On testnet, faucet-issued IDs carry the issuer's key there rather than the holder's account key,
//! so it must never be used to verify a signature or derive an address.
//!
//! A person's level can rise (level one upgraded to level two on the same DID) or fall (a suspended ID),
//! so a tier always comes from a live read in the current transaction.
//! [`MeIdCache`] exists only to avoid reading the same address twice inside one execute; never persist it.
#![forbid(unsafe_code)]
mod proto;

use std::collections::BTreeMap;

use cosmwasm_schema::cw_serde;
use cosmwasm_std::{
    from_json, to_json_vec, Binary, ContractResult, CustomQuery, Empty, Querier, QuerierResult,
    QuerierWrapper, QueryRequest, SystemResult,
};
use serde::Deserialize;
use thiserror::Error;

pub use proto::query_did_bytes;

/// Stargate path of the identity query, as whitelisted in ME Hub.
pub const DID_QUERY_PATH: &str = "/metaearth.did.Query/Did";

/// Error text a contract sees today when the address has no ME ID.
///
/// wasmd redacts query errors to `codespace: <codespace>, code: <code>`,
/// and the did module registers "DID not found" as code 111.
pub const DID_NOT_FOUND_TEXT: &str = "codespace: did, code: 111";

/// The codespace of the did module's errors.
pub const DID_CODESPACE: &str = "did";

/// The did module's code for "DID not found".
pub const DID_NOT_FOUND_CODE: u32 = 111;

/// The parts of `metaearth.did.DidInfo` a contract acts on.
#[cw_serde]
pub struct MeId {
    /// The ME ID number, for example `2612129581092`.
    pub did: String,
    /// The main address the ME ID is bound to; always the queried address.
    pub address: String,
    /// `true` for `DID_STATUS_ACTIVE`, `false` for `DID_STATUS_INACTIVE`.
    pub active: bool,
    /// KYC level 0 (`KYC_LEVEL_NONE`) to 5 (`KYC_LEVEL_FIVE`).
    pub kyc_level: u8,
    /// Region id such as `ken`, `nga` or `me_earth`; empty when the chain has none.
    pub region_id: String,
    /// The EVM-form address bound to this ME ID, or empty.
    pub sub_account: String,
}

/// Result of one `Did` read.
#[cw_serde]
pub enum Lookup {
    /// The address is a main address with an ME ID.
    Found(MeId),
    /// The chain has no ME ID for this address as a main address.
    NotFound,
}

/// What a person may do, from their live ME ID.
#[cw_serde]
#[derive(Copy, Eq, PartialOrd, Ord)]
pub enum Tier {
    /// Tier 0: no ME ID, an inactive one, or KYC level 0. Refused everywhere identity is checked.
    Refused,
    /// Tier 1: KYC level 1, a verified human. Prepaid calls and payouts, no credit.
    Verified,
    /// Tier 2: KYC level 2 or higher. Credit.
    Credit,
}

impl Tier {
    /// The tier as a number, 0 to 2.
    pub fn as_u8(self) -> u8 {
        match self {
            Tier::Refused => 0,
            Tier::Verified => 1,
            Tier::Credit => 2,
        }
    }
}

impl MeId {
    /// Tier from status and KYC level: inactive or level 0 is tier 0, level 1 is tier 1, levels 2 to 5 are tier 2.
    pub fn tier(&self) -> Tier {
        match (self.active, self.kyc_level) {
            (false, _) | (true, 0) => Tier::Refused,
            (true, 1) => Tier::Verified,
            (true, _) => Tier::Credit,
        }
    }

    /// Whether `address` is the main address this ME ID is bound to.
    pub fn is_main_address(&self, address: &str) -> bool {
        self.address == address
    }
}

impl Lookup {
    /// Tier for this lookup; [`Lookup::NotFound`] is tier 0.
    pub fn tier(&self) -> Tier {
        match self {
            Lookup::Found(id) => id.tier(),
            Lookup::NotFound => Tier::Refused,
        }
    }

    /// The ME ID if one was found.
    pub fn found(&self) -> Option<&MeId> {
        match self {
            Lookup::Found(id) => Some(id),
            Lookup::NotFound => None,
        }
    }
}

/// Failures that must abort the transaction. None of them means "no ME ID".
#[derive(Error, Debug, PartialEq)]
pub enum MeIdError {
    /// The chain answered with an error other than code 111, or the query could not be sent.
    #[error("ME ID query failed: {reason}")]
    MeIdQueryFailed { reason: String },
    /// The chain answered, but not with a record this crate can read exactly.
    #[error("ME ID response could not be read: {reason}")]
    MalformedResponse { reason: String },
}

fn malformed(reason: impl Into<String>) -> MeIdError {
    MeIdError::MalformedResponse {
        reason: reason.into(),
    }
}

/// The Stargate request for `address`.
pub fn did_request(address: &str) -> QueryRequest<Empty> {
    QueryRequest::Stargate {
        path: DID_QUERY_PATH.to_string(),
        data: Binary::from(query_did_bytes(address)),
    }
}

/// Reads the ME ID of `address` from the chain.
///
/// Pass a validated, normalised address (`deps.api.addr_validate`): the record
/// must name exactly this address, and [`MeId::is_main_address`] compares exact strings.
pub fn lookup<C: CustomQuery>(
    querier: &QuerierWrapper<C>,
    address: &str,
) -> Result<Lookup, MeIdError> {
    lookup_with(&**querier, address)
}

/// [`lookup`] over a bare [`Querier`].
pub fn lookup_with(querier: &dyn Querier, address: &str) -> Result<Lookup, MeIdError> {
    let request = to_json_vec(&did_request(address)).map_err(|e| MeIdError::MeIdQueryFailed {
        reason: format!("request could not be serialised: {e}"),
    })?;
    classify(address, querier.raw_query(&request))
}

/// Maps the raw answer to a query for `address` to a [`Lookup`] or an error,
/// following the rules in the crate docs.
pub fn classify(address: &str, result: QuerierResult) -> Result<Lookup, MeIdError> {
    match result {
        SystemResult::Ok(ContractResult::Ok(raw)) => {
            let id = parse_response(raw.as_slice())?;
            if id.address == address {
                Ok(Lookup::Found(id))
            } else if !id.sub_account.is_empty() && id.sub_account == address {
                Ok(Lookup::NotFound)
            } else {
                Err(malformed(format!(
                    "the record is for {:?}, not the queried address",
                    id.address
                )))
            }
        }
        SystemResult::Ok(ContractResult::Err(text)) if is_did_not_found(&text) => {
            Ok(Lookup::NotFound)
        }
        SystemResult::Ok(ContractResult::Err(text)) => {
            Err(MeIdError::MeIdQueryFailed { reason: text })
        }
        SystemResult::Err(err) => Err(MeIdError::MeIdQueryFailed {
            reason: format!("system error: {err}"),
        }),
    }
}

/// Whether a query error is the did module's "DID not found": its codespace
/// is `did` and its code 111, as [`error_code`] reads them. Any other pair,
/// and any text that does not name exactly one pair, is a different failure.
pub fn is_did_not_found(text: &str) -> bool {
    error_code(text) == Some((DID_CODESPACE, DID_NOT_FOUND_CODE))
}

/// The codespace and code a query error names, or `None` when the text does
/// not name exactly one pair, well formed.
///
/// wasmd redacts a query error to `codespace: <codespace>, code: <code>`.
/// Words may stand around that pair, but the text must hold `codespace:`
/// exactly once and `code:` exactly once, in this shape: `codespace:` at the
/// start or after a character that is not a letter, digit or `_`; spaces;
/// the codespace, one or more of `[a-z0-9_]`; spaces; `,`; spaces; `code:`;
/// spaces; the code in decimal, with no sign and no leading zero, that fits a
/// `u32`; then the end of the text or a character that is not a letter,
/// digit, `_` or `.`. Spaces are zero or more `' '`. Anything else is `None`,
/// so an unexpected text never reads as a known code.
pub fn error_code(text: &str) -> Option<(&str, u32)> {
    let bytes = text.as_bytes();
    let start = only(bytes, b"codespace:")?;
    only(bytes, b"code:")?;
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    if start > 0 && word(bytes[start - 1]) {
        return None;
    }
    let spaces = |mut i: usize| {
        while bytes.get(i) == Some(&b' ') {
            i += 1;
        }
        i
    };
    let name_start = spaces(start + b"codespace:".len());
    let mut i = name_start;
    while bytes
        .get(i)
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        i += 1;
    }
    let codespace = &text[name_start..i];
    if codespace.is_empty() {
        return None;
    }
    i = spaces(i);
    if bytes.get(i) != Some(&b',') {
        return None;
    }
    i = spaces(i + 1);
    if !bytes[i..].starts_with(b"code:") {
        return None;
    }
    let digits_start = spaces(i + b"code:".len());
    i = digits_start;
    let mut code: u32 = 0;
    while let Some(digit) = bytes.get(i).filter(|b| b.is_ascii_digit()) {
        code = code.checked_mul(10)?.checked_add(u32::from(digit - b'0'))?;
        i += 1;
    }
    let digits = i - digits_start;
    if digits == 0 || (digits > 1 && bytes[digits_start] == b'0') {
        return None;
    }
    if bytes.get(i).is_some_and(|b| word(*b) || *b == b'.') {
        return None;
    }
    Some((codespace, code))
}

/// Where `needle` occurs in `hay`, when it occurs exactly once.
fn only(hay: &[u8], needle: &[u8]) -> Option<usize> {
    let mut found = None;
    for (at, window) in hay.windows(needle.len()).enumerate() {
        if window == needle {
            if found.is_some() {
                return None;
            }
            found = Some(at);
        }
    }
    found
}

/// Parses a `Did` answer: proto-JSON, or protobuf bytes when the first byte is
/// `0x0a` (field 1, the `info` message). The record must carry a non-empty
/// `did` and `address`, and a known status and KYC level.
pub fn parse_response(raw: &[u8]) -> Result<MeId, MeIdError> {
    let id = match parse_json(raw) {
        Ok(id) => id,
        Err(json_err) if raw.first() == Some(&0x0a) => {
            proto::parse_did_response(raw).map_err(|proto_err| {
                malformed(format!(
                    "not proto-JSON ({json_err}) and not protobuf ({proto_err})"
                ))
            })?
        }
        Err(json_err) => return Err(malformed(format!("not proto-JSON: {json_err}"))),
    };
    if id.did.is_empty() {
        return Err(malformed("the record has an empty did"));
    }
    if id.address.is_empty() {
        return Err(malformed("the record has an empty address"));
    }
    Ok(id)
}

/// An enum value in proto-JSON: normally its name, but a number when the
/// value is not in the node's enum definition.
///
/// Deserialised by hand rather than with `#[serde(untagged)]`: untagged enums
/// buffer through serde's `Content`, which pulls float instructions into the
/// wasm, and ME Network refuses any contract containing one. For the same
/// reason the visitor overrides every method the JSON reader can call: serde's
/// default methods build an `Unexpected` error whose formatter handles floats.
enum EnumValue {
    Name(String),
    Number(u64),
    Null,
}

impl<'de> Deserialize<'de> for EnumValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct EnumVisitor;

        impl<'de> serde::de::Visitor<'de> for EnumVisitor {
            type Value = EnumValue;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an enum name or a non-negative integer")
            }

            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<EnumValue, E> {
                Ok(EnumValue::Name(v.to_string()))
            }

            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<EnumValue, E> {
                Ok(EnumValue::Number(v))
            }

            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<EnumValue, E> {
                Err(E::custom("enum value is negative"))
            }

            fn visit_unit<E: serde::de::Error>(self) -> Result<EnumValue, E> {
                Ok(EnumValue::Null)
            }

            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<EnumValue, E> {
                Err(E::custom("enum value is a boolean"))
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, _: A) -> Result<EnumValue, A::Error> {
                Err(serde::de::Error::custom("enum value is a list"))
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(self, _: A) -> Result<EnumValue, A::Error> {
                Err(serde::de::Error::custom("enum value is an object"))
            }
        }

        deserializer.deserialize_any(EnumVisitor)
    }
}

#[derive(Deserialize)]
struct DidResponseJson {
    info: DidInfoJson,
}

/// `status` and `kycLevel` are required: wasmd's proto-JSON always emits them,
/// zero values included, so a missing one means the format changed.
#[derive(Deserialize)]
struct DidInfoJson {
    #[serde(default)]
    did: String,
    #[serde(default)]
    address: String,
    status: EnumValue,
    #[serde(default, rename = "regionId", alias = "region_id")]
    region_id: String,
    #[serde(rename = "kycLevel", alias = "kyc_level")]
    kyc_level: EnumValue,
    #[serde(default, rename = "sub_account", alias = "subAccount")]
    sub_account: String,
}

fn parse_json(raw: &[u8]) -> Result<MeId, String> {
    let parsed: DidResponseJson = from_json(raw).map_err(|e| e.to_string())?;
    let info = parsed.info;
    let active = match info.status {
        EnumValue::Name(name) => status_from_name(&name),
        EnumValue::Number(n) => status_from_number(n),
        EnumValue::Null => None,
    }
    .ok_or("unknown or missing status")?;
    let kyc_level = match info.kyc_level {
        EnumValue::Name(name) => level_from_name(&name),
        EnumValue::Number(n) => level_from_number(n),
        EnumValue::Null => None,
    }
    .ok_or("unknown or missing kycLevel")?;
    Ok(MeId {
        did: info.did,
        address: info.address,
        active,
        kyc_level,
        region_id: info.region_id,
        sub_account: info.sub_account,
    })
}

/// The two statuses of `DidStatus` in me-hub v2.0.20 `proto/metaearth/did/did.proto`.
/// Names are trimmed first: the chain's Go names for some values carry a trailing space.
fn status_from_name(name: &str) -> Option<bool> {
    match name.trim() {
        "DID_STATUS_INACTIVE" => Some(false),
        "DID_STATUS_ACTIVE" => Some(true),
        _ => None,
    }
}

pub(crate) fn status_from_number(n: u64) -> Option<bool> {
    match n {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

/// The six levels of `KycLevel` in me-hub v2.0.20 `proto/metaearth/did/did.proto`.
fn level_from_name(name: &str) -> Option<u8> {
    match name.trim() {
        "KYC_LEVEL_NONE" => Some(0),
        "KYC_LEVEL_ONE" => Some(1),
        "KYC_LEVEL_TWO" => Some(2),
        "KYC_LEVEL_THREE" => Some(3),
        "KYC_LEVEL_FOUR" => Some(4),
        "KYC_LEVEL_FIVE" => Some(5),
        _ => None,
    }
}

pub(crate) fn level_from_number(n: u64) -> Option<u8> {
    match n {
        0..=5 => Some(n as u8),
        _ => None,
    }
}

/// Remembers each address's lookup for the length of one execute, so a batch
/// reads each person from the chain once.
///
/// Create one at the top of an execute and drop it at the end. Errors are not
/// cached: they abort the transaction.
#[derive(Debug, Default)]
pub struct MeIdCache {
    entries: BTreeMap<String, Lookup>,
    chain_reads: u32,
}

impl MeIdCache {
    /// An empty cache.
    pub fn new() -> Self {
        Self::default()
    }

    /// The lookup for `address`, read from the chain on first use.
    pub fn get<C: CustomQuery>(
        &mut self,
        querier: &QuerierWrapper<C>,
        address: &str,
    ) -> Result<&Lookup, MeIdError> {
        self.get_with(&**querier, address)
    }

    /// [`MeIdCache::get`] over a bare [`Querier`].
    pub fn get_with(&mut self, querier: &dyn Querier, address: &str) -> Result<&Lookup, MeIdError> {
        if !self.entries.contains_key(address) {
            let found = lookup_with(querier, address)?;
            self.chain_reads += 1;
            self.entries.insert(address.to_string(), found);
        }
        Ok(&self.entries[address])
    }

    /// How many `Did` reads went to the chain.
    pub fn chain_reads(&self) -> u32 {
        self.chain_reads
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use cosmwasm_std::{to_json_string, SystemError};

    use super::proto::tests::ProtoWriter;
    use super::*;

    /// Verbatim proto-JSON the chain returned for a testnet ME ID on 2026-12-13,
    /// including the escaped JSON inside `pubkey`.
    const LIVE_LEVEL_TWO: &str = r#"{"info":{"did":"2612129581092","address":"me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq","pubkey":"{\"@type\":\"/cosmos.crypto.secp256k1.PubKey\",\"key\":\"A9E0wO8B8qDvymhjRdzUnC8daZjn0DbfUzrhGjTnVcgu\"}","status":"DID_STATUS_ACTIVE","regionId":"me_earth","kycLevel":"KYC_LEVEL_TWO","sub_account":"me1lvhhra885pvu4llkts0eukfkmz8mqj7ezh9nsk"}}"#;

    fn json(status: &str, level: &str) -> String {
        format!(
            r#"{{"info":{{"did":"42","address":"me1main","pubkey":"","status":{status},"regionId":"ken","kycLevel":{level},"sub_account":""}}}}"#
        )
    }

    fn ok(raw: &[u8]) -> QuerierResult {
        SystemResult::Ok(ContractResult::Ok(Binary::from(raw)))
    }

    fn err(text: &str) -> QuerierResult {
        SystemResult::Ok(ContractResult::Err(text.to_string()))
    }

    /// Answers every query with a fixed result and counts calls.
    struct FixedQuerier {
        answer: QuerierResult,
        calls: RefCell<u32>,
        last_request: RefCell<Vec<u8>>,
    }

    impl FixedQuerier {
        fn new(answer: QuerierResult) -> Self {
            Self {
                answer,
                calls: RefCell::new(0),
                last_request: RefCell::new(vec![]),
            }
        }
    }

    impl Querier for FixedQuerier {
        fn raw_query(&self, bin_request: &[u8]) -> QuerierResult {
            *self.calls.borrow_mut() += 1;
            *self.last_request.borrow_mut() = bin_request.to_vec();
            self.answer.clone()
        }
    }

    /// Answers a level-two record for whichever address is asked, and counts calls.
    struct EchoQuerier {
        calls: RefCell<u32>,
    }

    impl Querier for EchoQuerier {
        fn raw_query(&self, bin_request: &[u8]) -> QuerierResult {
            *self.calls.borrow_mut() += 1;
            let request: QueryRequest<Empty> = from_json(bin_request).unwrap();
            let QueryRequest::Stargate { data, .. } = request else {
                panic!("not a stargate query")
            };
            let address = String::from_utf8(data.as_slice()[2..].to_vec()).unwrap();
            ok(json(r#""DID_STATUS_ACTIVE""#, r#""KYC_LEVEL_TWO""#)
                .replace("me1main", &address)
                .as_bytes())
        }
    }

    // Each of these goes through `lookup_with`, the public path contracts use.

    fn answer(raw: &str, address: &str) -> Result<Lookup, MeIdError> {
        lookup_with(&FixedQuerier::new(ok(raw.as_bytes())), address)
    }

    fn malformed(result: Result<Lookup, MeIdError>) -> bool {
        matches!(result, Err(MeIdError::MalformedResponse { .. }))
    }

    #[test]
    fn answer_for_a_sub_account_is_not_found() {
        // The record names the queried address as its sub-account: not a main address.
        assert_eq!(
            answer(LIVE_LEVEL_TWO, "me1lvhhra885pvu4llkts0eukfkmz8mqj7ezh9nsk"),
            Ok(Lookup::NotFound)
        );
    }

    #[test]
    fn answer_for_another_address_aborts() {
        assert!(malformed(answer(LIVE_LEVEL_TWO, "me1someoneelse")));
        let empty = json(r#""DID_STATUS_ACTIVE""#, r#""KYC_LEVEL_TWO""#)
            .replace(r#""address":"me1main""#, r#""address":"""#);
        assert!(malformed(answer(&empty, "me1main")));
        assert!(matches!(
            answer(LIVE_LEVEL_TWO, "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq"),
            Ok(Lookup::Found(_))
        ));
    }

    #[test]
    fn unknown_or_missing_enum_values_abort() {
        for (status, level) in [
            (r#""DID_STATUS_ACTIVE""#, r#""KYC_LEVEL_SIX""#),
            (r#""DID_STATUS_ACTIVE""#, "6"),
            (r#""DID_STATUS_ACTIVE""#, r#""""#),
            (r#""DID_STATUS_SUSPENDED""#, r#""KYC_LEVEL_TWO""#),
            ("2", r#""KYC_LEVEL_TWO""#),
            ("true", r#""KYC_LEVEL_TWO""#),
        ] {
            assert!(
                malformed(answer(&json(status, level), "me1main")),
                "{status} {level}"
            );
        }
        let no_status = r#"{"info":{"did":"42","address":"me1main","kycLevel":"KYC_LEVEL_TWO"}}"#;
        let no_level = r#"{"info":{"did":"42","address":"me1main","status":"DID_STATUS_ACTIVE"}}"#;
        assert!(malformed(answer(no_status, "me1main")));
        assert!(malformed(answer(no_level, "me1main")));
        // Known names and numbers still read.
        let Ok(Lookup::Found(id)) = answer(&json("1", "2"), "me1main") else {
            panic!("numbers")
        };
        assert_eq!((id.active, id.kyc_level), (true, 2));
        let Ok(Lookup::Found(id)) = answer(
            &json(r#""DID_STATUS_INACTIVE""#, r#""KYC_LEVEL_NONE""#),
            "me1main",
        ) else {
            panic!("zero values")
        };
        assert_eq!((id.active, id.kyc_level), (false, 0));
    }

    #[test]
    fn code_111_is_read_from_the_words_around_it() {
        // Words around the pair do not hide it, so a reworded error from a
        // later chain version still reads as "no ME ID".
        for text in [
            "Querier contract error: codespace: did, code: 111",
            "  codespace: did, code: 111\n",
            "codespace: did, code: 111: DID not found",
            "codespace:did,code:111",
        ] {
            assert_eq!(
                lookup_with(&FixedQuerier::new(err(text)), "me1x"),
                Ok(Lookup::NotFound),
                "{text:?}"
            );
        }
    }

    #[test]
    fn protobuf_is_tried_only_for_a_0x0a_first_byte() {
        let mut raw = vec![0x08, 0x01];
        raw.extend(
            ProtoWriter::default()
                .string(1, "77")
                .string(2, "me1p")
                .varint(4, 1)
                .varint(6, 1)
                .wrap(),
        );
        assert!(malformed(lookup_with(&FixedQuerier::new(ok(&raw)), "me1p")));
        let plain = ProtoWriter::default()
            .string(1, "77")
            .string(2, "me1p")
            .varint(4, 1)
            .varint(6, 1)
            .wrap();
        assert!(matches!(
            lookup_with(&FixedQuerier::new(ok(&plain)), "me1p"),
            Ok(Lookup::Found(_))
        ));
    }

    #[test]
    fn request_has_the_whitelisted_path_and_proto_bytes() {
        let request = to_json_string(&did_request("me1abc")).unwrap();
        // 0a 06 "me1abc" in base64.
        assert_eq!(
            request,
            r#"{"stargate":{"path":"/metaearth.did.Query/Did","data":"CgZtZTFhYmM="}}"#
        );
    }

    #[test]
    fn lookup_sends_the_request_through_raw_query() {
        let querier = FixedQuerier::new(ok(LIVE_LEVEL_TWO.as_bytes()));
        let wrapper: QuerierWrapper<Empty> = QuerierWrapper::new(&querier);
        let found = lookup(&wrapper, "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq").unwrap();
        assert_eq!(found.tier(), Tier::Credit);
        assert_eq!(
            querier.last_request.borrow().as_slice(),
            to_json_vec(&did_request("me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq"))
                .unwrap()
                .as_slice()
        );
    }

    #[test]
    fn parses_the_live_testnet_answer() {
        let Lookup::Found(id) = classify(
            "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq",
            ok(LIVE_LEVEL_TWO.as_bytes()),
        )
        .unwrap() else {
            panic!("expected Found");
        };
        assert_eq!(
            id,
            MeId {
                did: "2612129581092".into(),
                address: "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq".into(),
                active: true,
                kyc_level: 2,
                region_id: "me_earth".into(),
                sub_account: "me1lvhhra885pvu4llkts0eukfkmz8mqj7ezh9nsk".into(),
            }
        );
        assert_eq!(id.tier(), Tier::Credit);
        assert!(id.is_main_address("me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq"));
        assert!(!id.is_main_address(&id.sub_account));
    }

    #[test]
    fn level_one_is_tier_one() {
        let id = parse_response(json(r#""DID_STATUS_ACTIVE""#, r#""KYC_LEVEL_ONE""#).as_bytes())
            .unwrap();
        assert_eq!((id.kyc_level, id.tier()), (1, Tier::Verified));
    }

    #[test]
    fn levels_two_to_five_are_tier_two() {
        for (name, level) in [
            ("KYC_LEVEL_TWO", 2),
            ("KYC_LEVEL_THREE", 3),
            ("KYC_LEVEL_FOUR", 4),
            ("KYC_LEVEL_FIVE", 5),
        ] {
            let id =
                parse_response(json(r#""DID_STATUS_ACTIVE""#, &format!("\"{name}\"")).as_bytes())
                    .unwrap();
            assert_eq!((id.kyc_level, id.tier()), (level, Tier::Credit), "{name}");
        }
    }

    #[test]
    fn inactive_is_tier_zero_at_any_level() {
        // The chain's Go name for the inactive status carries a trailing space.
        for status in [r#""DID_STATUS_INACTIVE""#, r#""DID_STATUS_INACTIVE ""#, "0"] {
            let id = parse_response(json(status, r#""KYC_LEVEL_TWO""#).as_bytes()).unwrap();
            assert!(!id.active, "{status}");
            assert_eq!(id.tier(), Tier::Refused);
        }
    }

    #[test]
    fn level_none_is_tier_zero() {
        for level in [r#""KYC_LEVEL_NONE""#, r#""KYC_LEVEL_NONE ""#, "0"] {
            let id = parse_response(json(r#""DID_STATUS_ACTIVE""#, level).as_bytes()).unwrap();
            assert_eq!((id.kyc_level, id.tier()), (0, Tier::Refused), "{level}");
        }
    }

    #[test]
    fn unknown_kyc_enum_aborts() {
        for level in [
            r#""KYC_LEVEL_SIX""#,
            r#""kyc_level_two""#,
            r#""""#,
            "9",
            "6",
        ] {
            let result = parse_response(json(r#""DID_STATUS_ACTIVE""#, level).as_bytes());
            assert!(
                matches!(result, Err(MeIdError::MalformedResponse { .. })),
                "{level}"
            );
        }
    }

    #[test]
    fn unknown_status_aborts() {
        for status in [r#""DID_STATUS_SUSPENDED""#, "2", r#""""#, "null"] {
            let result = parse_response(json(status, r#""KYC_LEVEL_TWO""#).as_bytes());
            assert!(
                matches!(result, Err(MeIdError::MalformedResponse { .. })),
                "{status}"
            );
        }
    }

    #[test]
    fn numeric_enum_values_are_read() {
        let id = parse_response(json("1", "2").as_bytes()).unwrap();
        assert!(id.active);
        assert_eq!(id.kyc_level, 2);
        assert_eq!(id.region_id, "ken");
    }

    #[test]
    fn trailing_space_level_one_name_is_read() {
        let id = parse_response(json(r#""DID_STATUS_ACTIVE""#, r#""KYC_LEVEL_ONE ""#).as_bytes())
            .unwrap();
        assert_eq!(id.kyc_level, 1);
    }

    #[test]
    fn missing_optional_fields_default() {
        let id = parse_response(
            br#"{"info":{"did":"9","address":"me1x","status":"DID_STATUS_INACTIVE","kycLevel":"KYC_LEVEL_NONE"}}"#,
        )
        .unwrap();
        assert!(!id.active);
        assert_eq!(id.kyc_level, 0);
        assert_eq!(id.region_id, "");
        assert_eq!(id.sub_account, "");
    }

    #[test]
    fn camel_case_field_aliases_are_read() {
        let id = parse_response(
            br#"{"info":{"did":"9","address":"me1x","status":"DID_STATUS_ACTIVE","region_id":"nga","kyc_level":"KYC_LEVEL_ONE","subAccount":"me1s"}}"#,
        )
        .unwrap();
        assert_eq!(
            (id.region_id.as_str(), id.kyc_level, id.sub_account.as_str()),
            ("nga", 1, "me1s")
        );
    }

    #[test]
    fn protobuf_answer_is_the_fallback() {
        let raw = ProtoWriter::default()
            .string(1, "77")
            .string(2, "me1p")
            .varint(4, 1)
            .string(5, "phl")
            .varint(6, 1)
            .wrap();
        let Lookup::Found(id) = classify("me1p", ok(&raw)).unwrap() else {
            panic!("expected Found");
        };
        assert_eq!(
            (id.did.as_str(), id.region_id.as_str(), id.tier()),
            ("77", "phl", Tier::Verified)
        );
    }

    #[test]
    fn protobuf_unknown_values_abort_and_absent_ones_are_zero() {
        let level = ProtoWriter::default()
            .string(1, "77")
            .string(2, "me1p")
            .varint(4, 1)
            .varint(6, 9)
            .wrap();
        assert!(parse_response(&level).is_err());
        let status = ProtoWriter::default()
            .string(1, "77")
            .string(2, "me1p")
            .varint(4, 2)
            .wrap();
        assert!(parse_response(&status).is_err());
        // proto3 leaves zero values out: no status and no level is inactive at level 0.
        let zero = ProtoWriter::default()
            .string(1, "77")
            .string(2, "me1p")
            .wrap();
        let id = parse_response(&zero).unwrap();
        assert_eq!((id.active, id.kyc_level), (false, 0));
    }

    #[test]
    fn malformed_answers_abort_and_are_never_not_found() {
        let cases: [&[u8]; 7] = [
            b"",
            b"\xff\xff",
            b"{",
            b"{}",
            br#"{"info":null}"#,
            br#"{"info":{"did":""}}"#,
            br#"{"info":{"did":"","status":"DID_STATUS_ACTIVE","kycLevel":"KYC_LEVEL_TWO"}}"#,
        ];
        for raw in cases {
            let result = classify("me1x", ok(raw));
            assert!(
                matches!(result, Err(MeIdError::MalformedResponse { .. })),
                "{:?} gave {:?}",
                String::from_utf8_lossy(raw),
                result
            );
        }
    }

    #[test]
    fn code_111_is_not_found() {
        assert_eq!(
            classify("me1x", err("codespace: did, code: 111")).unwrap(),
            Lookup::NotFound
        );
        assert_eq!(Lookup::NotFound.tier(), Tier::Refused);
        assert!(Lookup::NotFound.found().is_none());
    }

    #[test]
    fn code_111_is_matched_by_codespace_and_code() {
        assert!(is_did_not_found(DID_NOT_FOUND_TEXT));
        assert!(is_did_not_found(
            "Querier contract error: codespace: did, code: 111"
        ));
        assert!(is_did_not_found(
            "codespace: did, code: 111 (DID not found)"
        ));
        assert!(is_did_not_found(" codespace: did, code: 111\n"));
        assert!(is_did_not_found("codespace: did , code: 111, log: none"));
        assert!(!is_did_not_found("codespace: did, code: 112"));
        assert!(!is_did_not_found("codespace: wasm, code: 111"));
    }

    #[test]
    fn error_code_reads_exactly_one_well_formed_pair() {
        assert_eq!(error_code(DID_NOT_FOUND_TEXT), Some(("did", 111)));
        assert_eq!(
            error_code("codespace: undefined, code: 1"),
            Some(("undefined", 1))
        );
        assert_eq!(error_code("codespace: sdk, code: 0"), Some(("sdk", 0)));
        assert_eq!(
            error_code("x (codespace: wasm_2, code: 4294967295)"),
            Some(("wasm_2", u32::MAX))
        );
        for text in [
            "",
            "out of gas",
            "codespace did code 111: DID not found",
            // Two pairs, or a second field of either name: ambiguous.
            "codespace: did, code: 111, codespace: did, code: 111",
            "codespace: sdk, code: 5; codespace: did, code: 111",
            "codespace: did, code: 111, code: 5",
            "decode: codespace: did, code: 111",
            // The pair in another order, apart, or glued to a word.
            "code: 111, codespace: did",
            "codespace: did, reason: x, code: 111",
            "codespace: did code: 111",
            "xcodespace: did, code: 111",
            "codespace: did\n, code: 111",
            // A codespace or code that is not exactly a name or a number.
            "codespace: , code: 111",
            "codespace: DID, code: 111",
            "codespace: d-id, code: 111",
            "codespace: did, code: ",
            "codespace: did, code: -111",
            "codespace: did, code: +111",
            "codespace: did, code: 0111",
            "codespace: did, code: 111x",
            "codespace: did, code: 111_1",
            "codespace: did, code: 111.0",
            "codespace: did, code: 4294967296",
        ] {
            assert_eq!(error_code(text), None, "{text:?}");
            assert!(!is_did_not_found(text), "{text:?}");
        }
    }

    #[test]
    fn other_errors_abort() {
        for text in [
            // Invalid address, as seen live on testnet.
            "codespace: undefined, code: 1",
            // A real fixed-deposit error shape with a longer code.
            "codespace: did, code: 1115",
            "codespace: did, code: 1110",
            "codespace: did, code: 11",
            "codespace: did, code: 112",
            "codespace: staking, code: 111",
            "codespace did code 111: DID not found",
            "codespace: did, code: 111, codespace: did, code: 111",
            "code: 111, codespace: did",
            "codespace: DID, code: 111",
            "codespace: did, code: 0111",
            "codespace: did, code: 111x",
            "out of gas",
            "",
        ] {
            assert_eq!(
                classify("me1x", err(text)),
                Err(MeIdError::MeIdQueryFailed {
                    reason: text.to_string()
                }),
                "{text}"
            );
        }
    }

    #[test]
    fn system_errors_abort() {
        let result = classify(
            "me1x",
            SystemResult::Err(SystemError::UnsupportedRequest {
                kind: "'path' is not allowed from the contract".into(),
            }),
        );
        let Err(MeIdError::MeIdQueryFailed { reason }) = result else {
            panic!("expected MeIdQueryFailed, got {result:?}");
        };
        assert!(reason.starts_with("system error:"), "{reason}");
    }

    #[test]
    fn sub_account_lookup_is_not_found_and_main_names_it() {
        // Querying the EVM-form sub-account gets code 111, as seen live.
        assert_eq!(
            classify("me1x", err("codespace: did, code: 111")).unwrap(),
            Lookup::NotFound
        );
        // The main address's record carries the binding.
        let id = parse_response(LIVE_LEVEL_TWO.as_bytes()).unwrap();
        assert_eq!(id.sub_account, "me1lvhhra885pvu4llkts0eukfkmz8mqj7ezh9nsk");
        assert!(!id.is_main_address(&id.sub_account));
    }

    #[test]
    fn cache_reads_each_address_once() {
        let querier = EchoQuerier {
            calls: RefCell::new(0),
        };
        let mut cache = MeIdCache::new();
        for _ in 0..3 {
            assert_eq!(
                cache.get_with(&querier, "me1a").unwrap().tier(),
                Tier::Credit
            );
        }
        cache.get_with(&querier, "me1b").unwrap();
        assert_eq!(cache.chain_reads(), 2);
        assert_eq!(*querier.calls.borrow(), 2);
    }

    #[test]
    fn cache_keeps_not_found() {
        let querier = FixedQuerier::new(err(DID_NOT_FOUND_TEXT));
        let wrapper: QuerierWrapper<Empty> = QuerierWrapper::new(&querier);
        let mut cache = MeIdCache::new();
        assert_eq!(cache.get(&wrapper, "me1a").unwrap(), &Lookup::NotFound);
        assert_eq!(cache.get(&wrapper, "me1a").unwrap(), &Lookup::NotFound);
        assert_eq!(*querier.calls.borrow(), 1);
    }

    #[test]
    fn cache_does_not_keep_errors() {
        let querier = FixedQuerier::new(err("codespace: undefined, code: 1"));
        let mut cache = MeIdCache::new();
        assert!(cache.get_with(&querier, "me1a").is_err());
        assert!(cache.get_with(&querier, "me1a").is_err());
        assert_eq!(cache.chain_reads(), 0);
        assert_eq!(*querier.calls.borrow(), 2);
    }

    #[test]
    fn tier_numbers() {
        assert_eq!(
            [
                Tier::Refused.as_u8(),
                Tier::Verified.as_u8(),
                Tier::Credit.as_u8()
            ],
            [0, 1, 2]
        );
        assert!(Tier::Refused < Tier::Verified && Tier::Verified < Tier::Credit);
    }

    #[test]
    fn lookup_serialises_for_queries() {
        assert_eq!(to_json_string(&Lookup::NotFound).unwrap(), r#""not_found""#);
        let id = parse_response(LIVE_LEVEL_TWO.as_bytes()).unwrap();
        let text = to_json_string(&Lookup::Found(id)).unwrap();
        assert!(
            text.starts_with(r#"{"found":{"did":"2612129581092""#),
            "{text}"
        );
    }
}
