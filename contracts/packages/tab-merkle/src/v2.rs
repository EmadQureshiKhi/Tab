//! Version 2 payout trees: every node commits to the sum of the amounts
//! below it, and the root commits to the total, so the sealed root fixes the
//! total and no set of claims can pay more than it.
//!
//! Each subtree has a value of 48 bytes, its 32-byte hash followed by the sum
//! of the amounts below it as a 16-byte big-endian number. Every preimage
//! starts with its own tag byte, and the leaf, padding and root preimages
//! carry a version 2 domain, so nothing of a version 1 tree can pass for part
//! of a version 2 tree:
//!
//! - Leaf (tag `0x00`, 153 bytes): as version 1 with the 24 ASCII bytes
//!   `tab-on-me/merkle-leaf/v2` in place of `.../v1`. Its sum is its amount.
//! - Inner node (tag `0x03`, 97 bytes): `0x03`, the left child's value, the
//!   right child's value. Its sum is the two children's sums added, and a sum
//!   past `u128` makes the tree invalid. Children sit in index order.
//! - Padding (tag `0x02`): SHA-256 of `0x02` and `tab-on-me/merkle-empty/v2`,
//!   sum 0. Odd levels are padded on the right with that level's empty subtree
//!   (`empty(k + 1) = node(empty(k), empty(k))`, sum 0), as in version 1.
//! - Root (tag `0x04`, 73 bytes): `0x04`, `tab-on-me/merkle-root/v2`, the top
//!   value's hash (the top node, or the leaf of a one-line tree) and the total
//!   (u128 BE). `seal_tree` takes the top hash and checks that the root it
//!   names is this hash over it and the stated total.
//!
//! Depth is `ceil(log2 n)` as in version 1. A proof is the `depth` sibling
//! values from the leaf up (48 bytes each). Verifying adds the sums on the
//! way up, refuses an overflow, and accepts only if the top sum equals the
//! sealed total and the root over the top hash and that total is the sealed
//! root. Because every node commits to both of its children's sums, a
//! claimant cannot shift amounts between siblings: every leaf that verifies
//! carries the amount its parent committed to, and the leaves that verify add
//! up to at most the total.
//!
//! The tree split hash approvers approve uses the first line
//! `tab-on-me/merkle-split/v2`, otherwise as version 1.
//!
//! `golden/merkle-v2.json` holds vectors that `@tabai/shared` checks byte for byte.

use cosmwasm_std::{HexBinary, Uint128};

use crate::{depth, sha256, Hash, LeafLine, EMPTY_TAG, LEAF_BYTES_LEN, LEAF_TAG};

/// Domain of a version 2 leaf, after its tag byte.
pub const LEAF_DOMAIN: &str = "tab-on-me/merkle-leaf/v2";
/// Domain of the version 2 padding hash, after its tag byte.
pub const EMPTY_DOMAIN: &str = "tab-on-me/merkle-empty/v2";
/// Domain of the version 2 root, after its tag byte.
pub const ROOT_DOMAIN: &str = "tab-on-me/merkle-root/v2";
/// First line of the version 2 tree split bytes approvers approve.
pub const TREE_SPLIT_DOMAIN: &str = "tab-on-me/merkle-split/v2";
/// First byte of a version 2 inner node preimage.
pub const NODE_TAG: u8 = 0x03;
/// First byte of a version 2 root preimage.
pub const ROOT_TAG: u8 = 0x04;
/// Length of a subtree's value: its hash, then its sum.
pub const VALUE_LEN: usize = 48;
/// Length of an inner node preimage.
pub const NODE_BYTES_LEN: usize = 1 + 2 * VALUE_LEN;
/// Length of a root preimage.
pub const ROOT_BYTES_LEN: usize = 1 + 24 + 32 + 16;

/// A subtree of a version 2 tree: its hash and the sum of the amounts below it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Value {
    pub hash: Hash,
    pub sum: u128,
}

impl Value {
    /// The 48 bytes: the hash, then the sum as a 16-byte big-endian number.
    pub fn to_bytes(&self) -> [u8; VALUE_LEN] {
        let mut out = [0u8; VALUE_LEN];
        out[..32].copy_from_slice(&self.hash);
        out[32..].copy_from_slice(&self.sum.to_be_bytes());
        out
    }

    /// Reads 48 bytes written by [`Value::to_bytes`]; `None` for any other length.
    pub fn from_bytes(bytes: &[u8]) -> Option<Value> {
        if bytes.len() != VALUE_LEN {
            return None;
        }
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&bytes[..32]);
        let mut sum = [0u8; 16];
        sum.copy_from_slice(&bytes[32..]);
        Some(Value {
            hash,
            sum: u128::from_be_bytes(sum),
        })
    }
}

/// The 153 bytes a version 2 leaf hashes: version 1's layout with the version 2 domain.
pub fn leaf_bytes(line: &LeafLine) -> [u8; LEAF_BYTES_LEN] {
    let mut out = crate::leaf_bytes(line);
    out[0] = LEAF_TAG;
    out[1..25].copy_from_slice(LEAF_DOMAIN.as_bytes());
    out
}

/// A leaf's value: SHA-256 of [`leaf_bytes`], and the line's amount.
pub fn leaf(line: &LeafLine) -> Value {
    Value {
        hash: sha256(&[&leaf_bytes(line)]),
        sum: line.amount.u128(),
    }
}

/// The 97 bytes an inner node hashes: `0x03`, the left value, the right value.
pub fn node_bytes(left: &Value, right: &Value) -> [u8; NODE_BYTES_LEN] {
    let mut out = [0u8; NODE_BYTES_LEN];
    out[0] = NODE_TAG;
    out[1..1 + VALUE_LEN].copy_from_slice(&left.to_bytes());
    out[1 + VALUE_LEN..].copy_from_slice(&right.to_bytes());
    out
}

/// An inner node over two children, or `None` if their sums pass `u128`.
pub fn node(left: &Value, right: &Value) -> Option<Value> {
    Some(Value {
        hash: sha256(&[&node_bytes(left, right)]),
        sum: left.sum.checked_add(right.sum)?,
    })
}

/// The padding value: SHA-256 of `0x02 || "tab-on-me/merkle-empty/v2"`, sum 0.
pub fn empty() -> Value {
    Value {
        hash: sha256(&[&[EMPTY_TAG], EMPTY_DOMAIN.as_bytes()]),
        sum: 0,
    }
}

/// The empty subtree one level up from `below`: a node over two of them, sum 0.
fn empty_above(below: &Value) -> Value {
    Value {
        hash: sha256(&[&node_bytes(below, below)]),
        sum: 0,
    }
}

/// The 73 bytes a root hashes: `0x04`, `tab-on-me/merkle-root/v2`, the top hash, the total (u128 BE).
pub fn root_bytes(top_hash: &Hash, total: Uint128) -> [u8; ROOT_BYTES_LEN] {
    let mut out = [0u8; ROOT_BYTES_LEN];
    out[0] = ROOT_TAG;
    out[1..25].copy_from_slice(ROOT_DOMAIN.as_bytes());
    out[25..57].copy_from_slice(top_hash);
    out[57..].copy_from_slice(&total.u128().to_be_bytes());
    out
}

/// The root over a top hash and the total: SHA-256 of [`root_bytes`].
pub fn root_of(top_hash: &Hash, total: Uint128) -> Hash {
    sha256(&[&root_bytes(top_hash, total)])
}

/// The top value a leaf reaches through `proof` (sibling values from the leaf
/// up), or `None` if a sum passes `u128` on the way.
pub fn top_from_proof(leaf: &Value, index: u32, proof: &[Value]) -> Option<Value> {
    let mut value = *leaf;
    for (level, sibling) in proof.iter().enumerate() {
        value = if (index >> level) & 1 == 0 {
            node(&value, sibling)?
        } else {
            node(sibling, &value)?
        };
    }
    Some(value)
}

/// Whether `proof` places `leaf` at `index` of the version 2 tree of
/// `line_count` lines with `root` and `total`: the index is below the count,
/// the proof has exactly `depth(line_count)` values, the sums add up without
/// overflow to `total` at the top, and the root over the top hash and `total`
/// is `root`.
pub fn verify(
    root: &Hash,
    total: Uint128,
    line_count: u32,
    leaf: &Value,
    index: u32,
    proof: &[Value],
) -> bool {
    if index >= line_count || proof.len() != depth(line_count) as usize {
        return false;
    }
    match top_from_proof(leaf, index, proof) {
        Some(top) => top.sum == total.u128() && root_of(&top.hash, total) == *root,
        None => false,
    }
}

/// The bytes approvers approve for a version 2 tree: as version 1's with the
/// first line `tab-on-me/merkle-split/v2`.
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

/// SHA-256 of [`tree_split_bytes`]: the `split_hash` of a round sealed with a version 2 tree.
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

/// Every level of the version 2 tree over `leaves`, from the leaves up to the
/// top, each odd level padded on the right with that level's empty subtree;
/// empty for no leaves, `None` if a sum passes `u128`. For drafting tools and
/// tests; the contract only verifies.
pub fn levels(leaves: &[Value]) -> Option<Vec<Vec<Value>>> {
    if leaves.is_empty() {
        return Some(Vec::new());
    }
    let mut pad = empty();
    let mut levels = vec![leaves.to_vec()];
    while levels.last().map_or(0, Vec::len) > 1 {
        let mut level = levels.last().cloned().unwrap_or_default();
        if level.len() % 2 == 1 {
            level.push(pad);
        }
        let next = level
            .chunks(2)
            .map(|pair| node(&pair[0], &pair[1]))
            .collect::<Option<Vec<_>>>()?;
        pad = empty_above(&pad);
        levels.push(next);
    }
    Some(levels)
}

/// The top value of the tree whose [`levels`] are given, or `None` for no leaves.
pub fn top(levels: &[Vec<Value>]) -> Option<Value> {
    levels.last().and_then(|level| level.first()).copied()
}

/// The proof of leaf `index` in the tree whose [`levels`] are given, or `None` past the end.
pub fn proof(levels: &[Vec<Value>], index: u32) -> Option<Vec<Value>> {
    let count = levels.first()?.len();
    if index as usize >= count {
        return None;
    }
    let mut pad = empty();
    let mut position = index as usize;
    let mut out = Vec::with_capacity(levels.len().saturating_sub(1));
    for level in &levels[..levels.len() - 1] {
        out.push(level.get(position ^ 1).copied().unwrap_or(pad));
        position /= 2;
        pad = empty_above(&pad);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(index: u32, amount: u128) -> Value {
        leaf(&LeafLine {
            round_id: 3,
            split_version: 1,
            index,
            address: "me1payee",
            did: "2612170000001",
            amount: Uint128::new(amount),
            note_hash: &[7u8; 32],
        })
    }

    fn tree(amounts: &[u128]) -> (Vec<Value>, Vec<Vec<Value>>, Hash, Uint128) {
        let leaves: Vec<Value> = amounts
            .iter()
            .enumerate()
            .map(|(i, &a)| line(i as u32, a))
            .collect();
        let levels = levels(&leaves).unwrap();
        let top = top(&levels).unwrap();
        let total = Uint128::new(top.sum);
        (leaves, levels.clone(), root_of(&top.hash, total), total)
    }

    #[test]
    fn values_round_trip_and_refuse_other_lengths() {
        let v = Value {
            hash: [9; 32],
            sum: u128::MAX - 1,
        };
        assert_eq!(Value::from_bytes(&v.to_bytes()), Some(v));
        assert_eq!(Value::from_bytes(&[0; 32]), None);
        assert_eq!(Value::from_bytes(&[0; 49]), None);
    }

    #[test]
    fn domains_tags_and_lengths_differ_from_version_1() {
        let note = [1u8; 32];
        let l = LeafLine {
            round_id: 1,
            split_version: 1,
            index: 0,
            address: "me1a",
            did: "1",
            amount: Uint128::new(5),
            note_hash: &note,
        };
        assert_eq!(LEAF_DOMAIN.len(), 24);
        assert_eq!(ROOT_DOMAIN.len(), 24);
        assert_eq!(&leaf_bytes(&l)[1..25], LEAF_DOMAIN.as_bytes());
        assert_eq!(&leaf_bytes(&l)[25..], &crate::leaf_bytes(&l)[25..]);
        assert_ne!(leaf(&l).hash, crate::leaf_hash(&l));
        assert_ne!(empty().hash, crate::empty_hash());
        assert_eq!(node_bytes(&empty(), &empty())[0], NODE_TAG);
        assert_ne!(NODE_TAG, crate::NODE_TAG);
        assert_eq!(root_bytes(&[0; 32], Uint128::zero()).len(), ROOT_BYTES_LEN);
    }

    #[test]
    fn every_proof_verifies_and_nothing_else_does() {
        for count in 1..=33u32 {
            let amounts: Vec<u128> = (0..count).map(|i| 10 + i as u128).collect();
            let (leaves, lv, root, total) = tree(&amounts);
            assert_eq!(total.u128(), amounts.iter().sum::<u128>());
            assert_eq!(lv.len() as u32, depth(count) + 1, "{count}");
            for index in 0..count {
                let p = proof(&lv, index).unwrap();
                let leaf = &leaves[index as usize];
                assert!(verify(&root, total, count, leaf, index, &p));
                // Another total, another index, a short proof, an index past the end.
                assert!(!verify(
                    &root,
                    total + Uint128::one(),
                    count,
                    leaf,
                    index,
                    &p
                ));
                assert!(!verify(&root, total, count, leaf, count, &p));
                if count > 1 {
                    let other = (index + 1) % count;
                    assert!(!verify(&root, total, count, leaf, other, &p));
                    assert!(!verify(&root, total, count, leaf, index, &p[1..]));
                }
            }
            assert!(proof(&lv, count).is_none());
        }
        assert_eq!(levels(&[]), Some(vec![]));
        assert!(top(&[]).is_none());
    }

    #[test]
    fn a_forged_sibling_sum_or_leaf_amount_never_verifies() {
        let (leaves, lv, root, total) = tree(&[5, 5, 7]);
        let mut p = proof(&lv, 0).unwrap();
        // The classic shift: claim the sibling holds less so this leaf can hold more.
        p[0].sum = 0;
        let bigger = Value {
            sum: 10,
            ..leaves[0]
        };
        assert!(!verify(&root, total, 3, &bigger, 0, &p));
        let p = proof(&lv, 0).unwrap();
        assert!(!verify(&root, total, 3, &bigger, 0, &p));
        let mut q = p.clone();
        q[1].sum += 1;
        assert!(!verify(&root, total, 3, &leaves[0], 0, &q));
    }

    #[test]
    fn a_root_over_a_smaller_total_than_the_leaves_never_verifies() {
        // The leaves add up to 10; a root that commits the same top hash to a
        // total of 5 is a root a dishonest creator could seal, and no proof
        // under it verifies, so nothing of an over-allocated tree is paid.
        let (leaves, lv, _, _) = tree(&[3, 7]);
        let top = top(&lv).unwrap();
        let small = Uint128::new(5);
        let root = root_of(&top.hash, small);
        for index in 0..2 {
            let p = proof(&lv, index).unwrap();
            assert!(!verify(&root, small, 2, &leaves[index as usize], index, &p));
        }
    }

    #[test]
    fn sums_past_u128_are_refused() {
        let big = Value {
            hash: [1; 32],
            sum: u128::MAX,
        };
        let one = Value {
            hash: [2; 32],
            sum: 1,
        };
        assert_eq!(node(&big, &one), None);
        assert_eq!(top_from_proof(&big, 0, &[one]), None);
        assert!(!verify(&[0; 32], Uint128::MAX, 2, &big, 0, &[one]));
        assert_eq!(levels(&[big, one]), None);
    }

    #[test]
    fn one_line_has_its_leaf_as_top_and_an_empty_proof() {
        let (leaves, lv, root, total) = tree(&[42]);
        assert_eq!(top(&lv), Some(leaves[0]));
        assert_eq!(root, root_of(&leaves[0].hash, Uint128::new(42)));
        assert_eq!(proof(&lv, 0), Some(vec![]));
        assert!(verify(&root, total, 1, &leaves[0], 0, &[]));
        assert!(!verify(&root, Uint128::new(41), 1, &leaves[0], 0, &[]));
    }

    #[test]
    fn padding_and_inner_nodes_never_prove_a_line() {
        let (leaves, lv, root, total) = tree(&[1, 2, 3]);
        assert_eq!(lv[0].len(), 3);
        assert_eq!(lv[1][1], node(&leaves[2], &empty()).unwrap());
        // Position 3 is padding; under the true count it is past the end.
        assert!(!verify(
            &root,
            total,
            3,
            &empty(),
            3,
            &[leaves[2], lv[1][0]]
        ));
        // An inner node one level down: the proof length is fixed by the count.
        assert!(!verify(&root, total, 3, &lv[1][0], 0, &[lv[1][1]]));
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
                "tab-on-me/merkle-split/v2\n7\n2\n{}\n5000\n123",
                "ab".repeat(32)
            )
        );
        assert_ne!(
            tree_split_hash(7, 2, &[0xab; 32], 5_000, Uint128::new(123)),
            crate::tree_split_hash(7, 2, &[0xab; 32], 5_000, Uint128::new(123))
        );
    }
}
