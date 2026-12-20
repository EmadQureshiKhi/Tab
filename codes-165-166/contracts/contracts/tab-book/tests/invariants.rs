//! Long randomized runs: random sequences of deliveries, settlements, batch
//! settlements, disputes at every stage, delinquency marks, vault financing,
//! prepays and time, with every invariant of BRIEF 6.10 checked after every
//! step (`Book::check_invariants`), plus two that need the step itself:
//! a delinquent person's deliveries all fail, and settling reads no ME ID.
//!
//! Seeds are fixed so a failure reproduces; `TAB_BOOK_SEEDS` and
//! `TAB_BOOK_STEPS` run more.

mod common;

use common::*;
use cosmwasm_std::{Addr, Uint128};
use tab_book::ContractError;
use tab_testing::{MEC, UMEC};
use tab_types::book::{
    DeliveryState, DisputeStatus, DisputesResponse, ExecuteMsg, QueryMsg, SettleItem, TabInfo,
    TabsResponse,
};
use tab_types::registry::ServiceTier;

/// xorshift64*: small, deterministic, good enough to pick actions.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> Option<&'a T> {
        if items.is_empty() {
            None
        } else {
            Some(&items[self.below(items.len() as u64) as usize])
        }
    }
}

struct Person {
    did: &'static str,
    owner: Addr,
}

struct World {
    t: Book,
    rng: Rng,
    people: Vec<Person>,
    agents: Vec<(usize, Agent)>,
    services: Vec<String>,
    keeper: Addr,
    counts: [u32; 10],
}

const SERVICE_C: &str = "tab.demo.c";

impl World {
    fn new(seed: u64) -> Self {
        let mut t = Book::new();
        t.add_service(SERVICE_B, ServiceTier::Curated, BOND);
        t.add_service(SERVICE_C, ServiceTier::Permissionless, BOND);
        let services = vec![
            SERVICE.to_string(),
            SERVICE_B.to_string(),
            SERVICE_C.to_string(),
        ];
        t.set_vault();

        let people = vec![
            Person {
                did: DID_TWO,
                owner: t.chain.people.level_two.clone(),
            },
            Person {
                did: DID_TWO_B,
                owner: t.chain.people.level_two_b.clone(),
            },
        ];
        let mut agents = vec![];
        for (p, person) in people.iter().enumerate() {
            t.register(&person.owner);
            for i in 0..2 {
                let a = agent(&format!("seed {seed} person {p} agent {i}"));
                t.add_agent(&person.owner, &a, 1_000 * MEC);
                for service in &services {
                    t.authorise(&a, service, 1_000 * MEC);
                }
                agents.push((p, a));
            }
        }
        let keeper = t.chain.account("keeper");
        t.chain.fund(&keeper, 1_000_000 * MEC, UMEC);
        World {
            t,
            rng: Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1),
            people,
            agents,
            services,
            keeper,
            counts: [0; 10],
        }
    }

    fn tabs(&self) -> Vec<TabInfo> {
        let mut all = vec![];
        for person in &self.people {
            let page: TabsResponse = self.t.query(&QueryMsg::Tabs {
                did: person.did.into(),
                start_after: None,
                limit: Some(100),
            });
            all.extend(page.tabs);
        }
        all
    }

    fn step(&mut self) {
        match self.rng.below(100) {
            0..=37 => self.record(),
            38..=51 => self.settle(),
            52..=56 => self.settle_batch(),
            57..=67 => self.open_dispute(),
            68..=79 => self.answer_dispute(),
            80..=84 => self.mark(),
            85..=88 => self.finance(),
            89..=90 => self.prepay(),
            _ => {
                let secs = 1 + self.rng.below(120);
                self.t.advance(secs);
                self.counts[9] += 1;
            }
        }
        self.t.check_invariants();
    }

    fn record(&mut self) {
        let service = self.rng.pick(&self.services).unwrap().clone();
        let count = 1 + self.rng.below(4);
        let mut items = vec![];
        let mut nonces: Vec<(usize, u64)> = vec![];
        for _ in 0..count {
            let i = self.rng.below(self.agents.len() as u64) as usize;
            let a = &self.agents[i].1;
            let nonce = match nonces.iter_mut().find(|(j, _)| *j == i) {
                Some((_, n)) => {
                    *n += 1;
                    *n
                }
                None => {
                    let n = self.t.next_nonce(a, &service);
                    nonces.push((i, n));
                    n
                }
            };
            let units = if self.rng.chance(5) {
                0
            } else {
                1 + self.rng.below(30)
            };
            let mut item = self.t.item(a, &service, units, PRICE, nonce);
            if self.rng.chance(5) {
                item.expected_unit_price = Uint128::new(PRICE + 1);
            }
            if self.rng.chance(3) {
                item.nonce = 0;
            }
            items.push((self.agents[i].0, item));
        }
        let delinquent: Vec<bool> = self
            .people
            .iter()
            .map(|person| self.t.owner(person.did).delinquent_tabs > 0)
            .collect();
        let operator = self.t.operators[&service].clone();
        let (_, result) = self
            .t
            .record_as(&operator, items.iter().map(|(_, i)| i.clone()).collect());
        // A delinquent person's deliveries all fail.
        for recorded in &result.recorded {
            let person = items[recorded.index as usize].0;
            assert!(!delinquent[person], "a delinquent person was charged");
        }
        self.counts[0] += result.recorded.len() as u32;
    }

    fn settle(&mut self) {
        let open: Vec<TabInfo> = self
            .tabs()
            .into_iter()
            .filter(|tab| tab.last_seq > tab.settled_seq)
            .collect();
        let Some(tab) = self.rng.pick(&open).cloned() else {
            return;
        };
        let through = tab.settled_seq + 1 + self.rng.below(tab.last_seq - tab.settled_seq);
        let due = self.t.due(&tab.did, &tab.service_id, through).due.u128();
        let keeper = self.keeper.clone();
        // A surplus is refused; legacy credit (left by surpluses before
        // 0.4.0) is seeded instead, so prepaid paths still run.
        let credit = if self.rng.chance(20) {
            let surplus = 1 + self.rng.below(5) as u128 * PRICE;
            let refused = self.t.err_with(
                &keeper,
                ExecuteMsg::Settle {
                    did: tab.did.clone(),
                    service_id: tab.service_id.clone(),
                    denom: UMEC.to_string(),
                    through_seq: through,
                },
                &umec(due + surplus),
            );
            assert!(
                matches!(refused, ContractError::FundsMismatch { .. }),
                "{refused:?}"
            );
            self.rng.below(5) as u128 * PRICE
        } else {
            0
        };
        self.t.chain.dids.reset_reads();
        let (_, result) = self
            .t
            .settle(&keeper, &tab.did, &tab.service_id, through, due);
        assert_eq!(self.t.chain.dids.reads(), 0, "settling read ME ID");
        assert_eq!(result.settlements[0].due.u128(), due);
        if credit > 0 {
            self.t.seed_credit(&tab.did, &tab.service_id, credit);
        }
        self.counts[1] += 1;
    }

    fn settle_batch(&mut self) {
        let open: Vec<TabInfo> = self
            .tabs()
            .into_iter()
            .filter(|tab| tab.last_seq > tab.settled_seq)
            .collect();
        if open.is_empty() {
            return;
        }
        let mut items = vec![];
        let mut total = 0u128;
        for tab in open.iter().take(1 + self.rng.below(3) as usize) {
            let through = tab.settled_seq + 1 + self.rng.below(tab.last_seq - tab.settled_seq);
            total += self.t.due(&tab.did, &tab.service_id, through).due.u128();
            items.push(SettleItem {
                did: tab.did.clone(),
                service_id: tab.service_id.clone(),
                denom: UMEC.into(),
                through_seq: through,
            });
        }
        let keeper = self.keeper.clone();
        let funds = if total == 0 { vec![] } else { umec(total) };
        self.t.chain.dids.reset_reads();
        self.t
            .ok_with(&keeper, ExecuteMsg::SettleBatch { items }, &funds);
        assert_eq!(self.t.chain.dids.reads(), 0, "settling read ME ID");
        self.counts[2] += 1;
    }

    fn open_dispute(&mut self) {
        let tabs: Vec<TabInfo> = self
            .tabs()
            .into_iter()
            .filter(|tab| tab.last_seq > tab.settled_seq)
            .collect();
        let Some(tab) = self.rng.pick(&tabs).cloned() else {
            return;
        };
        let now = self.t.now();
        let candidates: Vec<_> = self
            .t
            .deliveries(&tab.did, &tab.service_id)
            .into_iter()
            .filter(|d| !d.settled && d.state == DeliveryState::Open && now <= d.dispute_by)
            .collect();
        let Some(d) = self.rng.pick(&candidates).cloned() else {
            return;
        };
        let owner = self
            .people
            .iter()
            .find(|p| p.did == tab.did)
            .unwrap()
            .owner
            .clone();
        let msg = ExecuteMsg::OpenDispute {
            did: tab.did.clone(),
            service_id: tab.service_id.clone(),
            denom: UMEC.into(),
            seq: d.seq,
            reason_hash: cosmwasm_std::HexBinary::from([3u8; 32]),
        };
        // Only the part not paid from prepaid credit is escrowed (no coin when
        // credit paid all of it). The cap or the count may refuse it; a
        // refusal changes nothing.
        let cash = (d.amount - d.from_prepaid).u128();
        let funds = if cash == 0 { vec![] } else { umec(cash) };
        if self.t.exec(&owner, &msg, &funds).is_ok() {
            self.counts[3] += 1;
            if !d.from_prepaid.is_zero() {
                self.counts[8] += 1;
            }
        }
    }

    fn answer_dispute(&mut self) {
        let person = self.rng.below(self.people.len() as u64) as usize;
        let did = self.people[person].did;
        let owner = self.people[person].owner.clone();
        let list: DisputesResponse = self.t.query(&QueryMsg::Disputes {
            did: did.into(),
            start_after: None,
            limit: Some(100),
        });
        let live: Vec<_> = list
            .disputes
            .into_iter()
            .filter(|d| {
                matches!(
                    d.status,
                    DisputeStatus::Open | DisputeStatus::Contested | DisputeStatus::Escalated
                )
            })
            .collect();
        let Some(d) = self.rng.pick(&live).cloned() else {
            return;
        };
        let operator = self.t.operators[&d.service_id].clone();
        let (did, service_id, denom, seq) =
            (d.did.clone(), d.service_id.clone(), d.denom.clone(), d.seq);
        let expire = self.rng.chance(25);
        let (sender, msg) = if expire {
            (
                self.keeper.clone(),
                ExecuteMsg::ResolveExpired {
                    did,
                    service_id,
                    denom,
                    seq,
                },
            )
        } else {
            match d.status {
                DisputeStatus::Open if self.rng.chance(50) => (
                    operator,
                    ExecuteMsg::AcceptDispute {
                        did,
                        service_id,
                        denom,
                        seq,
                    },
                ),
                DisputeStatus::Open => (
                    operator,
                    ExecuteMsg::ContestDispute {
                        did,
                        service_id,
                        denom,
                        seq,
                        reason_hash: cosmwasm_std::HexBinary::from([4u8; 32]),
                    },
                ),
                DisputeStatus::Contested => (
                    owner,
                    ExecuteMsg::EscalateDispute {
                        did,
                        service_id,
                        denom,
                        seq,
                    },
                ),
                _ => (
                    self.t.curation.clone(),
                    ExecuteMsg::RuleDispute {
                        did,
                        service_id,
                        denom,
                        seq,
                        for_owner: self.rng.chance(50),
                    },
                ),
            }
        };
        // A passed or unpassed deadline may refuse it; a refusal changes nothing.
        if self.t.exec(&sender, &msg, &[]).is_ok() {
            self.counts[4] += 1;
        }
    }

    fn mark(&mut self) {
        let tabs: Vec<TabInfo> = self
            .tabs()
            .into_iter()
            .filter(|tab| tab.last_seq > tab.settled_seq)
            .collect();
        let Some(tab) = self.rng.pick(&tabs).cloned() else {
            return;
        };
        let seq = tab.settled_seq + 1 + self.rng.below(tab.last_seq - tab.settled_seq);
        let keeper = self.keeper.clone();
        let msg = ExecuteMsg::MarkDelinquent {
            did: tab.did.clone(),
            service_id: tab.service_id.clone(),
            denom: UMEC.into(),
            seq,
        };
        if self.t.exec(&keeper, &msg, &[]).is_ok() {
            self.counts[5] += 1;
        }
    }

    fn finance(&mut self) {
        let tabs: Vec<TabInfo> = self
            .tabs()
            .into_iter()
            .filter(|tab| tab.last_seq > tab.settled_seq.max(tab.financed_seq))
            .collect();
        let Some(tab) = self.rng.pick(&tabs).cloned() else {
            return;
        };
        let floor = tab.settled_seq.max(tab.financed_seq);
        let through = floor + 1 + self.rng.below(tab.last_seq - floor);
        self.t
            .finance(&tab.did, &tab.service_id, through)
            .unwrap_or_else(|e| panic!("set_financed failed: {e:?}"));
        self.counts[6] += 1;
    }

    fn prepay(&mut self) {
        let service = self.rng.pick(&self.services).unwrap().clone();
        let amount = 1 + self.rng.below(1_000_000) as u128;
        let keeper = self.keeper.clone();
        self.t.ok_with(
            &keeper,
            ExecuteMsg::Prepay {
                service_id: service,
                reference: format!("ref-{}", self.rng.next()),
            },
            &umec(amount),
        );
        self.counts[7] += 1;
    }
}

fn run(seed: u64, steps: usize) -> [u32; 10] {
    let mut world = World::new(seed);
    for _ in 0..steps {
        world.step();
    }
    world.counts
}

fn env_number(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[test]
fn random_runs_keep_every_invariant() {
    let seeds = env_number("TAB_BOOK_SEEDS", 6);
    let steps = env_number("TAB_BOOK_STEPS", 250) as usize;
    let mut total = [0u32; 10];
    for seed in 1..=seeds {
        let counts = run(seed, steps);
        for (sum, c) in total.iter_mut().zip(counts) {
            *sum += c;
        }
    }
    eprintln!("actions over {seeds} runs of {steps} steps: {total:?}");
    // Every kind of action actually happened, so the run exercised them all.
    let names = [
        "deliveries recorded",
        "settlements",
        "batch settlements",
        "disputes opened",
        "dispute answers",
        "delinquency marks",
        "financings",
        "prepays",
        "disputes of deliveries paid from credit",
        "time steps",
    ];
    for (i, name) in names.iter().enumerate() {
        if !name.is_empty() {
            assert!(total[i] > 0, "no {name} in {seeds} runs: {total:?}");
        }
    }
}
