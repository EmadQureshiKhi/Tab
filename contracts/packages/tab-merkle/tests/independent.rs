//! `tests/independent_vectors.json`: vectors from a second implementation of
//! the Merkle format (`tests/independent_vectors.py`, Python's hashlib, written
//! from `contracts/INTERFACES.md` alone). It pads the leaves to `2^depth` with
//! the padding hash, the other form the format allows, so it also checks that
//! padding each odd level with that level's empty subtree is the same tree.
//! `@tabai/shared` checks the same file.

use std::path::PathBuf;

use cosmwasm_std::{HexBinary, Uint128};
use serde_json::Value;
use tab_merkle::{
    self as merkle, empty_hash, leaf_bytes, leaf_hash, tree_split_hash, verify, Hash, LeafLine,
};

fn vectors() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/independent_vectors.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn text(v: &Value, key: &str) -> String {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} is not text"))
        .to_string()
}

fn number<T: std::str::FromStr>(v: &Value, key: &str) -> T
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
fn the_padding_hash_matches() {
    assert_eq!(
        HexBinary::from(empty_hash()).to_hex(),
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
            HexBinary::from(leaf_bytes(&line).as_slice()).to_hex(),
            text(v, "bytes"),
            "{name}"
        );
        assert_eq!(
            HexBinary::from(leaf_hash(&line)).to_hex(),
            text(v, "hash"),
            "{name}"
        );
    }
}

#[test]
fn roots_split_hashes_and_last_proofs_match() {
    for v in vectors()["trees"].as_array().unwrap() {
        let round_id: u64 = number(v, "round_id");
        let version: u32 = number(v, "split_version");
        let count: u32 = number(v, "count");
        let lines = v["lines"].as_array().unwrap();
        assert_eq!(lines.len() as u32, count);
        let leaves: Vec<Hash> = lines
            .iter()
            .enumerate()
            .map(|(i, l)| {
                let note = hash(&text(l, "note"));
                let (address, did) = (text(l, "address"), text(l, "did"));
                leaf_hash(&LeafLine {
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
        let root = merkle::root(&leaves).unwrap();
        assert_eq!(HexBinary::from(root).to_hex(), text(v, "root"), "{count}");
        let total = Uint128::new(number(v, "total"));
        assert_eq!(
            HexBinary::from(tree_split_hash(round_id, version, &root, count, total)).to_hex(),
            text(v, "split_hash"),
            "{count}"
        );
        let want: Vec<Hash> = v["last_proof"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| hash(h.as_str().unwrap()))
            .collect();
        let levels = merkle::levels(&leaves);
        assert_eq!(merkle::proof(&levels, count - 1).unwrap(), want, "{count}");
        assert!(verify(
            &root,
            count,
            &leaves[count as usize - 1],
            count - 1,
            &want
        ));
    }
}
