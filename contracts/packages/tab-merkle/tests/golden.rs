//! `golden/merkle.json`: Merkle payout-tree vectors (leaf bytes, leaf and
//! node hashes, the padding hash, roots, every proof of small trees, tree
//! split bytes and hashes) that `@tabai/shared` checks byte for byte.
//!
//! To regenerate after an intended change:
//!
//! ```text
//! TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden
//! ```

use std::path::PathBuf;

use cosmwasm_std::{Api, CanonicalAddr, HexBinary, Uint128};
use cw_multi_test::MockApiBech32;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tab_merkle::{
    self as merkle, depth, empty_hash, leaf_bytes, leaf_hash, node_hash, tree_split_bytes,
    tree_split_hash, Hash, LeafLine,
};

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

    fn json(&self) -> Value {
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
    let leaves: Vec<Value> = leaf_cases
        .iter()
        .map(|(name, round_id, version, index, line)| {
            let leaf = line.leaf(*round_id, *version, *index);
            json!({
                "name": name,
                "round_id": round_id.to_string(),
                "split_version": version.to_string(),
                "index": index.to_string(),
                "line": line.json(),
                "leaf_bytes_hex": hex(&leaf_bytes(&leaf)),
                "leaf_hash_hex": hex(&leaf_hash(&leaf)),
            })
        })
        .collect();

    let (round_id, version) = (42u64, 3u32);
    let trees: Vec<Value> = [1u32, 2, 3, 4, 5, 8, 13]
        .iter()
        .map(|&count| {
            let tree_lines = lines(&api, count);
            let hashes: Vec<Hash> = tree_lines
                .iter()
                .enumerate()
                .map(|(i, line)| leaf_hash(&line.leaf(round_id, version, i as u32)))
                .collect();
            let levels = merkle::levels(&hashes);
            let root = merkle::root(&hashes).unwrap();
            let total: Uint128 = tree_lines.iter().map(|l| l.amount).sum();
            let proofs: Vec<Value> = (0..count)
                .map(|i| {
                    let proof = merkle::proof(&levels, i).unwrap();
                    assert!(merkle::verify(&root, count, &hashes[i as usize], i, &proof));
                    json!(proof.iter().map(|h| hex(h)).collect::<Vec<_>>())
                })
                .collect();
            json!({
                "round_id": round_id.to_string(),
                "split_version": version.to_string(),
                "line_count": count.to_string(),
                "depth": depth(count).to_string(),
                "lines": tree_lines.iter().map(Line::json).collect::<Vec<_>>(),
                "leaf_hashes_hex": hashes.iter().map(|h| hex(h)).collect::<Vec<_>>(),
                "root_hex": hex(&root),
                "proofs_hex": proofs,
                "total": total.to_string(),
                "tree_split_bytes_text": String::from_utf8(tree_split_bytes(round_id, version, &root, count, total)).unwrap(),
                "tree_split_hash_hex": hex(&tree_split_hash(round_id, version, &root, count, total)),
            })
        })
        .collect();

    let file = json!({
        "schema": "tab-merkle vectors v1",
        "generated_by": "TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden",
        "leaf_format": "SHA-256 of 153 bytes: 0x00, the 24 ASCII bytes `tab-on-me/merkle-leaf/v1`, round id (u64 big-endian), split version (u32 BE), leaf index (u32 BE), amount (u128 BE), SHA-256 of the address's UTF-8 bytes, SHA-256 of the DID's UTF-8 bytes, the 32-byte note hash",
        "node_format": "SHA-256 of 0x01, left child (32 bytes), right child (32 bytes); children in index order, never sorted",
        "empty_format": "SHA-256 of 0x02 and the ASCII bytes `tab-on-me/merkle-empty/v1`; each odd level is padded on the right with the empty subtree of that level (empty(k + 1) = node(empty(k), empty(k)))",
        "proof_format": "the depth(line_count) = ceil(log2 line_count) sibling hashes from the leaf up; bit k of the index set means the sibling at level k is on the left",
        "tree_split_format": "lines `tab-on-me/merkle-split/v1`, round id, split version, root hex, line count, total, joined by \\n with no trailing newline; hash = SHA-256 of the bytes",
        "integers": "every integer is a decimal string",
        "empty_hash_hex": hex(&empty_hash()),
        "node_example": {
            "left_hex": hex(&[0x11; 32]),
            "right_hex": hex(&[0x22; 32]),
            "node_hash_hex": hex(&node_hash(&[0x11; 32], &[0x22; 32])),
        },
        "leaves": leaves,
        "trees": trees,
    });
    format!("{}\n", serde_json::to_string_pretty(&file).unwrap())
}

#[test]
fn merkle_vectors_match_the_tracked_file() {
    let fresh = render();
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("golden")
        .join("merkle.json");
    if std::env::var_os("TAB_TYPES_WRITE_GOLDEN").is_some() {
        std::fs::write(&path, &fresh).unwrap();
        return;
    }
    let tracked = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        tracked == fresh,
        "{} is missing or out of date; regenerate with TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-merkle --test golden",
        path.display()
    );
}
