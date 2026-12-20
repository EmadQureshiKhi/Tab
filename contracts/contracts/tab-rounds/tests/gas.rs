//! Gas sanity for 50 lines, the most one `append_lines` or `pay` handles.
//!
//! The multi-test harness has no gas meter, so these tests call the contract's
//! entry points directly over a counting store and a counting ME ID querier,
//! and bound the work that costs gas on chain: ME ID reads, store reads and
//! writes, messages and outputs. The work of a call must not grow with the
//! size of the round. The figures are then turned into an estimate with the
//! Cosmos SDK's KV gas table and the probe's measured `multi_send` cost; this is
//! an estimate, not a measurement, and the real figure comes from a testnet run.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::marker::PhantomData;

use cosmwasm_std::testing::{mock_env, mock_info, MockStorage};
use cosmwasm_std::{
    coins, from_json, Binary, ContractResult, CosmosMsg, Empty, Env, HexBinary, Order, OwnedDeps,
    Querier, QuerierResult, QueryRequest, Record, Response, Storage, SystemResult, Timestamp,
    Uint128,
};
use tab_merkle::{self as merkle, v2, Hash, LeafLine};
use tab_rounds::contract::{execute, instantiate};
use tab_testing::{DidRecord, MeApi, DID_NOT_FOUND_ERROR, HOME_REGION, UMEC};
use tab_types::rounds::{
    ClaimInput, ClaimResult, ExecuteMsg, InstantiateMsg, LineInput, PayResult, RoundMode,
    MAX_CLAIMS_PER_CALL,
};
use tab_types::MeMsg;

// ------------------------------------------------------------------ counting store and querier

#[derive(Default)]
struct CountingStorage {
    inner: MockStorage,
    reads: Cell<u64>,
    read_bytes: Cell<u64>,
    iterated: Cell<u64>,
    writes: u64,
    write_bytes: u64,
    deletes: u64,
}

#[derive(Debug, PartialEq)]
struct Work {
    reads: u64,
    read_bytes: u64,
    iterated: u64,
    writes: u64,
    write_bytes: u64,
    deletes: u64,
    did_reads: u64,
}

impl CountingStorage {
    fn reset(&mut self) {
        self.reads.set(0);
        self.read_bytes.set(0);
        self.iterated.set(0);
        self.writes = 0;
        self.write_bytes = 0;
        self.deletes = 0;
    }
}

impl Storage for CountingStorage {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        let value = self.inner.get(key);
        self.reads.set(self.reads.get() + 1);
        let bytes = key.len() + value.as_ref().map_or(0, Vec::len);
        self.read_bytes.set(self.read_bytes.get() + bytes as u64);
        value
    }

    fn range<'a>(
        &'a self,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        order: Order,
    ) -> Box<dyn Iterator<Item = Record> + 'a> {
        let items: Vec<Record> = self.inner.range(start, end, order).collect();
        self.iterated.set(self.iterated.get() + items.len() as u64);
        let bytes: usize = items.iter().map(|(k, v)| k.len() + v.len()).sum();
        self.read_bytes.set(self.read_bytes.get() + bytes as u64);
        Box::new(items.into_iter())
    }

    fn set(&mut self, key: &[u8], value: &[u8]) {
        self.writes += 1;
        self.write_bytes += (key.len() + value.len()) as u64;
        self.inner.set(key, value);
    }

    fn remove(&mut self, key: &[u8]) {
        self.deletes += 1;
        self.inner.remove(key);
    }
}

/// Answers `/metaearth.did.Query/Did` from a table, as the chain does, and counts reads.
#[derive(Default)]
struct DidQuerier {
    records: BTreeMap<String, String>,
    reads: Cell<u64>,
}

impl Querier for DidQuerier {
    fn raw_query(&self, bin_request: &[u8]) -> QuerierResult {
        let request: QueryRequest<Empty> = from_json(bin_request).unwrap();
        let QueryRequest::Stargate { path, data } = request else {
            panic!("the contract only reads ME ID");
        };
        assert_eq!(path, me_id::DID_QUERY_PATH);
        // `0x0a`, a one-byte length (addresses are short) and the address.
        let data = data.as_slice();
        assert_eq!((data[0], data[1] as usize), (0x0a, data.len() - 2));
        let address = String::from_utf8(data[2..].to_vec()).unwrap();
        self.reads.set(self.reads.get() + 1);
        match self.records.get(&address) {
            Some(json) => SystemResult::Ok(ContractResult::Ok(Binary::from(json.as_bytes()))),
            None => SystemResult::Ok(ContractResult::Err(DID_NOT_FOUND_ERROR.to_string())),
        }
    }
}

type Deps = OwnedDeps<CountingStorage, MeApi, DidQuerier>;

struct Draft {
    round_id: u64,
    appends: Vec<Work>,
    seal: Work,
    split_hash: HexBinary,
}

struct Bench {
    deps: Deps,
    env: Env,
    creator: String,
    approvers: Vec<String>,
    payees: Vec<String>,
}

impl Bench {
    fn new(max_chunk: u32, payees: usize) -> Self {
        let api = MeApi::new();
        let mut querier = DidQuerier::default();
        let mut person = |name: &str, did: String, level: u8| -> String {
            let address = api.account(name).into_string();
            let record = DidRecord::active(&did, level, HOME_REGION);
            querier
                .records
                .insert(address.clone(), record.proto_json(&address));
            address
        };
        let creator = person("creator", "2612170000000".into(), 2);
        let approvers: Vec<String> = (1..=3)
            .map(|i| person(&format!("steward-{i}"), format!("261217100000{i}"), 2))
            .collect();
        let payees: Vec<String> = (0..payees)
            .map(|i| person(&format!("payee-{i}"), format!("26121720{i:05}"), 1))
            .collect();
        let mut env = mock_env();
        env.block.time = Timestamp::from_seconds(1_797_120_000);
        env.contract.address = api.long_address("tab-rounds");
        let mut deps = OwnedDeps {
            storage: CountingStorage::default(),
            api,
            querier,
            custom_query_type: PhantomData,
        };
        instantiate(
            deps.as_mut(),
            env.clone(),
            mock_info(&creator, &[]),
            InstantiateMsg { max_chunk },
        )
        .unwrap();
        Bench {
            deps,
            env,
            creator,
            approvers,
            payees,
        }
    }

    fn run(&mut self, sender: &str, funds: u128, msg: ExecuteMsg) -> (Response<MeMsg>, Work) {
        self.deps.storage.reset();
        self.deps.querier.reads.set(0);
        let funds = if funds == 0 {
            vec![]
        } else {
            coins(funds, UMEC)
        };
        let response = execute(
            self.deps.as_mut(),
            self.env.clone(),
            mock_info(sender, &funds),
            msg,
        )
        .unwrap();
        let s = &self.deps.storage;
        let work = Work {
            reads: s.reads.get(),
            read_bytes: s.read_bytes.get(),
            iterated: s.iterated.get(),
            writes: s.writes,
            write_bytes: s.write_bytes,
            deletes: s.deletes,
            did_reads: self.deps.querier.reads.get(),
        };
        (response, work)
    }

    /// A round over every payee at one MEC each, sealed and approved by two of three.
    fn approved_round(&mut self) -> (u64, Vec<Work>) {
        let draft = self.drafted_round();
        self.approve(draft.round_id, &draft.split_hash);
        (draft.round_id, draft.appends)
    }

    /// A round over every payee at one MEC each, proposed, appended in calls of 50 and sealed.
    fn drafted_round(&mut self) -> Draft {
        let creator = self.creator.clone();
        let pool = self.payees.len() as u128 * 100_000_000;
        self.run(
            &creator,
            pool,
            ExecuteMsg::CreateRound {
                region: HOME_REGION.into(),
                min_kyc: None,
                denom: UMEC.into(),
                approvers: self.approvers.clone(),
                quorum: 2,
                approve_by: 1_797_120_000 + 86_400,
                pay_by: 1_797_120_000 + 7 * 86_400,
                refund_to: creator.clone(),
                title: "gas".into(),
                purpose_hash: HexBinary::from([1u8; 32]),
                mode: None,
            },
        );
        let round_id = 1;
        self.run(
            &creator,
            0,
            ExecuteMsg::ProposeSplit {
                round_id,
                records_hash: HexBinary::from([2u8; 32]),
                draft_hash: HexBinary::from([3u8; 32]),
            },
        );
        let mut appends = Vec::new();
        for chunk in self.payees.clone().chunks(50) {
            let lines = chunk
                .iter()
                .map(|address| LineInput {
                    address: address.clone(),
                    amount: Uint128::new(100_000_000),
                    note_hash: HexBinary::from([4u8; 32]),
                })
                .collect();
            let (_, work) = self.run(&creator, 0, ExecuteMsg::AppendLines { round_id, lines });
            appends.push(work);
        }
        let (sealed, seal) = self.run(&creator, 0, ExecuteMsg::SealSplit { round_id });
        let split_hash = sealed.events[0]
            .attributes
            .iter()
            .find(|a| a.key == "split_hash")
            .map(|a| HexBinary::from_hex(&a.value).unwrap())
            .unwrap();
        Draft {
            round_id,
            appends,
            seal,
            split_hash,
        }
    }

    fn approve(&mut self, round_id: u64, split_hash: &HexBinary) {
        for approver in self.approvers.clone().iter().take(2) {
            self.run(
                approver,
                0,
                ExecuteMsg::ApproveSplit {
                    round_id,
                    split_hash: split_hash.clone(),
                },
            );
        }
    }

    fn pay(&mut self, round_id: u64) -> (Vec<MeMsg>, PayResult, Work) {
        let keeper = self.creator.clone();
        let (response, work) = self.run(
            &keeper,
            0,
            ExecuteMsg::Pay {
                round_id,
                limit: None,
            },
        );
        let result: PayResult = from_json(response.data.as_ref().unwrap()).unwrap();
        let msgs = response
            .messages
            .into_iter()
            .map(|sub| match sub.msg {
                CosmosMsg::Custom(msg) => msg,
                other => panic!("pay sends only multi_send, got {other:?}"),
            })
            .collect();
        (msgs, result, work)
    }

    /// A Merkle-mode round over every payee at one MEC each, sealed with a
    /// version 1 tree and approved; returns the round id and every leaf's
    /// claim with its proof.
    fn approved_tree(&mut self) -> (u64, Vec<ClaimInput>) {
        self.approved_tree_version(1)
    }

    /// As [`Bench::approved_tree`], with a tree of `version`.
    fn approved_tree_version(&mut self, version: u32) -> (u64, Vec<ClaimInput>) {
        let creator = self.creator.clone();
        let pool = self.payees.len() as u128 * 100_000_000;
        self.run(
            &creator,
            pool,
            ExecuteMsg::CreateRound {
                region: HOME_REGION.into(),
                min_kyc: None,
                denom: UMEC.into(),
                approvers: self.approvers.clone(),
                quorum: 2,
                approve_by: 1_797_120_000 + 86_400,
                pay_by: 1_797_120_000 + 7 * 86_400,
                refund_to: creator.clone(),
                title: "gas".into(),
                purpose_hash: HexBinary::from([1u8; 32]),
                mode: Some(RoundMode::Merkle),
            },
        );
        let round_id = 1;
        self.run(
            &creator,
            0,
            ExecuteMsg::ProposeSplit {
                round_id,
                records_hash: HexBinary::from([2u8; 32]),
                draft_hash: HexBinary::from([3u8; 32]),
            },
        );
        let note = [4u8; 32];
        let dids: Vec<String> = (0..self.payees.len())
            .map(|i| format!("26121720{i:05}"))
            .collect();
        let lines: Vec<LeafLine> = self
            .payees
            .iter()
            .zip(&dids)
            .enumerate()
            .map(|(index, (address, did))| LeafLine {
                round_id,
                split_version: 1,
                index: index as u32,
                address,
                did,
                amount: Uint128::new(100_000_000),
                note_hash: &note,
            })
            .collect();
        let count = lines.len() as u32;
        let (seal, proofs): (ExecuteMsg, Vec<Vec<HexBinary>>) = if version == 1 {
            let leaves: Vec<Hash> = lines.iter().map(merkle::leaf_hash).collect();
            let levels = merkle::levels(&leaves);
            let root = merkle::root(&leaves).unwrap();
            let proofs = (0..count)
                .map(|i| {
                    merkle::proof(&levels, i)
                        .unwrap()
                        .into_iter()
                        .map(HexBinary::from)
                        .collect()
                })
                .collect();
            let seal = ExecuteMsg::SealTree {
                round_id,
                root: HexBinary::from(root),
                line_count: count,
                total: Uint128::new(pool),
                tree_version: None,
                top_hash: None,
            };
            (seal, proofs)
        } else {
            let leaves: Vec<v2::Value> = lines.iter().map(v2::leaf).collect();
            let levels = v2::levels(&leaves).unwrap();
            let top = v2::top(&levels).unwrap();
            let proofs = (0..count)
                .map(|i| {
                    v2::proof(&levels, i)
                        .unwrap()
                        .into_iter()
                        .map(|value| HexBinary::from(value.to_bytes().as_slice()))
                        .collect()
                })
                .collect();
            let seal = ExecuteMsg::SealTree {
                round_id,
                root: HexBinary::from(v2::root_of(&top.hash, Uint128::new(pool))),
                line_count: count,
                total: Uint128::new(pool),
                tree_version: Some(version),
                top_hash: Some(HexBinary::from(top.hash)),
            };
            (seal, proofs)
        };
        let (sealed, _) = self.run(&creator, 0, seal);
        let split_hash = sealed.events[0]
            .attributes
            .iter()
            .find(|a| a.key == "split_hash")
            .map(|a| HexBinary::from_hex(&a.value).unwrap())
            .unwrap();
        self.approve(round_id, &split_hash);
        let claims = self
            .payees
            .iter()
            .zip(dids)
            .zip(proofs)
            .enumerate()
            .map(|(index, ((address, did), proof))| ClaimInput {
                index: index as u32,
                address: address.clone(),
                did,
                amount: Uint128::new(100_000_000),
                note_hash: HexBinary::from(note),
                proof,
            })
            .collect();
        (round_id, claims)
    }
}

// ------------------------------------------------------------------ the estimate

/// Cosmos SDK `KVGasConfig` defaults, which wasmd applies to contract storage.
const READ_FLAT: u64 = 1_000;
const READ_PER_BYTE: u64 = 3;
const WRITE_FLAT: u64 = 2_000;
const WRITE_PER_BYTE: u64 = 30;
const DELETE_FLAT: u64 = 1_000;
const ITER_NEXT_FLAT: u64 = 30;
/// Bytes wasmd puts before every contract key (a prefix byte and the 32-byte address).
const KEY_PREFIX: u64 = 33;
/// An execute that does nothing, measured on testnet (`limit_bench` with 0 records).
const BASE_EXECUTE: u64 = 166_012;
/// One `multi_send` output to a fresh account, measured on testnet (50 outputs: +1,424,368).
const PER_OUTPUT: u64 = 28_500;
/// A deliberately high bound for one `Did` read; the probe measured a found read
/// at about 2,300 gas more than a not-found one.
const PER_DID_READ: u64 = 10_000;

fn estimate(work: &Work, outputs: u64) -> u64 {
    let reads = work.reads + work.iterated;
    BASE_EXECUTE
        + reads * READ_FLAT
        + (work.read_bytes + work.reads * KEY_PREFIX) * READ_PER_BYTE
        + work.iterated * ITER_NEXT_FLAT
        + work.writes * WRITE_FLAT
        + (work.write_bytes + work.writes * KEY_PREFIX) * WRITE_PER_BYTE
        + work.deletes * DELETE_FLAT
        + work.did_reads * PER_DID_READ
        + outputs * PER_OUTPUT
}

fn outputs(msgs: &[MeMsg]) -> usize {
    msgs.iter()
        .map(|MeMsg::MultiSend { output, .. }| output.len())
        .sum()
}

/// The Cosmos SDK's `TxSizeCostPerByte` default: every byte of a transaction
/// costs this much before the contract runs. Claims carry their proofs, so
/// for `claim` this matters more than for any other message.
const TX_PER_BYTE: u64 = 10;
/// A deliberately high bound for one SHA-256 call of at most 153 bytes inside
/// the contract (3 compression blocks of a few thousand wasm operations each,
/// about 1,000 operations per SDK gas on wasmd 0.43).
const PER_HASH: u64 = 200;

/// SHA-256 calls to check one claim in a tree of depth `depth`: the address,
/// the DID, the leaf, then one inner node per proof hash. A version 2 claim
/// also hashes the root over the top hash and the total; every one of these
/// preimages (at most 153 bytes) is 2 or 3 compression blocks, as in version 1.
fn claim_hashes(depth: u32) -> u64 {
    3 + depth as u64
}

fn claim_hashes_v2(depth: u32) -> u64 {
    claim_hashes(depth) + 1
}

/// What one `claim` call costs and carries.
struct ClaimGas {
    work: Work,
    message_bytes: u64,
    storage_estimate: u64,
    hashing: u64,
    total: u64,
}

fn claim_gas(bench: &mut Bench, round_id: u64, claims: Vec<ClaimInput>, depth: u32) -> ClaimGas {
    claim_gas_with(bench, round_id, claims, claim_hashes(depth))
}

fn claim_gas_with(
    bench: &mut Bench,
    round_id: u64,
    claims: Vec<ClaimInput>,
    hashes_per_claim: u64,
) -> ClaimGas {
    let count = claims.len() as u64;
    let msg = ExecuteMsg::Claim { round_id, claims };
    let message_bytes = cosmwasm_std::to_json_vec(&msg).unwrap().len() as u64;
    let keeper = bench.creator.clone();
    let (response, work) = bench.run(&keeper, 0, msg);
    let result: ClaimResult = from_json(response.data.as_ref().unwrap()).unwrap();
    assert_eq!(result.paid_count as u64, count);
    let msgs: Vec<MeMsg> = response
        .messages
        .into_iter()
        .map(|sub| match sub.msg {
            CosmosMsg::Custom(msg) => msg,
            other => panic!("claim sends only multi_send, got {other:?}"),
        })
        .collect();
    assert_eq!(outputs(&msgs) as u64, count);
    let storage_estimate = estimate(&work, count);
    let hashing = count * hashes_per_claim * PER_HASH;
    let total = storage_estimate + hashing + message_bytes * TX_PER_BYTE;
    ClaimGas {
        work,
        message_bytes,
        storage_estimate,
        hashing,
        total,
    }
}

// ------------------------------------------------------------------ tests

#[test]
fn a_claim_of_fifty_over_five_thousand_leaves_stays_within_bounded_work() {
    let mut bench = Bench::new(100, 5_000);
    let (round_id, claims) = bench.approved_tree();
    assert_eq!(merkle::depth(5_000), 13);
    let first = claim_gas(
        &mut bench,
        round_id,
        claims[..MAX_CLAIMS_PER_CALL].to_vec(),
        13,
    );
    // One ME ID read per payee; per claim a claim-state, a paid-DID and a
    // paid-address read, then all three written; the round and the config
    // read, the round written.
    let w = &first.work;
    assert_eq!(w.did_reads, 50, "each payee read once");
    assert_eq!(w.writes, 50 * 3 + 1);
    assert_eq!(w.deletes, 0);
    assert_eq!(w.iterated, 0);
    assert!(w.reads <= 2 + 50 * 3, "{w:?}");
    // The last fifty leaves cost the same as the first: nothing grows with the tree.
    let last = claim_gas(
        &mut bench,
        round_id,
        claims[5_000 - MAX_CLAIMS_PER_CALL..].to_vec(),
        13,
    );
    assert_eq!(last.work.did_reads, w.did_reads);
    assert_eq!(last.work.writes, w.writes);
    assert_eq!(last.work.reads, w.reads);
    assert!(
        first.message_bytes < 80_000,
        "{} bytes",
        first.message_bytes
    );
    assert!(
        first.total < 5_000_000,
        "claim of 50: about {} gas",
        first.total
    );
    println!(
        "estimated gas: claim(50 of 5,000 leaves, depth 13) {} = storage and reads {} + hashing bound {} + {} message bytes x {TX_PER_BYTE}",
        first.total, first.storage_estimate, first.hashing, first.message_bytes
    );
}

#[test]
fn claim_work_grows_only_with_the_proof_length() {
    // The same 50 claims over trees of 50, 512 and 65,536 leaves would differ
    // only in proof hashes: storage work is identical.
    let mut small = Bench::new(100, 50);
    let (round_id, claims) = small.approved_tree();
    let fifty = claim_gas(&mut small, round_id, claims, merkle::depth(50));
    let mut bigger = Bench::new(100, 512);
    let (round_id, claims) = bigger.approved_tree();
    let of_512 = claim_gas(
        &mut bigger,
        round_id,
        claims[..MAX_CLAIMS_PER_CALL].to_vec(),
        merkle::depth(512),
    );
    assert_eq!(fifty.work.writes, of_512.work.writes);
    assert_eq!(fifty.work.did_reads, of_512.work.did_reads);
    assert_eq!(fifty.work.reads, of_512.work.reads);
    // Each extra proof level adds one 32-byte hash (66 JSON bytes) per claim.
    let levels = (merkle::depth(512) - merkle::depth(50)) as u64;
    assert_eq!(
        of_512.message_bytes - fifty.message_bytes,
        50 * levels * 67,
        "{} vs {}",
        of_512.message_bytes,
        fifty.message_bytes
    );
    // The largest tree, depth 16: the message and estimate still fit.
    let depth = merkle::MAX_TREE_DEPTH;
    let worst_bytes = of_512.message_bytes + 50 * (depth - merkle::depth(512)) as u64 * 67;
    let worst =
        of_512.storage_estimate + 50 * claim_hashes(depth) * PER_HASH + worst_bytes * TX_PER_BYTE;
    assert!(
        worst < 5_500_000,
        "claim of 50 at depth 16: about {worst} gas"
    );
    println!(
        "estimated gas: claim(50, depth 6) {}, claim(50, depth 9) {}, claim(50, depth 16) {worst} ({worst_bytes} bytes)",
        fifty.total, of_512.total
    );
}

#[test]
fn fifty_lines_stay_within_bounded_work() {
    let mut bench = Bench::new(100, 50);
    let (round_id, appends) = bench.approved_round();

    // append_lines: one ME ID read per payee; an address and a DID check per
    // line; then a line, its address, its DID and the round written.
    let append = &appends[0];
    assert_eq!(append.did_reads, 50);
    assert_eq!(append.writes, 50 * 3 + 1);
    assert_eq!(append.deletes, 0);
    assert!(append.reads <= 1 + 50 * 2, "{append:?}");
    let append_gas = estimate(append, 0);
    assert!(
        append_gas < 2_500_000,
        "append_lines of 50: about {append_gas} gas"
    );

    // pay: one read per payee, every line and the round written, one message.
    let (msgs, result, pay) = bench.pay(round_id);
    assert_eq!((result.paid_count, result.done), (50, true));
    assert_eq!(pay.did_reads, 50, "each payee read once");
    assert_eq!(pay.writes, 50 + 1);
    assert_eq!(pay.deletes, 0);
    assert!(pay.reads <= 2 + 50, "{pay:?}");
    assert_eq!(msgs.len(), 1);
    assert_eq!(outputs(&msgs), 50);
    let pay_gas = estimate(&pay, 50);
    assert!(pay_gas < 3_500_000, "pay of 50: about {pay_gas} gas");
    println!("estimated gas: append_lines(50) {append_gas}, pay(50) {pay_gas}");
}

#[test]
fn pay_lines_of_fifty_stays_within_bounded_work() {
    let mut bench = Bench::new(100, 50);
    let (round_id, _) = bench.approved_round();
    let keeper = bench.creator.clone();
    // Out of order, as a keeper paying around a stuck line would send them.
    let indices: Vec<u32> = (0..50).rev().collect();
    let (response, work) = bench.run(&keeper, 0, ExecuteMsg::PayLines { round_id, indices });
    let result: PayResult = from_json(response.data.as_ref().unwrap()).unwrap();
    assert_eq!((result.paid_count, result.done), (50, true));
    assert_eq!(work.did_reads, 50, "each payee read once");
    assert_eq!(work.writes, 50 + 1);
    assert!(work.reads <= 2 + 50, "{work:?}");
    assert_eq!(response.messages.len(), 1);
    let pay_lines_gas = estimate(&work, 50);
    assert!(
        pay_lines_gas < 3_500_000,
        "pay_lines of 50: about {pay_lines_gas} gas"
    );
    println!("estimated gas: pay_lines(50) {pay_lines_gas}");
}

#[test]
fn the_work_of_a_call_does_not_grow_with_the_round() {
    let mut bench = Bench::new(100, 200);
    let (round_id, appends) = bench.approved_round();
    assert_eq!(appends.len(), 4);
    let first = &appends[0];
    for later in &appends[1..] {
        assert_eq!(later.did_reads, first.did_reads);
        assert_eq!(later.writes, first.writes);
        assert_eq!(later.reads, first.reads);
    }
    let mut pays = Vec::new();
    for _ in 0..4 {
        let (msgs, _, work) = bench.pay(round_id);
        assert_eq!(outputs(&msgs), 50);
        pays.push(work);
    }
    for later in &pays[1..] {
        assert_eq!(later.did_reads, 50);
        assert_eq!(later.writes, pays[0].writes);
        assert_eq!(later.reads, pays[0].reads);
    }
}

#[test]
fn sealing_and_redrafting_two_hundred_lines_stay_bounded() {
    let mut bench = Bench::new(100, 200);
    let draft = bench.drafted_round();

    // seal_split reads every line once, writes only the round and reads no ME ID.
    let seal = &draft.seal;
    assert_eq!(seal.did_reads, 0);
    assert_eq!(seal.iterated, 200);
    assert_eq!(seal.writes, 1);
    // Hashing the lines inside the contract is compute, which this estimate leaves out.
    let seal_gas = estimate(seal, 0);
    assert!(
        seal_gas < 1_500_000,
        "seal_split of 200: about {seal_gas} gas"
    );

    // A new proposal removes the 200 lines with their addresses and DIDs, nothing more.
    let creator = bench.creator.clone();
    let (_, propose) = bench.run(
        &creator,
        0,
        ExecuteMsg::ProposeSplit {
            round_id: draft.round_id,
            records_hash: HexBinary::from([5u8; 32]),
            draft_hash: HexBinary::from([6u8; 32]),
        },
    );
    assert_eq!(propose.did_reads, 0);
    assert_eq!(propose.deletes, 200 * 3);
    assert_eq!(propose.writes, 1);
    let propose_gas = estimate(&propose, 0);
    assert!(
        propose_gas < 2_000_000,
        "propose_split over 200 lines: about {propose_gas} gas"
    );
    println!("estimated gas: seal_split(200) {seal_gas}, propose_split over 200 {propose_gas}");
}

#[test]
fn outputs_are_chunked_with_exact_totals() {
    let mut bench = Bench::new(7, 50);
    let (round_id, _) = bench.approved_round();
    let (msgs, result, _) = bench.pay(round_id);
    assert_eq!(result.paid_count, 50);
    let sizes: Vec<usize> = msgs
        .iter()
        .map(|MeMsg::MultiSend { output, .. }| output.len())
        .collect();
    assert_eq!(sizes, vec![7, 7, 7, 7, 7, 7, 7, 1]);
    let mut grand = 0u128;
    for MeMsg::MultiSend { amount, output } in &msgs {
        let sum: u128 = output.iter().map(|o| o.amount[0].amount.u128()).sum();
        assert_eq!(amount, &coins(sum, UMEC), "input equals outputs");
        grand += sum;
    }
    assert_eq!(grand, 50 * 100_000_000);
}

#[test]
fn a_version_2_claim_of_fifty_costs_the_same_storage_work_and_more_bytes() {
    // The same 50 claims over trees of 512 leaves in both versions: storage
    // work and ME ID reads are identical; each proof element carries 16 more
    // bytes (32 more hex digits), and one more hash checks the root.
    let mut one = Bench::new(100, 512);
    let (round_id, claims) = one.approved_tree();
    let depth = merkle::depth(512);
    let first = claim_gas(
        &mut one,
        round_id,
        claims[..MAX_CLAIMS_PER_CALL].to_vec(),
        depth,
    );
    let mut two = Bench::new(100, 512);
    let (round_id, claims) = two.approved_tree_version(2);
    let second = claim_gas_with(
        &mut two,
        round_id,
        claims[..MAX_CLAIMS_PER_CALL].to_vec(),
        claim_hashes_v2(depth),
    );
    assert_eq!(first.work, second.work);
    assert_eq!(
        second.message_bytes - first.message_bytes,
        50 * depth as u64 * 32,
        "{} vs {}",
        second.message_bytes,
        first.message_bytes
    );
    // The largest tree, depth 16: each element is 96 hex digits plus quotes and a comma.
    let max = merkle::MAX_TREE_DEPTH;
    let worst_bytes = second.message_bytes + 50 * (max - depth) as u64 * 99;
    let worst =
        second.storage_estimate + 50 * claim_hashes_v2(max) * PER_HASH + worst_bytes * TX_PER_BYTE;
    assert!(worst_bytes < 100_000, "{worst_bytes} bytes");
    assert!(
        worst < 5_500_000,
        "version 2 claim of 50 at depth 16: about {worst} gas"
    );
    println!(
        "estimated gas: version 2 claim(50, depth 9) {} ({} bytes), claim(50, depth 16) {worst} ({worst_bytes} bytes)",
        second.total, second.message_bytes
    );
}

#[test]
fn closing_a_round_of_fifty_contributors_stays_within_bounded_work() {
    use tab_types::rounds::MAX_FUNDERS;
    let mut bench = Bench::new(100, 1);
    let creator = bench.creator.clone();
    bench.run(
        &creator,
        1_000_000,
        ExecuteMsg::CreateRound {
            region: HOME_REGION.into(),
            min_kyc: None,
            denom: UMEC.into(),
            approvers: bench.approvers.clone(),
            quorum: 2,
            approve_by: 1_797_120_000 + 86_400,
            pay_by: 1_797_120_000 + 7 * 86_400,
            refund_to: creator.clone(),
            title: "gas".into(),
            purpose_hash: HexBinary::from([1u8; 32]),
            mode: None,
        },
    );
    let funders: Vec<String> = (1..MAX_FUNDERS)
        .map(|i| bench.deps.api.account(&format!("funder-{i}")).into_string())
        .collect();
    let mut fund_work = Vec::new();
    for funder in &funders {
        let (_, work) = bench.run(funder, 1_000_003, ExecuteMsg::Fund { round_id: 1 });
        fund_work.push(work);
    }
    // Funding reads and writes the round and one contribution, whatever the count.
    for work in &fund_work {
        assert_eq!((work.writes, work.iterated, work.did_reads), (2, 0, 0));
        assert_eq!(work.reads, fund_work[0].reads);
    }
    bench.env.block.time = Timestamp::from_seconds(1_797_120_000 + 86_400);
    let (response, work) = bench.run(&creator, 0, ExecuteMsg::CloseRound { round_id: 1 });
    let msgs: Vec<MeMsg> = response
        .messages
        .into_iter()
        .map(|sub| match sub.msg {
            CosmosMsg::Custom(msg) => msg,
            other => panic!("a pro rata close sends only multi_send, got {other:?}"),
        })
        .collect();
    assert_eq!(outputs(&msgs), MAX_FUNDERS as usize);
    assert_eq!(work.did_reads, 0, "an exit reads no ME ID");
    assert_eq!(work.iterated, MAX_FUNDERS as u64);
    assert_eq!(work.writes, MAX_FUNDERS as u64 + 1);
    let close_gas = estimate(&work, MAX_FUNDERS as u64);
    assert!(
        close_gas < 3_500_000,
        "close of 50 contributors: about {close_gas} gas"
    );
    println!(
        "estimated gas: fund (new contributor) {}, close_round(50 contributors) {close_gas}",
        estimate(&fund_work[0], 0)
    );
}
