//! Shared harness for the tab-rounds tests on `tab_testing::me_app`.
//!
//! Every successful call has its `tab_*` events checked with
//! `tab_types::events::check`, and `assert_books` checks the money of every
//! round against the contract's bank balance.
#![allow(dead_code)]

use cosmwasm_std::{coins, from_json, Addr, Coin, Event, HexBinary, Uint128};
use cw_multi_test::{AppResponse, ContractWrapper, Executor};
use sha2::{Digest, Sha256};
use tab_rounds::{contract, query, ContractError};
use tab_testing::{DidRecord, MeChain, HOME_REGION, MEC, OTHER_REGION, UMEC};
use tab_types::events;
use tab_types::rounds::{
    ApprovalsResponse, ExecuteMsg, InstantiateMsg, Line, LineInput, LineState, LinesResponse,
    PayResult, QueryMsg, RoundInfo, RoundResponse, RoundStatus, RoundsResponse,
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

    // ------------------------------------------------------------------ queries

    pub fn round(&self, round_id: u64) -> RoundInfo {
        self.chain
            .app
            .wrap()
            .query_wasm_smart::<RoundResponse>(&self.addr, &QueryMsg::Round { round_id })
            .unwrap()
            .round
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
}

/// One MEC in base units.
pub const ONE: u128 = MEC;
