//! `golden/merkle-v2.json`: version 2 payout-tree vectors (leaf bytes and
//! values, the padding value, an inner node, a root, every proof of small
//! trees, tree split bytes and hashes) that `@tabai/shared` checks byte for
//! byte. The version 1 file, `golden/merkle.json`, is left exactly as it was.
//!
//! To regenerate after an intended change:
//!
//! ```text
//! TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden_v2
//! ```

use std::path::PathBuf;

use cosmwasm_std::{Api, CanonicalAddr, HexBinary, Uint128};
use cw_multi_test::MockApiBech32;
use serde_json::{json, Value as Json};
use sha2::{Digest, Sha256};
use tab_merkle::v2::{self, Value};
use tab_merkle::{depth, Hash, LeafLine};

fn hex(bytes: &[u8]) -> String {
    HexBinary::from(bytes).to_hex()
}

/// One leaf's fields, owned.
struct Line {
    address: String,
    did: String,
    amount: Uint128,
    note: Hash,
}

impl Line {
    fn leaf(&self, round_id: u64, split_version: u32, index: u32) -> LeafLine<'_> {
        LeafLine {
            round_id,
            split_version,
            index,
            address: &self.address,
            did: &self.did,
            amount: self.amount,
            note_hash: &self.note,
        }
    }

    fn json(&self) -> Json {
        json!({
            "address": self.address,
            "did": self.did,
            "amount": self.amount.to_string(),
            "note_hash": hex(&self.note),
        })
    }
}

fn lines(api: &MockApiBech32, count: u32) -> Vec<Line> {
    (0..count)
        .map(|i| Line {
            address: if i == 3 {
                // A 32-byte (contract-length) address among 20-byte ones.
                api.addr_make(&format!("payee {i}")).into_string()
            } else {
                let digest = Sha256::digest(format!("payee {i}").as_bytes());
                api.addr_humanize(&CanonicalAddr::from(&digest[..20]))
                    .unwrap()
                    .into_string()
            },
            did: format!("26121{:08}", 1_000 + i),
            amount: Uint128::new(1_000_000 * (i as u128 + 1)),
            note: Sha256::digest(format!("task {i}").as_bytes()).into(),
        })
        .collect()
}

fn value_json(value: &Value) -> Json {
    json!({
        "hash_hex": hex(&value.hash),
        "sum": value.sum.to_string(),
        "value_hex": hex(&value.to_bytes()),
    })
}

fn render() -> String {
    let api = MockApiBech32::new("me");
    let note: Hash = Sha256::digest(b"water point repair").into();
    let leaf_cases = vec![
        (
            "a first leaf",
            7u64,
            1u32,
            0u32,
            Line {
                address: api.addr_make("payee a").into_string(),
                did: "2612130000001".into(),
                amount: Uint128::new(150_000_000),
                note,
            },
        ),
        (
            "largest numbers the types allow",
            u64::MAX,
            u32::MAX,
            u32::MAX,
            Line {
                address: api.addr_make("payee b").into_string(),
                did: "did:me:2612130000002".into(),
                amount: Uint128::MAX,
                note: [0xff; 32],
            },
        ),
        (
            "smallest numbers",
            0,
            0,
            0,
            Line {
                address: api.addr_make("payee c").into_string(),
                did: "1".into(),
                amount: Uint128::new(1),
                note: [0; 32],
            },
        ),
    ];
    let leaves: Vec<Json> = leaf_cases
        .iter()
        .map(|(name, round_id, version, index, line)| {
            let leaf = line.leaf(*round_id, *version, *index);
            json!({
                "name": name,
                "round_id": round_id.to_string(),
                "split_version": version.to_string(),
                "index": index.to_string(),
                "line": line.json(),
                "leaf_bytes_hex": hex(&v2::leaf_bytes(&leaf)),
                "leaf": value_json(&v2::leaf(&leaf)),
            })
        })
        .collect();

    let left = Value {
        hash: [0x11; 32],
        sum: 5,
    };
    let right = Value {
        hash: [0x22; 32],
        sum: 7,
    };
    let node = v2::node(&left, &right).unwrap();
    let max_left = Value {
        hash: [0x33; 32],
        sum: u128::MAX,
    };

    let (round_id, version) = (42u64, 3u32);
    let trees: Vec<Json> = [1u32, 2, 3, 4, 5, 8, 13]
        .iter()
        .map(|&count| {
            let tree_lines = lines(&api, count);
            let values: Vec<Value> = tree_lines
                .iter()
                .enumerate()
                .map(|(i, line)| v2::leaf(&line.leaf(round_id, version, i as u32)))
                .collect();
            let levels = v2::levels(&values).unwrap();
            let top = v2::top(&levels).unwrap();
            let total = Uint128::new(top.sum);
            assert_eq!(total, tree_lines.iter().map(|l| l.amount).sum::<Uint128>());
            let root = v2::root_of(&top.hash, total);
            let proofs: Vec<Json> = (0..count)
                .map(|i| {
                    let proof = v2::proof(&levels, i).unwrap();
                    assert!(v2::verify(
                        &root,
                        total,
                        count,
                        &values[i as usize],
                        i,
                        &proof
                    ));
                    json!(proof.iter().map(|v| hex(&v.to_bytes())).collect::<Vec<_>>())
                })
                .collect();
            json!({
                "round_id": round_id.to_string(),
                "split_version": version.to_string(),
                "line_count": count.to_string(),
                "depth": depth(count).to_string(),
                "lines": tree_lines.iter().map(Line::json).collect::<Vec<_>>(),
                "leaf_values_hex": values.iter().map(|v| hex(&v.to_bytes())).collect::<Vec<_>>(),
                "top": value_json(&top),
                "total": total.to_string(),
                "root_bytes_hex": hex(&v2::root_bytes(&top.hash, total)),
                "root_hex": hex(&root),
                "proofs_hex": proofs,
                "tree_split_bytes_text": String::from_utf8(v2::tree_split_bytes(round_id, version, &root, count, total)).unwrap(),
                "tree_split_hash_hex": hex(&v2::tree_split_hash(round_id, version, &root, count, total)),
            })
        })
        .collect();

    let file = json!({
        "schema": "tab-merkle vectors v2",
        "generated_by": "TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden_v2",
        "value_format": "a subtree's value is 48 bytes: its 32-byte hash, then the sum of the amounts below it as a 16-byte big-endian number",
        "leaf_format": "SHA-256 of 153 bytes: 0x00, the 24 ASCII bytes `tab-on-me/merkle-leaf/v2`, round id (u64 big-endian), split version (u32 BE), leaf index (u32 BE), amount (u128 BE), SHA-256 of the address's UTF-8 bytes, SHA-256 of the DID's UTF-8 bytes, the 32-byte note hash; the leaf's sum is its amount",
        "node_format": "SHA-256 of 97 bytes: 0x03, the left child's value (48 bytes), the right child's value (48 bytes); its sum is the two sums added, and a sum past u128 makes the tree invalid; children in index order, never sorted",
        "empty_format": "SHA-256 of 0x02 and the ASCII bytes `tab-on-me/merkle-empty/v2`, sum 0; each odd level is padded on the right with the empty subtree of that level (empty(k + 1) = node(empty(k), empty(k)), sum 0)",
        "root_format": "SHA-256 of 73 bytes: 0x04, the 24 ASCII bytes `tab-on-me/merkle-root/v2`, the top value's hash (the top node, or the leaf of a one-line tree), the total (u128 BE); the top value's sum must equal the total",
        "proof_format": "the depth(line_count) = ceil(log2 line_count) sibling values (48 bytes each) from the leaf up; bit k of the index set means the sibling at level k is on the left",
        "tree_split_format": "lines `tab-on-me/merkle-split/v2`, round id, split version, root hex, line count, total, joined by \\n with no trailing newline; hash = SHA-256 of the bytes",
        "integers": "every integer is a decimal string",
        "empty": value_json(&v2::empty()),
        "node_example": {
            "left": value_json(&left),
            "right": value_json(&right),
            "node_bytes_hex": hex(&v2::node_bytes(&left, &right)),
            "node": value_json(&node),
        },
        "overflow_example": {
            "left": value_json(&max_left),
            "right": value_json(&right),
            "note": "the sums pass u128, so no tree may hold this node and no proof through it verifies",
        },
        "leaves": leaves,
        "trees": trees,
    });
    format!("{}\n", serde_json::to_string_pretty(&file).unwrap())
}

#[test]
fn merkle_v2_vectors_match_the_tracked_file() {
    let fresh = render();
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("merkle-v2.json");
    if std::env::var_os("TAB_TYPES_WRITE_GOLDEN").is_some() {
        std::fs::write(&path, &fresh).unwrap();
        return;
    }
    let tracked = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        tracked == fresh,
        "{} is missing or out of date; regenerate with TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden_v2",
        path.display()
    );
}

#[test]
fn the_version_1_file_is_untouched() {
    // The published mainnet round 1 tree is version 1: its vectors must never change.
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("merkle.json");
    let tracked = std::fs::read_to_string(path).unwrap();
    let digest: [u8; 32] = Sha256::digest(tracked.as_bytes()).into();
    let digest = HexBinary::from(digest).to_hex();
    assert_eq!(digest, V1_GOLDEN_SHA256, "golden/merkle.json changed");
}

/// SHA-256 of `golden/merkle.json` as committed before version 2 existed.
const V1_GOLDEN_SHA256: &str = "97d96d311acdae00125b7ae1550ccd30d426060629698115cfb13f2a7ca1a652";
