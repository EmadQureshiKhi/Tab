//! The 0.3.0 -> 0.4.0 upgrade: a store written by 0.3.0 (rebuilt through a
//! frozen copy of its layout, and the real rounds of both networks from
//! `deploy/records/snapshots/`) reads unchanged, and every round created
//! before the upgrade keeps its rules: version 1 trees, claims and approvals
//! as before, and the whole unspent pool returned to `refund_to`. Mainnet
//! round 1 is approved, claimed and closed with the tree published with the
//! app, exactly as it was on 0.3.0.

mod common;

use common::*;
use cosmwasm_std::{coins, to_json_vec, Addr, HexBinary, Uint128};
use cw_multi_test::Executor;
use serde::Deserialize;
use tab_merkle::{self as merkle, Hash, LeafLine};
use tab_testing::{DidRecord, UMEC};
use tab_types::common::MigrateMsg;
use tab_types::rounds::{Approval, ClaimInput, ExecuteMsg, ReturnRule, RoundStatus};

/// Sets the stored version to 0.3.0 and migrates the contract to this code.
fn migrate_from_0_3_0(r: &mut Rounds) {
    let addr = r.addr.clone();
    {
        let mut storage = r.chain.app.contract_storage_mut(&addr);
        cw2::set_contract_version(storage.as_mut(), "tab-rounds", "0.3.0").unwrap();
    }
    let (admin, code_id) = (r.admin.clone(), r.code_id);
    let res = r
        .chain
        .app
        .migrate_contract(admin, addr.clone(), &MigrateMsg {}, code_id)
        .unwrap();
    check_events(&res);
    let info = cw2::query_contract_info(&r.chain.app.wrap(), &addr).unwrap();
    assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
}

/// Running rounds of every kind, stored as 0.3.0 stored them, migrate and
/// finish under the old rules: a part-paid lines round, an open round a third
/// party funded, a part-claimed Merkle round and a sealed Merkle round still
/// waiting for approvals.
#[test]
fn a_store_written_by_0_3_0_keeps_working_after_migration() {
    let mut r = setup();
    let funder = r.chain.people.level_one.clone();

    let payees = r.payees(3, ONE);
    let lines = r.create(3 * ONE);
    let hash = r.draft(lines, &payees);
    r.approve_quorum(lines, &hash);
    r.pay(lines, Some(1)).unwrap();

    let open = r.create(ONE);
    r.fund(open, &funder, &coins(2 * ONE, UMEC)).unwrap();

    let claimed_payees = r.payees(4, ONE);
    let claimed = r.approved_tree(5 * ONE, &claimed_payees);
    r.claim(claimed, &[0, 2]).unwrap();

    let waiting_payees = r.payees(2, ONE);
    let waiting = r.create_merkle(2 * ONE);
    let waiting_leaves = r.leaves(&waiting_payees);
    let waiting_hash = r.draft_tree(waiting, waiting_leaves);

    let ids = [lines, open, claimed, waiting];
    r.store_as_v030(&ids);
    migrate_from_0_3_0(&mut r);

    for id in ids {
        let response = r.round_response(id);
        let round = &response.round;
        assert_eq!(round.return_rule, ReturnRule::RefundTo, "round {id}");
        assert_eq!(round.funders, 0, "round {id}");
        assert_eq!(
            round.tree_version, None,
            "round {id}: a version 1 tree, as sealed"
        );
        assert_eq!(response.contributions, None, "round {id}");
    }
    r.assert_books();

    // The lines round pays its last two lines and returns nothing.
    r.pay(lines, None).unwrap();
    let res = r.close(lines).unwrap();
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "0");

    // The open round, funded again after the upgrade, still returns all to refund_to.
    r.fund(open, &funder, &coins(ONE, UMEC)).unwrap();
    let before = r.balance(&r.refund_to);
    let creator = r.creator.clone();
    let res = r.cancel(open, &creator).unwrap();
    assert!(tab_events(&res, "tab_contribution_returned").is_empty());
    assert_eq!(r.balance(&r.refund_to) - before, 4 * ONE);

    // The sealed round is approved by the hash sealed before the upgrade and pays.
    r.approve_quorum(waiting, &waiting_hash);
    r.claim(waiting, &[0, 1]).unwrap();
    for (payee, amount) in &waiting_payees {
        assert_eq!(r.balance(payee), *amount);
    }
    r.close(waiting).unwrap();

    // The part-claimed round claims the rest with version 1 proofs.
    r.claim(claimed, &[1, 3]).unwrap();
    assert_eq!(r.round(claimed).paid.u128(), 4 * ONE);
    let before = r.balance(&r.refund_to);
    let round = r.round(claimed);
    r.at(round.pay_by);
    r.close(claimed).unwrap();
    assert_eq!(r.balance(&r.refund_to) - before, ONE);
    r.assert_books();
}

// ------------------------------------------------------------------ the real rounds

#[derive(Deserialize)]
struct Snapshot {
    deployments: Deployments,
}

#[derive(Deserialize)]
struct Deployments {
    tab: Deployment,
}

#[derive(Deserialize)]
struct Deployment {
    contracts: Contracts,
}

#[derive(Deserialize)]
struct Contracts {
    #[serde(rename = "tab-rounds")]
    rounds: RoundsContract,
}

#[derive(Deserialize)]
struct RoundsContract {
    cw2: Cw2,
    state: RoundsState,
}

#[derive(Deserialize)]
struct Cw2 {
    version: String,
}

#[derive(Deserialize)]
struct RoundsState {
    rounds: Items,
}

#[derive(Deserialize)]
struct Items {
    items: Vec<SnapshotRound>,
}

/// One round of the snapshot, read through the frozen 0.3.0 layout (which
/// denies unknown fields, so a field 0.3.0 did not have would fail here).
#[derive(Deserialize)]
struct SnapshotRound {
    round: RoundInfoV030,
    approvals: SnapshotApprovals,
}

#[derive(Deserialize)]
struct SnapshotApprovals {
    approvals: Vec<Approval>,
}

const TESTNET_SNAPSHOT: &str =
    include_str!("../../../../deploy/records/snapshots/testnet-2026-12-15.json");
const MAINNET_SNAPSHOT: &str =
    include_str!("../../../../deploy/records/snapshots/mainnet-2026-12-15.json");
/// The tree of mainnet round 1, as published with the app.
const MAINNET_ROUND_1_TREE: &str =
    include_str!("../../../../apps/app/public/trees/mainnet/rounds/1/tree");

fn snapshot(text: &str) -> Vec<SnapshotRound> {
    let snapshot: Snapshot = serde_json::from_str(text).unwrap();
    assert_eq!(
        snapshot.deployments.tab.contracts.rounds.cw2.version,
        "0.3.0"
    );
    snapshot.deployments.tab.contracts.rounds.state.rounds.items
}

/// Writes `rounds` into the contract exactly as 0.3.0 stored them, with their
/// approvals, and sets the next round id past them.
fn store_snapshot(r: &mut Rounds, rounds: &[SnapshotRound]) {
    let addr = r.addr.clone();
    let mut storage = r.chain.app.contract_storage_mut(&addr);
    for item in rounds {
        let round = &item.round;
        storage.as_mut().set(
            &tab_rounds::state::ROUNDS.key(round.id),
            &to_json_vec(round).unwrap(),
        );
        for approval in &item.approvals.approvals {
            tab_rounds::state::APPROVALS
                .save(
                    storage.as_mut(),
                    (round.id, approval.split_version, approval.did.as_str()),
                    approval,
                )
                .unwrap();
        }
    }
    let next = rounds.iter().map(|item| item.round.id).max().unwrap_or(0) + 1;
    tab_rounds::state::NEXT_ROUND_ID
        .save(storage.as_mut(), &next)
        .unwrap();
}

/// Every round of both networks reads after the migration exactly as 0.3.0
/// served it, with the new fields at the values that keep its old rules.
#[test]
fn the_real_rounds_of_both_networks_read_unchanged_after_migration() {
    for text in [TESTNET_SNAPSHOT, MAINNET_SNAPSHOT] {
        let rounds = snapshot(text);
        assert!(!rounds.is_empty());
        let mut r = setup();
        store_snapshot(&mut r, &rounds);
        migrate_from_0_3_0(&mut r);
        for item in &rounds {
            let read = r.round_response(item.round.id);
            assert_eq!(&RoundInfoV030::from(&read.round), &item.round);
            assert_eq!(read.round.return_rule, ReturnRule::RefundTo);
            assert_eq!(read.round.funders, 0);
            assert_eq!(read.round.tree_version, None);
            assert_eq!(read.contributions, None);
        }
    }
}

#[derive(Deserialize)]
struct TreeFile {
    v: String,
    round_id: u64,
    split_version: u32,
    root: String,
    line_count: u32,
    total: Uint128,
    lines: Vec<TreeLine>,
}

#[derive(Deserialize)]
struct TreeLine {
    address: String,
    did: String,
    amount: Uint128,
    note_hash: String,
}

/// Mainnet round 1 as it stood in the snapshot (sealed, one of two
/// approvals) finishes on this code exactly as on 0.3.0: its split hash is
/// the version 1 hash of its root, the second approval reaches quorum, both
/// leaves of the published tree are claimed with version 1 proofs, and the
/// round closes with nothing left.
#[test]
fn mainnet_round_1_finishes_with_its_published_tree() {
    let rounds = snapshot(MAINNET_SNAPSHOT);
    let item = &rounds[0];
    let sealed = item.round.clone();
    assert_eq!((sealed.id, sealed.status.clone()), (1, RoundStatus::Sealed));

    let tree: TreeFile = serde_json::from_str(MAINNET_ROUND_1_TREE).unwrap();
    assert_eq!(tree.v, "tab-on-me/merkle-tree/v1");
    assert_eq!(
        (tree.round_id, tree.split_version, tree.line_count),
        (sealed.id, sealed.split_version, sealed.line_count)
    );
    let notes: Vec<Hash> = tree
        .lines
        .iter()
        .map(|l| {
            HexBinary::from_hex(&l.note_hash)
                .unwrap()
                .as_slice()
                .try_into()
                .unwrap()
        })
        .collect();
    let leaves: Vec<Hash> = tree
        .lines
        .iter()
        .zip(&notes)
        .enumerate()
        .map(|(index, (line, note))| {
            merkle::leaf_hash(&LeafLine {
                round_id: tree.round_id,
                split_version: tree.split_version,
                index: index as u32,
                address: &line.address,
                did: &line.did,
                amount: line.amount,
                note_hash: note,
            })
        })
        .collect();
    let root = merkle::root(&leaves).unwrap();
    assert_eq!(HexBinary::from(root).to_hex(), tree.root);
    assert_eq!(Some(HexBinary::from(root)), sealed.root);
    assert_eq!(tree.total, sealed.total);
    let split_hash = HexBinary::from(merkle::tree_split_hash(
        sealed.id,
        sealed.split_version,
        &root,
        sealed.line_count,
        sealed.total,
    ));
    assert_eq!(Some(split_hash.clone()), sealed.split_hash);

    let mut r = setup();
    store_snapshot(&mut r, &rounds);
    let contract = r.addr.clone();
    r.chain.fund(&contract, sealed.pool.u128(), UMEC);
    for approver in &sealed.approvers {
        r.chain.dids.found(
            &approver.address,
            DidRecord::active(&approver.did, 2, &sealed.region),
        );
    }
    migrate_from_0_3_0(&mut r);
    assert!(r.now() < sealed.approve_by);

    let second = sealed.approvers[1].address.clone();
    let res = r.approve(sealed.id, &second, &split_hash).unwrap();
    assert_eq!(
        only_attr(&res, "tab_split_approved", "quorum_reached"),
        "true"
    );
    let levels = merkle::levels(&leaves);
    let claims: Vec<ClaimInput> = tree
        .lines
        .iter()
        .enumerate()
        .map(|(index, line)| ClaimInput {
            index: index as u32,
            address: line.address.clone(),
            did: line.did.clone(),
            amount: line.amount,
            note_hash: HexBinary::from_hex(&line.note_hash).unwrap(),
            proof: merkle::proof(&levels, index as u32)
                .unwrap()
                .into_iter()
                .map(HexBinary::from)
                .collect(),
        })
        .collect();
    let keeper = r.keeper.clone();
    let res = r
        .chain
        .app
        .execute_contract(
            keeper.clone(),
            contract.clone(),
            &ExecuteMsg::Claim {
                round_id: sealed.id,
                claims,
            },
            &[],
        )
        .unwrap();
    check_events(&res);
    assert_eq!(tab_events(&res, "tab_line_paid").len(), 2);
    for line in &tree.lines {
        assert_eq!(
            r.balance(&Addr::unchecked(&line.address)),
            line.amount.u128()
        );
    }
    let res = r.close(sealed.id).unwrap();
    assert_eq!(only_attr(&res, "tab_round_closed", "returned"), "0");
    assert!(tab_events(&res, "tab_contribution_returned").is_empty());
    assert_eq!(r.round(sealed.id).status, RoundStatus::Closed);
    assert_eq!(r.balance(&contract), 0);
}
