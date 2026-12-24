//! A Stargate module that answers `/metaearth.did.Query/Did` from a table.
//!
//! Answers match what a contract sees on ME Network: a found ID is the
//! proto-JSON document (string enums, fields in proto order), an unknown
//! address is the error `codespace: did, code: 111`, and an invalid address or
//! request is `codespace: undefined, code: 1`.
//!
//! The request is read with this module's own decoder, not the one contracts
//! use, so a bug in the contract-side bytes shows up as a failed lookup.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

use anyhow::bail;
use cosmwasm_std::{Addr, Api, Binary, BlockInfo, CustomMsg, CustomQuery, Empty, Querier, Storage};
use cw_multi_test::{AppResponse, CosmosRouter, Module, Stargate, StargateMsg, StargateQuery};
use serde::de::DeserializeOwned;

/// Stargate path of the identity query.
pub const DID_QUERY_PATH: &str = "/metaearth.did.Query/Did";

/// Error text a contract sees for an address with no ME ID, as read live on testnet.
pub const DID_NOT_FOUND_ERROR: &str = "codespace: did, code: 111";

/// Error text a contract sees for an invalid address, as read live on testnet.
pub const INVALID_ADDRESS_ERROR: &str = "codespace: undefined, code: 1";

/// One ME ID record, as the chain would return it.
///
/// `status` and `kyc_level` are the proto-JSON enum names, kept as strings so
/// a test can also inject names the chain does not define yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DidRecord {
    /// The ME ID number.
    pub did: String,
    /// For example `DID_STATUS_ACTIVE`.
    pub status: String,
    /// For example `KYC_LEVEL_TWO`.
    pub kyc_level: String,
    /// Region id such as `ken`.
    pub region_id: String,
    /// Bound EVM-form address, or empty.
    pub sub_account: String,
    /// Informational key JSON; on testnet faucet IDs it is the issuer's key.
    pub pubkey: String,
}

/// Proto-JSON name of a KYC level 0 to 5.
pub fn kyc_level_name(level: u8) -> &'static str {
    match level {
        1 => "KYC_LEVEL_ONE",
        2 => "KYC_LEVEL_TWO",
        3 => "KYC_LEVEL_THREE",
        4 => "KYC_LEVEL_FOUR",
        5 => "KYC_LEVEL_FIVE",
        _ => "KYC_LEVEL_NONE",
    }
}

impl DidRecord {
    /// An active ME ID at `level` in `region`.
    pub fn active(did: &str, level: u8, region: &str) -> Self {
        Self {
            did: did.to_string(),
            status: "DID_STATUS_ACTIVE".to_string(),
            kyc_level: kyc_level_name(level).to_string(),
            region_id: region.to_string(),
            sub_account: String::new(),
            pubkey: String::new(),
        }
    }

    /// The same record with status `DID_STATUS_INACTIVE`.
    pub fn inactive(mut self) -> Self {
        self.status = "DID_STATUS_INACTIVE".to_string();
        self
    }

    /// The same record with a bound sub-account.
    pub fn with_sub_account(mut self, sub_account: &Addr) -> Self {
        self.sub_account = sub_account.to_string();
        self
    }

    /// The same record with a raw KYC level name, for unknown-enum tests.
    pub fn with_kyc_name(mut self, name: &str) -> Self {
        self.kyc_level = name.to_string();
        self
    }

    /// The proto-JSON document for `address`, in the chain's field order.
    pub fn proto_json(&self, address: &str) -> String {
        let s = |v: &str| serde_json::to_string(v).expect("strings serialise");
        format!(
            r#"{{"info":{{"did":{},"address":{},"pubkey":{},"status":{},"regionId":{},"kycLevel":{},"sub_account":{}}}}}"#,
            s(&self.did),
            s(address),
            s(&self.pubkey),
            s(&self.status),
            s(&self.region_id),
            s(&self.kyc_level),
            s(&self.sub_account),
        )
    }
}

/// What the chain answers for one address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DidFixture {
    /// The address is a main address with this ME ID.
    Found(DidRecord),
    /// No ME ID: the code-111 error. Addresses missing from the table get this too.
    NotFound,
    /// Any other error, with the exact text the contract should see.
    Error(String),
}

#[derive(Default)]
struct DidState {
    entries: BTreeMap<String, DidFixture>,
    reads: Vec<String>,
}

/// Shared handle to the fixture table. Clone it freely: every clone sees the
/// same table, so a test can change an ID mid-run (for example deactivate it
/// between sealing a split and paying it) and count reads.
#[derive(Clone, Default)]
pub struct DidTable(Rc<RefCell<DidState>>);

impl DidTable {
    /// An empty table: every address is not found.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the answer for `address`.
    pub fn set(&self, address: impl AsRef<str>, fixture: DidFixture) {
        self.0
            .borrow_mut()
            .entries
            .insert(address.as_ref().to_string(), fixture);
    }

    /// `address` has `record`.
    pub fn found(&self, address: impl AsRef<str>, record: DidRecord) {
        self.set(address, DidFixture::Found(record));
    }

    /// `address` has no ME ID.
    pub fn not_found(&self, address: impl AsRef<str>) {
        self.set(address, DidFixture::NotFound);
    }

    /// Reading `address` fails with `text`.
    pub fn fail(&self, address: impl AsRef<str>, text: &str) {
        self.set(address, DidFixture::Error(text.to_string()));
    }

    /// The current answer for `address`.
    pub fn get(&self, address: impl AsRef<str>) -> DidFixture {
        self.0
            .borrow()
            .entries
            .get(address.as_ref())
            .cloned()
            .unwrap_or(DidFixture::NotFound)
    }

    /// Changes the record of `address` in place. Panics if it has none.
    pub fn update(&self, address: impl AsRef<str>, change: impl FnOnce(&mut DidRecord)) {
        let mut state = self.0.borrow_mut();
        match state.entries.get_mut(address.as_ref()) {
            Some(DidFixture::Found(record)) => change(record),
            _ => panic!("{} has no ME ID record to update", address.as_ref()),
        }
    }

    /// Marks the ME ID of `address` inactive.
    pub fn deactivate(&self, address: impl AsRef<str>) {
        self.update(address, |r| r.status = "DID_STATUS_INACTIVE".to_string());
    }

    /// Sets the KYC level of `address`, for example an upgrade from level 1 to 2.
    pub fn set_level(&self, address: impl AsRef<str>, level: u8) {
        self.update(address, |r| r.kyc_level = kyc_level_name(level).to_string());
    }

    /// Number of `Did` reads so far.
    pub fn reads(&self) -> usize {
        self.0.borrow().reads.len()
    }

    /// Number of `Did` reads of `address` so far.
    pub fn reads_of(&self, address: impl AsRef<str>) -> usize {
        self.0
            .borrow()
            .reads
            .iter()
            .filter(|a| a.as_str() == address.as_ref())
            .count()
    }

    /// Forgets the read log.
    pub fn reset_reads(&self) {
        self.0.borrow_mut().reads.clear();
    }

    fn answer(&self, address: &str) -> anyhow::Result<Binary> {
        self.0.borrow_mut().reads.push(address.to_string());
        match self.get(address) {
            DidFixture::Found(record) => Ok(Binary::from(record.proto_json(address).into_bytes())),
            DidFixture::NotFound => bail!("{DID_NOT_FOUND_ERROR}"),
            DidFixture::Error(text) => bail!("{text}"),
        }
    }
}

/// Reads `QueryDid { string address = 1; }`: key `0x0a`, varint length, bytes.
fn read_query_did(data: &[u8]) -> Option<String> {
    let (&key, mut rest) = data.split_first()?;
    if key != 0x0a {
        return None;
    }
    let mut len: usize = 0;
    let mut shift = 0;
    loop {
        let (&byte, tail) = rest.split_first()?;
        rest = tail;
        len |= usize::from(byte & 0x7f).checked_shl(shift)?;
        if byte & 0x80 == 0 {
            break;
        }
        shift += 7;
        if shift > 28 {
            return None;
        }
    }
    if rest.len() != len {
        return None;
    }
    String::from_utf8(rest.to_vec()).ok()
}

/// The Stargate module. It answers only the `Did` path; ME Network also lets a
/// contract query `/metaearth.wstaking.Query/Region` and
/// `/metaearth.wstaking.Query/FixedDepositForSctPrompt`, which are not modelled.
pub struct DidStargate {
    table: DidTable,
}

impl DidStargate {
    /// A module answering from `table`.
    pub fn new(table: DidTable) -> Self {
        Self { table }
    }
}

impl Module for DidStargate {
    type ExecT = StargateMsg;
    type QueryT = StargateQuery;
    type SudoT = Empty;

    fn execute<ExecC, QueryC>(
        &self,
        _api: &dyn Api,
        _storage: &mut dyn Storage,
        _router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        _block: &BlockInfo,
        _sender: Addr,
        msg: StargateMsg,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        bail!("the test chain runs no Stargate messages: {}", msg.type_url)
    }

    fn query(
        &self,
        api: &dyn Api,
        _storage: &dyn Storage,
        _querier: &dyn Querier,
        _block: &BlockInfo,
        request: StargateQuery,
    ) -> anyhow::Result<Binary> {
        if request.path != DID_QUERY_PATH {
            // On chain this is a system error; multi-test can only return a contract error.
            bail!(
                "Unsupported query type: '{}' path is not allowed from the contract",
                request.path
            );
        }
        let Some(address) = read_query_did(request.data.as_slice()) else {
            bail!("{INVALID_ADDRESS_ERROR}");
        };
        // bech32 accepts an all-lowercase or all-uppercase string, never mixed
        // case; the chain looks up the lowercase form.
        let lower = address.to_lowercase();
        if address != lower && address != address.to_uppercase() {
            bail!("{INVALID_ADDRESS_ERROR}");
        }
        let Ok(normalized) = api
            .addr_canonicalize(&lower)
            .and_then(|c| api.addr_humanize(&c))
        else {
            bail!("{INVALID_ADDRESS_ERROR}");
        };
        self.table.answer(normalized.as_str())
    }

    fn sudo<ExecC, QueryC>(
        &self,
        _api: &dyn Api,
        _storage: &mut dyn Storage,
        _router: &dyn CosmosRouter<ExecC = ExecC, QueryC = QueryC>,
        _block: &BlockInfo,
        _msg: Empty,
    ) -> anyhow::Result<AppResponse>
    where
        ExecC: CustomMsg + DeserializeOwned + 'static,
        QueryC: CustomQuery + DeserializeOwned + 'static,
    {
        bail!("no sudo on the Stargate module")
    }
}

impl Stargate for DidStargate {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_query_did_bytes() {
        assert_eq!(
            read_query_did(&[0x0a, 3, b'm', b'e', b'1']),
            Some("me1".to_string())
        );
        let long = "m".repeat(200);
        let mut bytes = vec![0x0a, 0xc8, 0x01];
        bytes.extend_from_slice(long.as_bytes());
        assert_eq!(read_query_did(&bytes), Some(long));
    }

    #[test]
    fn refuses_bad_query_did_bytes() {
        assert_eq!(read_query_did(&[]), None);
        assert_eq!(read_query_did(&[0x12, 1, b'x']), None, "wrong field");
        assert_eq!(read_query_did(&[0x0a, 2, b'x']), None, "short");
        assert_eq!(
            read_query_did(&[0x0a, 1, b'x', b'y']),
            None,
            "trailing bytes"
        );
        assert_eq!(read_query_did(&[0x0a, 0x80]), None, "unterminated varint");
        assert_eq!(read_query_did(&[0x0a, 2, 0xff, 0xfe]), None, "not UTF-8");
    }

    #[test]
    fn proto_json_escapes_and_keeps_field_order() {
        let mut record = DidRecord::active("1", 2, "ken");
        record.pubkey = r#"{"key":"A"}"#.to_string();
        assert_eq!(
            record.proto_json("me1x"),
            r#"{"info":{"did":"1","address":"me1x","pubkey":"{\"key\":\"A\"}","status":"DID_STATUS_ACTIVE","regionId":"ken","kycLevel":"KYC_LEVEL_TWO","sub_account":""}}"#
        );
    }

    #[test]
    fn level_names() {
        let names: Vec<_> = (0..=6).map(kyc_level_name).collect();
        assert_eq!(
            names,
            [
                "KYC_LEVEL_NONE",
                "KYC_LEVEL_ONE",
                "KYC_LEVEL_TWO",
                "KYC_LEVEL_THREE",
                "KYC_LEVEL_FOUR",
                "KYC_LEVEL_FIVE",
                "KYC_LEVEL_NONE"
            ]
        );
    }
}
