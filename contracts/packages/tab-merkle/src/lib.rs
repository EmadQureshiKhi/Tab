//! Merkle payout trees: how a Merkle-mode round commits to thousands of payee
//! lines with one 32-byte root, and how a claim proves one line.
//!
//! Hashing is SHA-256 throughout, with a one-byte tag in front of every
//! preimage so a leaf, an inner node and the padding can never be mistaken for
//! one another:
//!
//! - Leaf (tag `0x00`, always 153 bytes): `0x00`, the 24 ASCII bytes
//!   `tab-on-me/merkle-leaf/v1`, the round id (u64 big-endian), the split
//!   version (u32 BE), the leaf index (u32 BE), the amount in base units
//!   (u128 BE), SHA-256 of the payee address (its UTF-8 bech32 text, as the
//!   chain normalises it), SHA-256 of the payee's DID (UTF-8), and the line's
//!   32-byte note hash. Every field is fixed-width, so two different lines can
//!   never share leaf bytes, and the index, round and version are inside the
//!   leaf, so a proof is good for one position of one split only.
//! - Inner node (tag `0x01`, 65 bytes): `0x01`, left child, right child. The
//!   tree is index-based: a node's children sit in index order, never sorted.
//! - Padding (tag `0x02`): SHA-256 of `0x02` and `tab-on-me/merkle-empty/v1`.
//!   A tree of `n` lines has depth `ceil(log2 n)` (0 for one line, whose root
//!   is its leaf); each level of odd length is padded on the right with the
//!   empty subtree of that level (`empty(0)` = the padding hash,
//!   `empty(k + 1) = node(empty(k), empty(k))`), which equals padding the
//!   leaves with the padding hash up to `2^depth`.
//!
//! A proof for leaf `index` is the `depth` sibling hashes from the leaf level
//! up. Verifying needs the line count, which fixes the depth, and refuses an
//! index at or past it, so padding positions can never be claimed.
//!
//! What approvers approve is the tree split hash: SHA-256 of the lines
//! `tab-on-me/merkle-split/v1`, round id, split version, root hex, line count
//! and total, joined by `\n` with no trailing newline.
//!
//! `golden/merkle.json` holds vectors that `@tabai/shared` checks byte for byte.
//!
//! This is tree version 1, the only version before tab-rounds 0.4.0. Its
//! root fixes the lines but not their total: approvers check the total by
//! rebuilding the tree. Version 2 ([`v2`]) adds a sum to every node and binds
//! the total into the root.

#![forbid(unsafe_code)]

pub mod v2;

use cosmwasm_std::{HexBinary, Uint128};
use sha2::{Digest, Sha256};

/// A 32-byte SHA-256 value.
pub type Hash = [u8; 32];

/// Domain of a leaf, after its tag byte.
pub const LEAF_DOMAIN: &str = "tab-on-me/merkle-leaf/v1";
/// Domain of the padding hash, after its tag byte.
pub const EMPTY_DOMAIN: &str = "tab-on-me/merkle-empty/v1";
/// First line of the tree split bytes approvers approve.
pub const TREE_SPLIT_DOMAIN: &str = "tab-on-me/merkle-split/v1";
/// First byte of a leaf preimage.
pub const LEAF_TAG: u8 = 0x00;
/// First byte of an inner node preimage.
pub const NODE_TAG: u8 = 0x01;
/// First byte of the padding preimage.
pub const EMPTY_TAG: u8 = 0x02;
/// Length of every leaf preimage.
pub const LEAF_BYTES_LEN: usize = 1 + 24 + 8 + 4 + 4 + 16 + 32 + 32 + 32;
/// Most lines one Merkle-mode round holds: 65,536, so a proof has at most 16 hashes.
pub const MAX_TREE_LINES: u32 = 1 << MAX_TREE_DEPTH;
/// Most hashes in one proof.
pub const MAX_TREE_DEPTH: u32 = 16;

/// One payout line as a leaf commits to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LeafLine<'a> {
    pub round_id: u64,
    pub split_version: u32,
    pub index: u32,
    /// The payee's bech32 address, as the chain normalises it.
    pub address: &'a str,
    /// The payee's DID when the tree was drafted; a claim pays only that DID.
    pub did: &'a str,
    pub amount: Uint128,
    /// SHA-256 of the line's note.
    pub note_hash: &'a Hash,
}

pub(crate) fn sha256(parts: &[&[u8]]) -> Hash {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

/// The 153 bytes a leaf hashes (see the module docs).
pub fn leaf_bytes(line: &LeafLine) -> [u8; LEAF_BYTES_LEN] {
    let mut out = [0u8; LEAF_BYTES_LEN];
    let mut at = 0;
    let mut put = |bytes: &[u8]| {
        out[at..at + bytes.len()].copy_from_slice(bytes);
        at += bytes.len();
    };
    put(&[LEAF_TAG]);
    put(LEAF_DOMAIN.as_bytes());
    put(&line.round_id.to_be_bytes());
    put(&line.split_version.to_be_bytes());
    put(&line.index.to_be_bytes());
    put(&line.amount.u128().to_be_bytes());
    put(&sha256(&[line.address.as_bytes()]));
    put(&sha256(&[line.did.as_bytes()]));
    put(line.note_hash);
    out
}

/// SHA-256 of [`leaf_bytes`].
pub fn leaf_hash(line: &LeafLine) -> Hash {
    sha256(&[&leaf_bytes(line)])
}

/// SHA-256 of `0x01 || left || right`.
pub fn node_hash(left: &Hash, right: &Hash) -> Hash {
    sha256(&[&[NODE_TAG], left, right])
}

/// The padding hash: SHA-256 of `0x02 || "tab-on-me/merkle-empty/v1"`.
pub fn empty_hash() -> Hash {
    sha256(&[&[EMPTY_TAG], EMPTY_DOMAIN.as_bytes()])
}

/// Depth of a tree of `line_count` lines: `ceil(log2 line_count)`, 0 for 0 or 1.
pub fn depth(line_count: u32) -> u32 {
    if line_count <= 1 {
        0
    } else {
        32 - (line_count - 1).leading_zeros()
    }
}

/// The root a leaf at `index` reaches through `proof` (siblings from the leaf up).
pub fn root_from_proof(leaf: &Hash, index: u32, proof: &[Hash]) -> Hash {
    let mut hash = *leaf;
    for (level, sibling) in proof.iter().enumerate() {
        hash = if (index >> level) & 1 == 0 {
            node_hash(&hash, sibling)
        } else {
            node_hash(sibling, &hash)
        };
    }
    hash
}

/// Whether `proof` places `leaf` at `index` of the tree of `line_count` lines with `root`:
/// the index is below the count, the proof has exactly `depth(line_count)` hashes,
/// and they lead to `root`.
pub fn verify(root: &Hash, line_count: u32, leaf: &Hash, index: u32, proof: &[Hash]) -> bool {
    index < line_count
        && proof.len() == depth(line_count) as usize
        && root_from_proof(leaf, index, proof) == *root
}

/// The bytes approvers approve for a tree: the lines `tab-on-me/merkle-split/v1`,
/// the round id, the split version, the root as lowercase hex, the line count and
/// the total, joined by `\n` with no trailing newline.
pub fn tree_split_bytes(
    round_id: u64,
    split_version: u32,
    root: &Hash,
    line_count: u32,
    total: Uint128,
) -> Vec<u8> {
    let root_hex = HexBinary::from(root.as_slice()).to_hex();
    [
        TREE_SPLIT_DOMAIN.to_string(),
        round_id.to_string(),
        split_version.to_string(),
        root_hex,
        line_count.to_string(),
        total.to_string(),
    ]
    .join("\n")
    .into_bytes()
}

/// SHA-256 of [`tree_split_bytes`]: the `split_hash` of a sealed Merkle-mode round.
pub fn tree_split_hash(
    round_id: u64,
    split_version: u32,
    root: &Hash,
    line_count: u32,
    total: Uint128,
) -> Hash {
    sha256(&[&tree_split_bytes(
        round_id,
        split_version,
        root,
        line_count,
        total,
    )])
}

/// Every level of the tree over `leaves`, from the leaves up to the root,
/// each odd level padded on the right with that level's empty subtree.
/// Empty for no leaves. For drafting tools and tests; the contract only verifies.
pub fn levels(leaves: &[Hash]) -> Vec<Vec<Hash>> {
    if leaves.is_empty() {
        return Vec::new();
    }
    let mut empty = empty_hash();
    let mut levels = vec![leaves.to_vec()];
    while levels.last().map_or(0, Vec::len) > 1 {
        let mut level = levels.last().cloned().unwrap_or_default();
        if level.len() % 2 == 1 {
            level.push(empty);
        }
        let next = level
            .chunks(2)
            .map(|pair| node_hash(&pair[0], &pair[1]))
            .collect();
        empty = node_hash(&empty, &empty);
        levels.push(next);
    }
    levels
}

/// The root over `leaves`, or `None` for no leaves.
pub fn root(leaves: &[Hash]) -> Option<Hash> {
    levels(leaves).last().map(|top| top[0])
}

/// The proof of leaf `index` in the tree whose [`levels`] are given, or `None` past the end.
pub fn proof(levels: &[Vec<Hash>], index: u32) -> Option<Vec<Hash>> {
    let count = levels.first()?.len();
    if index as usize >= count {
        return None;
    }
    let mut empty = empty_hash();
    let mut position = index as usize;
    let mut out = Vec::with_capacity(levels.len().saturating_sub(1));
    for level in &levels[..levels.len() - 1] {
        let sibling = position ^ 1;
        out.push(level.get(sibling).copied().unwrap_or(empty));
        position /= 2;
        empty = node_hash(&empty, &empty);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(index: u32, amount: u128) -> Hash {
        leaf_hash(&LeafLine {
            round_id: 3,
            split_version: 1,
            index,
            address: "me1payee",
            did: "2612170000001",
            amount: Uint128::new(amount),
            note_hash: &[7u8; 32],
        })
    }

    #[test]
    fn depth_is_the_ceiling_of_log2() {
        let cases = [
            (0, 0),
            (1, 0),
            (2, 1),
            (3, 2),
            (4, 2),
            (5, 3),
            (8, 3),
            (9, 4),
            (5_000, 13),
            (65_536, 16),
        ];
        for (count, want) in cases {
            assert_eq!(depth(count), want, "{count}");
        }
        assert_eq!(depth(MAX_TREE_LINES), MAX_TREE_DEPTH);
    }

    #[test]
    fn leaf_bytes_are_fixed_width_and_tagged() {
        let note = [9u8; 32];
        let a = LeafLine {
            round_id: 1,
            split_version: 2,
            index: 3,
            address: "me1a",
            did: "1",
            amount: Uint128::new(5),
            note_hash: &note,
        };
        let long = LeafLine {
            address: "me1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            did: "26121700000000000000",
            ..a
        };
        assert_eq!(leaf_bytes(&a).len(), LEAF_BYTES_LEN);
        assert_eq!(leaf_bytes(&long).len(), LEAF_BYTES_LEN);
        assert_eq!(leaf_bytes(&a)[0], LEAF_TAG);
        assert_eq!(&leaf_bytes(&a)[1..25], LEAF_DOMAIN.as_bytes());
        assert_ne!(leaf_hash(&a), leaf_hash(&LeafLine { index: 4, ..a }));
        assert_ne!(leaf_hash(&a), leaf_hash(&LeafLine { round_id: 2, ..a }));
        assert_ne!(
            leaf_hash(&a),
            leaf_hash(&LeafLine {
                split_version: 3,
                ..a
            })
        );
        assert_ne!(leaf_hash(&a), leaf_hash(&LeafLine { did: "2", ..a }));
        assert_ne!(
            leaf_hash(&a),
            leaf_hash(&LeafLine {
                amount: Uint128::new(6),
                ..a
            })
        );
    }

    #[test]
    fn every_proof_verifies_and_nothing_else_does() {
        for count in 1..=33u32 {
            let leaves: Vec<Hash> = (0..count).map(|i| line(i, 10 + i as u128)).collect();
            let levels = levels(&leaves);
            let top = root(&leaves).unwrap();
            assert_eq!(levels.len() as u32, depth(count) + 1, "{count}");
            for index in 0..count {
                let p = proof(&levels, index).unwrap();
                assert_eq!(p.len() as u32, depth(count));
                assert!(verify(&top, count, &leaves[index as usize], index, &p));
                // Another index, another count of the same depth's lie, a short proof.
                if count > 1 {
                    let other = (index + 1) % count;
                    assert!(!verify(&top, count, &leaves[index as usize], other, &p));
                    assert!(!verify(
                        &top,
                        count,
                        &leaves[index as usize],
                        index,
                        &p[1..]
                    ));
                }
                assert!(!verify(&top, count, &leaves[index as usize], count, &p));
            }
            assert!(proof(&levels, count).is_none());
        }
        assert!(root(&[]).is_none());
    }

    #[test]
    fn one_line_has_its_leaf_as_root_and_an_empty_proof() {
        let leaf = line(0, 1);
        assert_eq!(root(&[leaf]), Some(leaf));
        assert_eq!(proof(&levels(&[leaf]), 0), Some(vec![]));
        assert!(verify(&leaf, 1, &leaf, 0, &[]));
        assert!(!verify(&leaf, 1, &leaf, 1, &[]));
    }

    #[test]
    fn padding_never_proves_a_line() {
        // Three lines: position 3 is padding, and an inner node is not a leaf.
        let leaves = [line(0, 1), line(1, 2), line(2, 3)];
        let lv = levels(&leaves);
        let top = root(&leaves).unwrap();
        assert_eq!(lv[0].len(), 3);
        assert_eq!(lv[1][1], node_hash(&leaves[2], &empty_hash()));
        assert!(!verify(&top, 3, &empty_hash(), 3, &[leaves[2], lv[1][0]]));
        // Under a wrong (larger) count the padding would reach the root, which
        // is why the count is approved with the root and the contract never
        // takes a leaf hash from a claimant, only the line it hashes itself.
        assert!(verify(&top, 4, &empty_hash(), 3, &[leaves[2], lv[1][0]]));
        // An inner node presented as a leaf one level down cannot match: proof lengths are fixed.
        assert!(!verify(&top, 3, &lv[1][0], 0, &[lv[1][1]]));
    }

    #[test]
    fn tree_split_bytes_are_canonical() {
        let text = String::from_utf8(tree_split_bytes(
            7,
            2,
            &[0xab; 32],
            5_000,
            Uint128::new(123),
        ))
        .unwrap();
        assert_eq!(
            text,
            format!(
                "tab-on-me/merkle-split/v1\n7\n2\n{}\n5000\n123",
                "ab".repeat(32)
            )
        );
    }
}
