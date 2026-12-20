//! `tests/independent_vectors_v2.json`: version 2 vectors from a second
//! implementation of the format (`tests/independent_vectors_v2.py`, Python's
//! hashlib, written from `contracts/INTERFACES.md` alone). It pads the leaves
//! to `2^depth` with the padding value, the other form the format allows, so
//! it also checks that padding each odd level with that level's empty subtree
//! is the same tree. `@tabai/shared` checks the same file.

use std::path::PathBuf;

use cosmwasm_std::{HexBinary, Uint128};
use serde_json::Value as Json;
use tab_merkle::v2::{self, Value};
use tab_merkle::{Hash, LeafLine};

fn vectors() -> Json {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/independent_vectors_v2.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn text(v: &Json, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} is not text"))
        .to_string()
}

fn number<T: std::str::FromStr>(v: &Json, key: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    text(v, key).parse().unwrap()
}

fn hash(hex: &str) -> Hash {
    HexBinary::from_hex(hex)
        .unwrap()
        .as_slice()
        .try_into()
        .unwrap()
}

#[test]
fn the_padding_value_matches() {
    assert_eq!(
        HexBinary::from(v2::empty().to_bytes().as_slice()).to_hex(),
        text(&vectors(), "empty")
    );
}

#[test]
fn leaves_at_the_integer_and_length_limits_match() {
    for v in vectors()["leaves"].as_array().unwrap() {
        let note = hash(&text(v, "note"));
        let (address, did) = (text(v, "address"), text(v, "did"));
        let line = LeafLine {
            round_id: number(v, "round_id"),
            split_version: number(v, "split_version"),
            index: number(v, "index"),
            address: &address,
            did: &did,
            amount: Uint128::new(number(v, "amount")),
            note_hash: &note,
        };
        let name = text(v, "name");
        assert_eq!(
            HexBinary::from(v2::leaf_bytes(&line).as_slice()).to_hex(),
            text(v, "bytes"),
            "{name}"
        );
        assert_eq!(
            HexBinary::from(v2::leaf(&line).hash).to_hex(),
            text(v, "hash"),
            "{name}"
        );
    }
}

#[test]
fn tops_roots_split_hashes_and_last_proofs_match() {
    for v in vectors()["trees"].as_array().unwrap() {
        let round_id: u64 = number(v, "round_id");
        let version: u32 = number(v, "split_version");
        let count: u32 = number(v, "count");
        let lines = v["lines"].as_array().unwrap();
        assert_eq!(lines.len() as u32, count);
        let leaves: Vec<Value> = lines
            .iter()
            .enumerate()
            .map(|(i, l)| {
                let note = hash(&text(l, "note"));
                let (address, did) = (text(l, "address"), text(l, "did"));
                v2::leaf(&LeafLine {
                    round_id,
                    split_version: version,
                    index: i as u32,
                    address: &address,
                    did: &did,
                    amount: Uint128::new(number(l, "amount")),
                    note_hash: &note,
                })
            })
            .collect();
        let levels = v2::levels(&leaves).unwrap();
        let top = v2::top(&levels).unwrap();
        let total = Uint128::new(number(v, "total"));
        assert_eq!(top.sum, total.u128(), "{count}");
        assert_eq!(
            HexBinary::from(top.hash).to_hex(),
            text(v, "top"),
            "{count}"
        );
        let root = v2::root_of(&top.hash, total);
        assert_eq!(HexBinary::from(root).to_hex(), text(v, "root"), "{count}");
        assert_eq!(
            HexBinary::from(v2::tree_split_hash(round_id, version, &root, count, total)).to_hex(),
            text(v, "split_hash"),
            "{count}"
        );
        let want: Vec<Value> = v["last_proof"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| {
                Value::from_bytes(HexBinary::from_hex(h.as_str().unwrap()).unwrap().as_slice())
                    .unwrap()
            })
            .collect();
        assert_eq!(v2::proof(&levels, count - 1).unwrap(), want, "{count}");
        assert!(v2::verify(
            &root,
            total,
            count,
            &leaves[count as usize - 1],
            count - 1,
            &want
        ));
    }
}
