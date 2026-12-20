//! Shared harness for the tab-rounds tests on `tab_testing::me_app`.
//!
//! Every successful call has its `tab_*` events checked with
//! `tab_types::events::check`, and `assert_books` checks the money of every
//! round against the contract's bank balance.
#![allow(dead_code)]

use cosmwasm_std::{coins, from_json, Addr, Coin, Event, HexBinary, Uint128};
use cw_multi_test::{AppResponse, ContractWrapper, Executor};
use sha2::{Digest, Sha256};
use tab_merkle::{self as merkle, v2, Hash, LeafLine};
use tab_rounds::{contract, query, ContractError};
use tab_testing::DidFixture;
use tab_testing::{DidRecord, MeChain, HOME_REGION, MEC, OTHER_REGION, UMEC};
use tab_types::events;
use tab_types::rounds::{
    ApprovalsResponse, ClaimInput, ClaimResult, ClaimStatus, ClaimsResponse, Contribution,
    ExecuteMsg, InstantiateMsg, Line, LineInput, LineState, LinesResponse, PayResult, QueryMsg,
    ReturnRule, RoundInfo, RoundMode, RoundResponse, RoundStatus, RoundsResponse,
};

pub const DAY: u64 = 86_400;
/// Records and draft hashes every test proposes with.
pub const RECORDS_HASH: [u8; 32] = [0x11; 32];
pub const DRAFT_HASH: [u8; 32] = [0x22; 32];

pub struct Rounds {
    pub chain: MeChain,
    pub addr: Addr,
    pub code_id: u64,
    pub admin: Addr,
    /// Active, level 2, home region.
    pub creator: Addr,
    /// Three stewards with active level-2 IDs; the third lives in another region.
    pub approvers: Vec<Addr>,
    /// Where leftovers go; holds no ME ID.
    pub refund_to: Addr,
    /// Sends `pay` and `close_round`; holds no ME ID, because neither needs one.
    pub keeper: Addr,
    payees_made: u32,
    /// The tree each Merkle-mode round was sealed with, as the drafter keeps it.
    pub trees: std::collections::BTreeMap<u64, Tree>,
}

/// One Merkle leaf as the drafting side keeps it.
#[derive(Clone, Debug)]
pub struct Leaf {
    pub address: String,
    pub did: String,
    pub amount: u128,
    pub note_hash: HexBinary,
}

/// A Merkle payout tree over `leaves` for one round and split version, of
/// tree version 1 ([`Tree::new`]) or 2 ([`Tree::new_v2`]).
#[derive(Clone, Debug)]
pub struct Tree {
    pub round_id: u64,
    pub split_version: u32,
    pub leaves: Vec<Leaf>,
    pub version: u32,
    /// Version 1: every level of leaf and node hashes.
    pub levels: Vec<Vec<Hash>>,
    /// Version 2: every level of values (hash and sum).
    pub values: Vec<Vec<v2::Value>>,
    pub root: Hash,
    /// Version 2: the top value's hash, which the root commits to with the total.
    pub top: Option<Hash>,
    pub total: u128,
}

impl Tree {
    pub fn new(round_id: u64, split_version: u32, leaves: Vec<Leaf>) -> Tree {
        let hashes: Vec<Hash> = leaves
            .iter()
            .enumerate()
            .map(|(index, leaf)| leaf_hash_of(round_id, split_version, index as u32, leaf))
            .collect();
        let levels = merkle::levels(&hashes);
        let root = merkle::root(&hashes).expect("a tree has a leaf");
        let total = leaves.iter().map(|l| l.amount).sum();
        Tree {
            round_id,
            split_version,
            leaves,
            version: 1,
            levels,
            values: vec![],
            root,
            top: None,
            total,
        }
    }

    /// A version 2 tree: every node commits to its sum, the root to the total.
    pub fn new_v2(round_id: u64, split_version: u32, leaves: Vec<Leaf>) -> Tree {
        let values: Vec<v2::Value> = leaves
            .iter()
            .enumerate()
            .map(|(index, leaf)| leaf_value_of(round_id, split_version, index as u32, leaf))
            .collect();
        let levels = v2::levels(&values).expect("the leaves fit a u128");
        let top = v2::top(&levels).expect("a tree has a leaf");
        let total = leaves.iter().map(|l| l.amount).sum();
        assert_eq!(top.sum, total);
        Tree {
            round_id,
            split_version,
            leaves,
            version: 2,
            levels: vec![],
            values: levels,
            root: v2::root_of(&top.hash, Uint128::new(total)),
            top: Some(top.hash),
            total,
        }
    }

    pub fn count(&self) -> u32 {
        self.leaves.len() as u32
    }

    pub fn root_hex(&self) -> HexBinary {
        HexBinary::from(self.root)
    }

    pub fn top_hex(&self) -> Option<HexBinary> {
        self.top.map(HexBinary::from)
    }

    /// The tree split hash approvers approve.
    pub fn split_hash(&self) -> HexBinary {
        let total = Uint128::new(self.total);
        HexBinary::from(match self.version {
            1 => merkle::tree_split_hash(
                self.round_id,
                self.split_version,
                &self.root,
                self.count(),
                total,
            ),
            _ => v2::tree_split_hash(
                self.round_id,
                self.split_version,
                &self.root,
                self.count(),
                total,
            ),
        })
    }

    /// The claim of leaf `index` with its proof.
    pub fn claim(&self, index: u32) -> ClaimInput {
        let leaf = &self.leaves[index as usize];
        let proof = match self.version {
            1 => merkle::proof(&self.levels, index)
                .expect("index in the tree")
                .into_iter()
                .map(HexBinary::from)
                .collect(),
            _ => v2::proof(&self.values, index)
                .expect("index in the tree")
                .into_iter()
                .map(|value| HexBinary::from(value.to_bytes().as_slice()))
                .collect(),
        };
        ClaimInput {
            index,
            address: leaf.address.clone(),
            did: leaf.did.clone(),
            amount: Uint128::new(leaf.amount),
            note_hash: leaf.note_hash.clone(),
            proof,
        }
    }
}

pub fn leaf_value_of(round_id: u64, split_version: u32, index: u32, leaf: &Leaf) -> v2::Value {
    let note: Hash = leaf.note_hash.as_slice().try_into().unwrap();
    v2::leaf(&LeafLine {
        round_id,
        split_version,
        index,
        address: &leaf.address,
        did: &leaf.did,
        amount: Uint128::new(leaf.amount),
        note_hash: &note,
    })
}

pub fn leaf_hash_of(round_id: u64, split_version: u32, index: u32, leaf: &Leaf) -> Hash {
    let note: Hash = leaf.note_hash.as_slice().try_into().unwrap();
    merkle::leaf_hash(&LeafLine {
        round_id,
        split_version,
        index,
        address: &leaf.address,
        did: &leaf.did,
        amount: Uint128::new(leaf.amount),
        note_hash: &note,
    })
}

pub fn claim_result(res: &AppResponse) -> ClaimResult {
    from_json(res.data.as_ref().expect("claim sets response data")).unwrap()
}

/// The fields of `create_round`, prefilled with a valid round.
#[derive(Clone)]
pub struct RoundArgs {
    pub region: String,
    pub min_kyc: Option<u8>,
    pub denom: String,
    pub approvers: Vec<String>,
    pub quorum: u32,
    pub approve_by: u64,
    pub pay_by: u64,
    pub refund_to: String,
    pub title: String,
    pub purpose_hash: HexBinary,
    pub mode: Option<RoundMode>,
}

impl RoundArgs {
    pub fn msg(&self) -> ExecuteMsg {
        ExecuteMsg::CreateRound {
            region: self.region.clone(),
            min_kyc: self.min_kyc,
            denom: self.denom.clone(),
            approvers: self.approvers.clone(),
            quorum: self.quorum,
            approve_by: self.approve_by,
            pay_by: self.pay_by,
            refund_to: self.refund_to.clone(),
            title: self.title.clone(),
            purpose_hash: self.purpose_hash.clone(),
            mode: self.mode.clone(),
        }
    }
}

pub fn setup() -> Rounds {
    setup_with_chunk(100)
}

pub fn setup_with_chunk(max_chunk: u32) -> Rounds {
    let mut chain = MeChain::new();
    let code_id = chain.app.store_code(Box::new(
        ContractWrapper::new(contract::execute, contract::instantiate, query::query)
            .with_migrate(contract::migrate),
    ));
    let admin = chain.account("deployer");
    let addr = chain
        .app
        .instantiate_contract(
            code_id,
            admin.clone(),
            &InstantiateMsg { max_chunk },
            &[],
            "tab-rounds",
            Some(admin.to_string()),
        )
        .unwrap();
    let approvers: Vec<Addr> = (1..=3)
        .map(|i| {
            let steward = chain.account(&format!("steward-{i}"));
            let region = if i == 3 { OTHER_REGION } else { HOME_REGION };
            chain.dids.found(
                &steward,
                DidRecord::active(&format!("261213100000{i}"), 2, region),
            );
            steward
        })
        .collect();
    let creator = chain.people.level_two.clone();
    let refund_to = chain.account("community-treasury");
    let keeper = chain.people.no_id.clone();
    Rounds {
        chain,
        addr,
        code_id,
        admin,
        creator,
        approvers,
        refund_to,
        keeper,
        payees_made: 0,
        trees: Default::default(),
    }
}

pub fn note_hash(address: &Addr) -> HexBinary {
    let digest: [u8; 32] = Sha256::digest(format!("task for {address}").as_bytes()).into();
    HexBinary::from(digest)
}

pub fn line_inputs(payees: &[(Addr, u128)]) -> Vec<LineInput> {
    payees
        .iter()
        .map(|(address, amount)| LineInput {
            address: address.to_string(),
            amount: Uint128::new(*amount),
            note_hash: note_hash(address),
        })
        .collect()
}

/// The split hash a client computes from the lines it reviewed.
pub fn expected_hash(round_id: u64, version: u32, payees: &[(Addr, u128)]) -> HexBinary {
    let notes: Vec<HexBinary> = payees.iter().map(|(a, _)| note_hash(a)).collect();
    let parts: Vec<(&str, Uint128, &HexBinary)> = payees
        .iter()
        .zip(&notes)
        .map(|((a, amount), note)| (a.as_str(), Uint128::new(*amount), note))
        .collect();
    HexBinary::from(tab_types::rounds::split_hash(round_id, version, &parts))
}

pub fn contract_err(err: anyhow::Error) -> ContractError {
    err.downcast::<ContractError>()
        .unwrap_or_else(|e| panic!("expected a ContractError, got {e:?}"))
}

/// Fails the test unless every `tab_*` event matches its spec and the chain's rules.
pub fn check_events(res: &AppResponse) {
    for event in &res.events {
        if event.ty.starts_with("wasm-tab_") {
            events::check(event).unwrap_or_else(|m| panic!("{m}"));
        }
    }
}

/// The emitted events of `kind` (for example `tab_round_paid`).
pub fn tab_events<'a>(res: &'a AppResponse, kind: &str) -> Vec<&'a Event> {
    let ty = format!("wasm-{kind}");
    res.events.iter().filter(|e| e.ty == ty).collect()
}

pub fn attr(event: &Event, key: &str) -> String {
    event
        .attributes
        .iter()
        .find(|a| a.key == key)
        .unwrap_or_else(|| panic!("{} has no attribute {key}", event.ty))
        .value
        .clone()
}

/// The one event of `kind`, and its attribute `key`.
pub fn only_attr(res: &AppResponse, kind: &str, key: &str) -> String {
    let found = tab_events(res, kind);
    assert_eq!(found.len(), 1, "expected one {kind} event");
    attr(found[0], key)
}

pub fn pay_result(res: &AppResponse) -> PayResult {
    from_json(res.data.as_ref().expect("pay sets response data")).unwrap()
}

impl Rounds {
    pub fn now(&self) -> u64 {
        self.chain.app.block_info().time.seconds()
    }

    /// Sets block time to exactly `time`.
    pub fn at(&mut self, time: u64) {
        let now = self.now();
        assert!(time >= now, "time only moves forward");
        if time > now {
            self.chain.advance(time - now);
        }
    }

    /// A new payee with an active ME ID at `level` in the home region.
    pub fn payee(&mut self, level: u8) -> Addr {
        self.payees_made += 1;
        let n = self.payees_made;
        let payee = self.chain.account(&format!("payee-{n}"));
        self.chain.dids.found(
            &payee,
            DidRecord::active(&format!("26121400{n:05}"), level, HOME_REGION),
        );
        payee
    }

    /// `n` new level-1 payees, each with `amount`.
    pub fn payees(&mut self, n: usize, amount: u128) -> Vec<(Addr, u128)> {
        (0..n).map(|_| (self.payee(1), amount)).collect()
    }

    pub fn args(&self) -> RoundArgs {
        let now = self.now();
        RoundArgs {
            region: HOME_REGION.to_string(),
            min_kyc: None,
            denom: UMEC.to_string(),
            approvers: self.approvers.iter().map(|a| a.to_string()).collect(),
            quorum: 2,
            approve_by: now + DAY,
            pay_by: now + 7 * DAY,
            refund_to: self.refund_to.to_string(),
            title: "Korogocho helpers, December".to_string(),
            purpose_hash: HexBinary::from([0x33; 32]),
            mode: None,
        }
    }

    pub fn exec(
        &mut self,
        sender: &Addr,
        msg: &ExecuteMsg,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        let res = self
            .chain
            .app
            .execute_contract(sender.clone(), self.addr.clone(), msg, funds);
        if let Ok(ok) = &res {
            check_events(ok);
        }
        res
    }

    pub fn try_create(
        &mut self,
        sender: &Addr,
        args: &RoundArgs,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        self.exec(sender, &args.msg(), funds)
    }

    /// Creates a round with `args`, funded by the creator, and returns its id.
    pub fn create_with(&mut self, args: &RoundArgs, pool: u128) -> u64 {
        let creator = self.creator.clone();
        let res = self.try_create(&creator, args, &coins(pool, UMEC)).unwrap();
        only_attr(&res, "tab_round_created", "round_id")
            .parse()
            .unwrap()
    }

    /// A default round (home region, 3 approvers, quorum 2) holding `pool`.
    pub fn create(&mut self, pool: u128) -> u64 {
        let args = self.args();
        self.create_with(&args, pool)
    }

    pub fn propose(&mut self, round_id: u64) -> anyhow::Result<AppResponse> {
        let creator = self.creator.clone();
        self.exec(
            &creator,
            &ExecuteMsg::ProposeSplit {
                round_id,
                records_hash: HexBinary::from(RECORDS_HASH),
                draft_hash: HexBinary::from(DRAFT_HASH),
            },
            &[],
        )
    }

    pub fn append(&mut self, round_id: u64, lines: Vec<LineInput>) -> anyhow::Result<AppResponse> {
        let creator = self.creator.clone();
        self.exec(&creator, &ExecuteMsg::AppendLines { round_id, lines }, &[])
    }

    pub fn seal(&mut self, round_id: u64) -> anyhow::Result<AppResponse> {
        let creator = self.creator.clone();
        self.exec(&creator, &ExecuteMsg::SealSplit { round_id }, &[])
    }

    /// Proposes, appends in calls of 50 and seals; returns the split hash.
    pub fn draft(&mut self, round_id: u64, payees: &[(Addr, u128)]) -> HexBinary {
        self.propose(round_id).unwrap();
        for chunk in payees.chunks(50) {
            self.append(round_id, line_inputs(chunk)).unwrap();
        }
        let res = self.seal(round_id).unwrap();
        HexBinary::from_hex(&only_attr(&res, "tab_split_sealed", "split_hash")).unwrap()
    }

    pub fn approve(
        &mut self,
        round_id: u64,
        approver: &Addr,
        split_hash: &HexBinary,
    ) -> anyhow::Result<AppResponse> {
        self.exec(
            approver,
            &ExecuteMsg::ApproveSplit {
                round_id,
                split_hash: split_hash.clone(),
            },
            &[],
        )
    }

    /// Approvals from the first two stewards: quorum for a default round.
    pub fn approve_quorum(&mut self, round_id: u64, split_hash: &HexBinary) {
        for approver in self.approvers.clone().iter().take(2) {
            self.approve(round_id, approver, split_hash).unwrap();
        }
        assert_eq!(self.round(round_id).status, RoundStatus::Approved);
    }

    pub fn revoke(&mut self, round_id: u64, approver: &Addr) -> anyhow::Result<AppResponse> {
        self.exec(approver, &ExecuteMsg::RevokeApproval { round_id }, &[])
    }

    pub fn pay(&mut self, round_id: u64, limit: Option<u32>) -> anyhow::Result<AppResponse> {
        let keeper = self.keeper.clone();
        self.exec(&keeper, &ExecuteMsg::Pay { round_id, limit }, &[])
    }

    pub fn pay_lines(&mut self, round_id: u64, indices: &[u32]) -> anyhow::Result<AppResponse> {
        let keeper = self.keeper.clone();
        self.exec(
            &keeper,
            &ExecuteMsg::PayLines {
                round_id,
                indices: indices.to_vec(),
            },
            &[],
        )
    }

    pub fn close(&mut self, round_id: u64) -> anyhow::Result<AppResponse> {
        let keeper = self.keeper.clone();
        self.exec(&keeper, &ExecuteMsg::CloseRound { round_id }, &[])
    }

    pub fn cancel(&mut self, round_id: u64, sender: &Addr) -> anyhow::Result<AppResponse> {
        self.exec(sender, &ExecuteMsg::CancelRound { round_id }, &[])
    }

    pub fn fund(
        &mut self,
        round_id: u64,
        sender: &Addr,
        funds: &[Coin],
    ) -> anyhow::Result<AppResponse> {
        self.exec(sender, &ExecuteMsg::Fund { round_id }, funds)
    }

    // ------------------------------------------------------------------ merkle mode

    /// The default round's arguments in Merkle mode.
    pub fn merkle_args(&self) -> RoundArgs {
        RoundArgs {
            mode: Some(RoundMode::Merkle),
            ..self.args()
        }
    }

    /// A default Merkle-mode round holding `pool`.
    pub fn create_merkle(&mut self, pool: u128) -> u64 {
        let args = self.merkle_args();
        self.create_with(&args, pool)
    }

    /// The DID `address` holds now, as a drafter reads it.
    pub fn did_of(&self, address: &Addr) -> String {
        match self.chain.dids.get(address) {
            DidFixture::Found(record) => record.did,
            other => panic!("{address} has no ME ID: {other:?}"),
        }
    }

    /// Leaves paying `payees`, each with its current DID.
    pub fn leaves(&self, payees: &[(Addr, u128)]) -> Vec<Leaf> {
        payees
            .iter()
            .map(|(address, amount)| Leaf {
                address: address.to_string(),
                did: self.did_of(address),
                amount: *amount,
                note_hash: note_hash(address),
            })
            .collect()
    }

    /// Seals a version 1 tree (no version given, as a client before 0.4.0 sends it).
    pub fn seal_tree(
        &mut self,
        round_id: u64,
        root: HexBinary,
        line_count: u32,
        total: u128,
    ) -> anyhow::Result<AppResponse> {
        self.seal_tree_as(round_id, root, line_count, total, None, None)
    }

    pub fn seal_tree_as(
        &mut self,
        round_id: u64,
        root: HexBinary,
        line_count: u32,
        total: u128,
        tree_version: Option<u32>,
        top_hash: Option<HexBinary>,
    ) -> anyhow::Result<AppResponse> {
        let creator = self.creator.clone();
        self.exec(
            &creator,
            &ExecuteMsg::SealTree {
                round_id,
                root,
                line_count,
                total: Uint128::new(total),
                tree_version,
                top_hash,
            },
            &[],
        )
    }

    /// Seals `tree` as its own version says.
    pub fn seal_built(&mut self, tree: &Tree) -> anyhow::Result<AppResponse> {
        match tree.version {
            1 => self.seal_tree(tree.round_id, tree.root_hex(), tree.count(), tree.total),
            v => self.seal_tree_as(
                tree.round_id,
                tree.root_hex(),
                tree.count(),
                tree.total,
                Some(v),
                tree.top_hex(),
            ),
        }
    }

    /// Proposes and seals a version 1 tree over `leaves` at the round's next
    /// split version, with the leaves' true count and total; returns the split hash.
    pub fn draft_tree(&mut self, round_id: u64, leaves: Vec<Leaf>) -> HexBinary {
        self.draft_tree_version(round_id, leaves, 1)
    }

    /// As [`Rounds::draft_tree`], with a tree of `version`.
    pub fn draft_tree_version(
        &mut self,
        round_id: u64,
        leaves: Vec<Leaf>,
        version: u32,
    ) -> HexBinary {
        self.propose(round_id).unwrap();
        let split_version = self.round(round_id).split_version;
        let tree = match version {
            1 => Tree::new(round_id, split_version, leaves),
            _ => Tree::new_v2(round_id, split_version, leaves),
        };
        let res = self.seal_built(&tree).unwrap();
        let split_hash =
            HexBinary::from_hex(&only_attr(&res, "tab_tree_sealed", "split_hash")).unwrap();
        assert_eq!(
            split_hash,
            tree.split_hash(),
            "the contract and the drafter agree"
        );
        self.trees.insert(round_id, tree);
        split_hash
    }

    /// A Merkle-mode round over `payees`, sealed with a version 1 tree and approved by quorum.
    pub fn approved_tree(&mut self, pool: u128, payees: &[(Addr, u128)]) -> u64 {
        self.approved_tree_version(pool, payees, 1)
    }

    /// As [`Rounds::approved_tree`], with a tree of `version`.
    pub fn approved_tree_version(
        &mut self,
        pool: u128,
        payees: &[(Addr, u128)],
        version: u32,
    ) -> u64 {
        let id = self.create_merkle(pool);
        let leaves = self.leaves(payees);
        let hash = self.draft_tree_version(id, leaves, version);
        self.approve_quorum(id, &hash);
        id
    }

    pub fn tree(&self, round_id: u64) -> &Tree {
        &self.trees[&round_id]
    }

    pub fn claim_inputs(
        &mut self,
        round_id: u64,
        claims: Vec<ClaimInput>,
    ) -> anyhow::Result<AppResponse> {
        let keeper = self.keeper.clone();
        self.exec(&keeper, &ExecuteMsg::Claim { round_id, claims }, &[])
    }

    /// Claims the leaves at `indices` with honest proofs.
    pub fn claim(&mut self, round_id: u64, indices: &[u32]) -> anyhow::Result<AppResponse> {
        let claims = indices
            .iter()
            .map(|&i| self.tree(round_id).claim(i))
            .collect();
        self.claim_inputs(round_id, claims)
    }

    pub fn claims(&self, round_id: u64) -> Vec<ClaimStatus> {
        let mut all = Vec::new();
        let mut start_after = None;
        loop {
            let page: ClaimsResponse = self
                .chain
                .app
                .wrap()
                .query_wasm_smart(
                    &self.addr,
                    &QueryMsg::Claims {
                        round_id,
                        start_after,
                        limit: Some(100),
                    },
                )
                .unwrap();
            let Some(last) = page.claims.last() else {
                return all;
            };
            start_after = Some(last.index);
            all.extend(page.claims);
        }
    }

    // ------------------------------------------------------------------ queries

    pub fn round(&self, round_id: u64) -> RoundInfo {
        self.round_response(round_id).round
    }

    pub fn round_response(&self, round_id: u64) -> RoundResponse {
        self.chain
            .app
            .wrap()
            .query_wasm_smart::<RoundResponse>(&self.addr, &QueryMsg::Round { round_id })
            .unwrap()
    }

    /// The contributions of a `pro_rata` round, ordered by address.
    pub fn contributions(&self, round_id: u64) -> Vec<Contribution> {
        self.round_response(round_id)
            .contributions
            .expect("a pro_rata round lists its contributions")
    }

    pub fn rounds(&self) -> Vec<RoundInfo> {
        let mut all = Vec::new();
        let mut start_after = None;
        loop {
            let page: RoundsResponse = self
                .chain
                .app
                .wrap()
                .query_wasm_smart(
                    &self.addr,
                    &QueryMsg::Rounds {
                        start_after,
                        limit: Some(100),
                    },
                )
                .unwrap();
            let Some(last) = page.rounds.last() else {
                return all;
            };
            start_after = Some(last.id);
            all.extend(page.rounds);
        }
    }

    pub fn lines(&self, round_id: u64) -> Vec<Line> {
        let mut all = Vec::new();
        let mut start_after = None;
        loop {
            let page: LinesResponse = self
                .chain
                .app
                .wrap()
                .query_wasm_smart(
                    &self.addr,
                    &QueryMsg::Lines {
                        round_id,
                        start_after,
                        limit: Some(100),
                    },
                )
                .unwrap();
            let Some(last) = page.lines.last() else {
                return all;
            };
            start_after = Some(last.index);
            all.extend(page.lines);
        }
    }

    pub fn approvals(&self, round_id: u64) -> ApprovalsResponse {
        self.chain
            .app
            .wrap()
            .query_wasm_smart(&self.addr, &QueryMsg::Approvals { round_id })
            .unwrap()
    }

    pub fn balance(&self, who: &Addr) -> u128 {
        self.chain.balance(who, UMEC)
    }

    /// The money checks, for every round:
    /// - `paid`, `skipped` and `total` equal the sums of the lines in each state;
    /// - lines before the cursor are processed, and `processed` counts every processed line;
    /// - a sealed or approved split fits its pool, and `paid + skipped` never exceeds it;
    /// - once closed or cancelled, `paid + skipped + refunded == pool`, before that `refunded` is 0;
    /// - the contract holds exactly `pool - paid` of every round still running.
    pub fn assert_books(&self) {
        let mut held = 0u128;
        for round in self.rounds() {
            self.assert_contributions(&round);
            if round.mode == RoundMode::Merkle {
                held += self.assert_tree_books(&round);
                continue;
            }
            let lines = self.lines(round.id);
            assert_eq!(lines.len() as u32, round.line_count, "round {}", round.id);
            let sum = |want: fn(&LineState) -> bool| -> u128 {
                lines
                    .iter()
                    .filter(|l| want(&l.state))
                    .map(|l| l.amount.u128())
                    .sum()
            };
            let paid = sum(|s| matches!(s, LineState::Paid));
            let skipped = sum(|s| matches!(s, LineState::Skipped { .. }));
            let total = sum(|_| true);
            assert_eq!(round.paid.u128(), paid, "round {} paid", round.id);
            assert_eq!(round.skipped.u128(), skipped, "round {} skipped", round.id);
            assert_eq!(round.total.u128(), total, "round {} total", round.id);
            for line in lines.iter().filter(|l| l.index < round.cursor) {
                assert_ne!(
                    line.state,
                    LineState::Pending,
                    "round {} line {} is before the cursor {} but pending",
                    round.id,
                    line.index,
                    round.cursor
                );
            }
            let processed = lines
                .iter()
                .filter(|l| l.state != LineState::Pending)
                .count() as u32;
            assert_eq!(round.processed, processed, "round {} processed", round.id);
            let pool = round.pool.u128();
            assert!(paid + skipped <= pool, "round {}", round.id);
            if matches!(round.status, RoundStatus::Sealed | RoundStatus::Approved) {
                assert!(total <= pool, "round {}", round.id);
            }
            match round.status {
                RoundStatus::Closed | RoundStatus::Cancelled => assert_eq!(
                    paid + skipped + round.refunded.u128(),
                    pool,
                    "round {}: paid + skipped + refunded must equal the pool",
                    round.id
                ),
                _ => {
                    assert!(round.refunded.is_zero(), "round {}", round.id);
                    held += pool - paid;
                }
            }
        }
        assert_eq!(
            self.balance(&self.addr),
            held,
            "the contract must hold exactly the unpaid pools of running rounds"
        );
    }

    /// The contribution checks of one round: a `pro_rata` round lists one
    /// contribution per funder (at most 50, the creator's among them) adding
    /// up to the pool, none returned while it runs, and once closed or
    /// cancelled every one returned and the returns adding up to `pool - paid`;
    /// a `refund_to` round lists none.
    pub fn assert_contributions(&self, round: &RoundInfo) {
        let response = self.round_response(round.id);
        match round.return_rule {
            ReturnRule::RefundTo => {
                assert_eq!(response.contributions, None, "round {}", round.id);
                assert_eq!(round.funders, 0, "round {}", round.id);
            }
            ReturnRule::ProRata => {
                let all = response
                    .contributions
                    .expect("pro_rata lists contributions");
                assert_eq!(
                    all.len() as u32,
                    round.funders,
                    "round {} funders",
                    round.id
                );
                assert!(round.funders >= 1 && round.funders <= tab_types::rounds::MAX_FUNDERS);
                assert!(
                    all.iter().any(|c| c.funder == round.creator),
                    "round {}",
                    round.id
                );
                let added: u128 = all.iter().map(|c| c.amount.u128()).sum();
                assert_eq!(
                    added,
                    round.pool.u128(),
                    "round {}: contributions make the pool",
                    round.id
                );
                match round.status {
                    RoundStatus::Closed | RoundStatus::Cancelled => {
                        let back: u128 = all
                            .iter()
                            .map(|c| c.returned.expect("returned at the end").u128())
                            .sum();
                        assert_eq!(
                            back,
                            round.pool.u128() - round.paid.u128(),
                            "round {}: returns make pool - paid",
                            round.id
                        );
                        assert!(all.iter().all(|c| c.returned_to.is_some()));
                    }
                    _ => assert!(
                        all.iter()
                            .all(|c| c.returned.is_none() && c.returned_to.is_none()),
                        "round {}",
                        round.id
                    ),
                }
            }
        }
    }

    /// The money checks of one Merkle-mode round against the tree it was
    /// sealed with (an unsealed round has no claims and no money out); returns
    /// what the contract must still hold for it.
    fn assert_tree_books(&self, round: &RoundInfo) -> u128 {
        assert!(
            self.lines(round.id).is_empty(),
            "a Merkle round stores no lines"
        );
        assert_eq!(round.cursor, 0, "round {}", round.id);
        let claims = self.claims(round.id);
        let amount = |index: u32| -> u128 { self.tree(round.id).leaves[index as usize].amount };
        let sum = |want: fn(&LineState) -> bool| -> u128 {
            claims
                .iter()
                .filter(|c| want(&c.state))
                .map(|c| amount(c.index))
                .sum()
        };
        let paid = sum(|s| matches!(s, LineState::Paid));
        let skipped = sum(|s| matches!(s, LineState::Skipped { .. }));
        assert!(claims.iter().all(|c| c.state != LineState::Pending));
        // One payment per address and per DID per round, whatever the tree lists.
        let mut paid_addresses = std::collections::BTreeSet::new();
        let mut paid_dids = std::collections::BTreeSet::new();
        for claim in claims.iter().filter(|c| c.state == LineState::Paid) {
            let leaf = &self.tree(round.id).leaves[claim.index as usize];
            assert!(
                paid_addresses.insert(leaf.address.clone()),
                "round {}: address {} paid twice",
                round.id,
                leaf.address
            );
            assert!(
                paid_dids.insert(leaf.did.clone()),
                "round {}: DID {} paid twice",
                round.id,
                leaf.did
            );
        }
        assert_eq!(round.paid.u128(), paid, "round {} paid", round.id);
        assert_eq!(round.skipped.u128(), skipped, "round {} skipped", round.id);
        assert_eq!(
            round.processed,
            claims.len() as u32,
            "round {} processed",
            round.id
        );
        let pool = round.pool.u128();
        assert!(paid + skipped <= round.total.u128(), "round {}", round.id);
        assert!(round.total <= round.pool, "round {}", round.id);
        if let Some(tree) = self.trees.get(&round.id) {
            if round.root.is_some() {
                assert_eq!(round.root, Some(tree.root_hex()), "round {}", round.id);
                assert_eq!(round.line_count, tree.count(), "round {}", round.id);
                // A round sealed before 0.4.0 has no version: its tree is version 1.
                assert_eq!(
                    round.tree_version.unwrap_or(1),
                    tree.version,
                    "round {}",
                    round.id
                );
            }
        }
        match round.status {
            RoundStatus::Closed | RoundStatus::Cancelled => {
                assert_eq!(
                    paid + skipped + round.refunded.u128(),
                    pool,
                    "round {}: paid + skipped + refunded must equal the pool",
                    round.id
                );
                0
            }
            _ => {
                assert!(round.refunded.is_zero(), "round {}", round.id);
                pool - paid
            }
        }
    }
}

/// One MEC in base units.
pub const ONE: u128 = MEC;

/// A round exactly as tab-rounds 0.3.0 stored it: a frozen copy of that
/// layout, so a store written by 0.3.0 can be rebuilt from today's rounds.
#[cosmwasm_schema::cw_serde]
pub struct RoundInfoV030 {
    pub id: u64,
    pub creator: Addr,
    pub creator_did: String,
    pub region: String,
    pub min_kyc: u8,
    pub denom: String,
    pub pool: Uint128,
    pub approvers: Vec<tab_types::rounds::Approver>,
    pub quorum: u32,
    pub approve_by: u64,
    pub pay_by: u64,
    pub refund_to: Addr,
    pub title: String,
    pub purpose_hash: HexBinary,
    pub split_version: u32,
    pub records_hash: Option<HexBinary>,
    pub draft_hash: Option<HexBinary>,
    pub split_hash: Option<HexBinary>,
    pub line_count: u32,
    pub total: Uint128,
    pub cursor: u32,
    pub processed: u32,
    pub paid: Uint128,
    pub skipped: Uint128,
    pub refunded: Uint128,
    pub approvals: u32,
    pub status: RoundStatus,
    pub created_at: u64,
    #[serde(default)]
    pub mode: RoundMode,
    pub root: Option<HexBinary>,
}

impl From<&RoundInfo> for RoundInfoV030 {
    fn from(r: &RoundInfo) -> Self {
        RoundInfoV030 {
            id: r.id,
            creator: r.creator.clone(),
            creator_did: r.creator_did.clone(),
            region: r.region.clone(),
            min_kyc: r.min_kyc,
            denom: r.denom.clone(),
            pool: r.pool,
            approvers: r.approvers.clone(),
            quorum: r.quorum,
            approve_by: r.approve_by,
            pay_by: r.pay_by,
            refund_to: r.refund_to.clone(),
            title: r.title.clone(),
            purpose_hash: r.purpose_hash.clone(),
            split_version: r.split_version,
            records_hash: r.records_hash.clone(),
            draft_hash: r.draft_hash.clone(),
            split_hash: r.split_hash.clone(),
            line_count: r.line_count,
            total: r.total,
            cursor: r.cursor,
            processed: r.processed,
            paid: r.paid,
            skipped: r.skipped,
            refunded: r.refunded,
            approvals: r.approvals,
            status: r.status.clone(),
            created_at: r.created_at,
            mode: r.mode.clone(),
            root: r.root.clone(),
        }
    }
}

impl Rounds {
    /// Rewrites the stored rounds `ids` exactly as 0.3.0 wrote them (no
    /// `tree_version`, `return_rule`, `funders`, and no contributions), so
    /// they stand for rounds created before the upgrade. A round must not have
    /// been sealed with a version 2 tree, which 0.3.0 could not seal.
    pub fn store_as_v030(&mut self, ids: &[u64]) {
        let addr = self.addr.clone();
        let mut storage = self.chain.app.contract_storage_mut(&addr);
        for &id in ids {
            let round = tab_rounds::state::ROUNDS
                .load(storage.as_ref(), id)
                .unwrap();
            assert_ne!(
                round.tree_version,
                Some(2),
                "0.3.0 never sealed a version 2 tree"
            );
            let old = cosmwasm_std::to_json_vec(&RoundInfoV030::from(&round)).unwrap();
            assert!(!String::from_utf8_lossy(&old).contains("return_rule"));
            storage
                .as_mut()
                .set(&tab_rounds::state::ROUNDS.key(id), &old);
            let funders: Vec<Addr> = tab_rounds::state::CONTRIBUTIONS
                .prefix(id)
                .keys(storage.as_ref(), None, None, cosmwasm_std::Order::Ascending)
                .collect::<cosmwasm_std::StdResult<_>>()
                .unwrap();
            for funder in funders {
                tab_rounds::state::CONTRIBUTIONS.remove(storage.as_mut(), (id, &funder));
            }
        }
    }
}
