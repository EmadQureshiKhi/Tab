//! Randomized runs of the vault with the real registry, bond, book and
//! curation: deposits, redemptions, deliveries, advances, settlements,
//! disputes both ways, write-downs, transfers and time, in random order.
//! `World::step` checks every contract's invariants after each step: the
//! vault's books against its balance and against tab-book, and its share
//! price never falling without a realised loss. Each run ends with every
//! tab settled and every lender leaving: nobody's money stays behind.

use cosmwasm_std::{coins, Addr, Uint128};
use tab_testing::{HOME_REGION, MEC, UMEC};
use tab_tests_integration::*;
use tab_types::book::{DeliveryState, ExecuteMsg as BookMsg};
use tab_types::vault::{ExecuteMsg, VaultParams};

/// A small deterministic generator (xorshift64*), so a failing seed replays.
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
        self.next() % n.max(1)
    }

    fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len() as u64) as usize]
    }
}

struct Person {
    owner: Addr,
    did: String,
    agents: Vec<(String, Agent)>,
}

struct Run {
    w: World,
    rng: Rng,
    lenders: Vec<Addr>,
    people: Vec<Person>,
    services: Vec<String>,
    counts: [u32; 16],
    beyond_bond: bool,
    /// Write-downs whose loss went beyond holdback and Bond.
    uncovered: u32,
}

const DIDS: [&str; 3] = ["2612160000001", "2612160000002", "2612160000003"];

impl Run {
    fn new(seed: u64, params: VaultParams, drains: bool) -> Self {
        let mut w = World::deploy();
        w.register_demo_services(MEC);
        w.make_curated(SERVICE_A);
        w.make_curated(SERVICE_C);
        let beyond_bond = drains;
        w.deploy_vault(params);
        let services = vec![SERVICE_A.to_string(), SERVICE_C.to_string()];
        let mut people = vec![];
        for (i, did) in DIDS.iter().enumerate() {
            let owner = w.person(&format!("prop person {i}"), did, 2, HOME_REGION);
            w.chain.fund(&owner, 1_000 * MEC, UMEC);
            w.register_owner(&owner);
            let mut agents = vec![];
            for service in &services {
                let a = agent(&format!("prop agent {i} {service}"));
                w.add_agent(&owner, did, &a, 1_000 * MEC);
                w.authorise(&a, service, 1_000 * MEC);
                agents.push((service.clone(), a));
            }
            people.push(Person {
                owner,
                did: did.to_string(),
                agents,
            });
        }
        let mut lenders = vec![];
        for i in 0..3 {
            let l = w.account(&format!("prop lender {i}"));
            w.chain.fund(&l, 1_000 * MEC, UMEC);
            lenders.push(l);
        }
        Run {
            w,
            rng: Rng(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1),
            lenders,
            people,
            services,
            counts: [0; 16],
            beyond_bond,
            uncovered: 0,
        }
    }

    fn vault(&mut self, who: &Addr, msg: ExecuteMsg, funds: &[cosmwasm_std::Coin]) -> bool {
        self.w.vault_exec(who, &msg, funds).is_ok()
    }

    fn step(&mut self) {
        // Weighted so that crunches, write-downs and queue fills all happen.
        // Bond drains (14) only where cover goes beyond the Bond, so a
        // write-down can be uncovered there.
        const OPS: [usize; 26] = [
            0, 0, 1, 1, 1, 2, 2, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 9, 10, 11, 12, 13,
        ];
        const OPS_BEYOND_BOND: [usize; 28] = [
            0, 0, 1, 1, 1, 2, 2, 3, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 7, 8, 9, 9, 10, 11, 12, 13, 14,
            11,
        ];
        let op = if self.beyond_bond {
            *self.rng.pick(&OPS_BEYOND_BOND)
        } else {
            *self.rng.pick(&OPS)
        };
        let ok = match op {
            0 => {
                let l = self.rng.pick(&self.lenders).clone();
                let amount = 1_001 + self.rng.below(5_000_000) as u128;
                self.vault(&l, ExecuteMsg::Deposit {}, &coins(amount, UMEC))
            }
            1 => {
                let l = self.rng.pick(&self.lenders).clone();
                let shares = self.w.shares_of(&l);
                let amount = (shares * (1 + self.rng.below(100) as u128)) / 100;
                amount > 0
                    && self.vault(
                        &l,
                        ExecuteMsg::RequestRedeem {
                            shares: Uint128::new(amount),
                        },
                        &[],
                    )
            }
            2 => {
                let l = self.rng.pick(&self.lenders).clone();
                self.vault(&l, ExecuteMsg::Withdraw { limit: None }, &[])
            }
            3 => {
                let l = self.rng.pick(&self.lenders).clone();
                self.vault(&l, ExecuteMsg::ProcessQueue { limit: None }, &[])
            }
            4 => {
                let p = self.rng.below(self.people.len() as u64) as usize;
                let a = self.rng.below(2) as usize;
                let units = 1 + self.rng.below(4);
                let (service, agent) = &self.people[p].agents[a];
                let service = service.clone();
                let item = self.w.item(agent, &service, units);
                let (_, result) = self.w.record(&service, vec![item]);
                result.rejected.is_empty()
            }
            5 => {
                let p = self.rng.below(self.people.len() as u64) as usize;
                let service = self.rng.pick(&self.services).clone();
                let did = self.people[p].did.clone();
                let tab = match self.try_tab(&did, &service) {
                    Some(t) => t,
                    None => return,
                };
                let floor = tab.settled_seq.max(tab.financed_seq);
                if tab.last_seq <= floor {
                    return;
                }
                let through = floor + 1 + self.rng.below(tab.last_seq - floor);
                self.w.take_advance(&service, &did, through).is_ok()
            }
            6 => {
                let p = self.rng.below(self.people.len() as u64) as usize;
                let service = self.rng.pick(&self.services).clone();
                let did = self.people[p].did.clone();
                let Some(tab) = self.try_tab(&did, &service) else {
                    return;
                };
                if tab.last_seq <= tab.settled_seq {
                    return;
                }
                let through = tab.settled_seq + 1 + self.rng.below(tab.last_seq - tab.settled_seq);
                let due = self.w.due(&did, &service, through).due.u128();
                let payer = self.rng.pick(&self.lenders).clone();
                let funds = if due == 0 { vec![] } else { coins(due, UMEC) };
                self.w
                    .book_exec(
                        &payer,
                        &BookMsg::Settle {
                            did: did.clone(),
                            service_id: service.clone(),
                            denom: UMEC.into(),
                            through_seq: through,
                        },
                        &funds,
                    )
                    .is_ok()
            }
            7 | 8 => self.dispute(op == 7),
            9 => {
                let p = self.rng.below(self.people.len() as u64) as usize;
                let service = self.rng.pick(&self.services).clone();
                let did = self.people[p].did.clone();
                let who = self.rng.pick(&self.lenders).clone();
                let msg = self.w.write_down_msg(&did, &service);
                let res = self.w.vault_exec(&who, &msg, &[]);
                if let Ok(res) = &res {
                    if attr(
                        one(res, tab_types::events::kind::VAULT_LOSS),
                        tab_types::events::key::UNCOVERED,
                    ) != "0"
                    {
                        self.uncovered += 1;
                    }
                }
                res.is_ok()
            }
            10 => {
                let service = self.rng.pick(&self.services).clone();
                let who = self.rng.pick(&self.lenders).clone();
                self.vault(
                    &who,
                    ExecuteMsg::PayService {
                        service_id: service,
                    },
                    &[],
                )
            }
            11 => {
                let secs = self.rng.below(700);
                self.w.advance(secs);
                true
            }
            12 => {
                let from = self.rng.pick(&self.lenders).clone();
                let to = self.rng.pick(&self.lenders).clone();
                let shares = self.w.shares_of(&from);
                let amount = shares / (1 + self.rng.below(4) as u128);
                amount > 0
                    && self.vault(
                        &from,
                        ExecuteMsg::Transfer {
                            recipient: to.to_string(),
                            amount: Uint128::new(amount),
                        },
                        &[],
                    )
            }
            13 => {
                let who = self.rng.pick(&self.lenders).clone();
                let id = 1 + self.rng.below(3);
                self.vault(&who, ExecuteMsg::ClaimRecovery { write_down_id: id }, &[])
            }
            14 => {
                // The vault falls silent long enough for the service to take
                // its Bond down to half of what the vault requires: the one
                // way a loss can go beyond the Bond.
                let service = self.rng.pick(&self.services).clone();
                let exposure: tab_types::vault::ServiceExposureResponse =
                    self.w.vault_query(&tab_types::vault::QueryMsg::Service {
                        service_id: service.clone(),
                    });
                let free: tab_types::bond::FreeResponse = self.w.query(
                    &self.w.bond,
                    &tab_types::bond::QueryMsg::Free {
                        service_id: service.clone(),
                        denom: UMEC.into(),
                    },
                );
                let keep = exposure.required_bond.u128() / 2;
                if exposure.required_bond.is_zero() || free.free.u128() <= keep {
                    return;
                }
                self.w.drain_bond_past_a_silent_vault(&service, keep);
                true
            }
            _ => {
                let service = self.rng.pick(&self.services).clone();
                let owner = self.w.service_owner.clone();
                let bond = self.w.bond.clone();
                self.w
                    .step(
                        &owner,
                        &bond,
                        &tab_types::bond::ExecuteMsg::Withdraw {
                            service_id: service,
                            denom: UMEC.into(),
                        },
                        &[],
                    )
                    .is_ok()
            }
        };
        if ok {
            self.counts[op] += 1;
        }
    }

    fn try_tab(&self, did: &str, service: &str) -> Option<tab_types::book::TabInfo> {
        let res: anyhow::Result<tab_types::book::TabResponse> = self
            .w
            .chain
            .app
            .wrap()
            .query_wasm_smart(
                &self.w.book,
                &tab_types::book::QueryMsg::Tab {
                    did: did.into(),
                    service_id: service.into(),
                    denom: UMEC.into(),
                },
            )
            .map_err(Into::into);
        res.ok().map(|r| r.tab)
    }

    /// The owner disputes their latest open delivery; the service accepts
    /// (`refund`) or contests and lets it expire into a release. A refunded
    /// financed delivery is recorded as a loss.
    fn dispute(&mut self, refund: bool) -> bool {
        let p = self.rng.below(self.people.len() as u64) as usize;
        let service = self.rng.pick(&self.services).clone();
        let did = self.people[p].did.clone();
        let owner = self.people[p].owner.clone();
        if self.try_tab(&did, &service).is_none() {
            return false;
        }
        let now = self.w.now();
        let Some(d) = self
            .w
            .deliveries(&did, &service)
            .into_iter()
            .rev()
            .find(|d| {
                !d.settled
                    && d.state == DeliveryState::Open
                    && d.from_prepaid.is_zero()
                    && now <= d.dispute_by
            })
        else {
            return false;
        };
        let target = |s: &str| (did.clone(), s.to_string(), UMEC.to_string(), d.seq);
        let (did_, service_id, denom, seq) = target(&service);
        if self
            .w
            .book_exec(
                &owner,
                &BookMsg::OpenDispute {
                    did: did_.clone(),
                    service_id: service_id.clone(),
                    denom: denom.clone(),
                    seq,
                    reason_hash: hash_of("random dispute"),
                },
                &coins(d.amount.u128(), UMEC),
            )
            .is_err()
        {
            return false;
        }
        let operator = self.w.services[&service].operator.clone();
        if refund {
            self.w.book_ok(
                &operator,
                BookMsg::AcceptDispute {
                    did: did_.clone(),
                    service_id: service_id.clone(),
                    denom: denom.clone(),
                    seq,
                },
                &[],
            );
            let anyone = self.lenders[0].clone();
            let _ = self.w.vault_exec(
                &anyone,
                &ExecuteMsg::RecoverDispute {
                    did: did_,
                    service_id,
                    seq,
                },
                &[],
            );
        } else {
            self.w.book_ok(
                &operator,
                BookMsg::ContestDispute {
                    did: did_.clone(),
                    service_id: service_id.clone(),
                    denom: denom.clone(),
                    seq,
                    reason_hash: hash_of("it was delivered"),
                },
                &[],
            );
            self.w.advance(ESCALATION_WINDOW + 1);
            let anyone = self.lenders[0].clone();
            self.w.book_ok(
                &anyone,
                BookMsg::ResolveExpired {
                    did: did_,
                    service_id,
                    denom,
                    seq,
                },
                &[],
            );
        }
        true
    }

    /// Everyone pays and every lender leaves.
    fn wind_down(&mut self) {
        self.w
            .advance(RESPONSE_WINDOW + ESCALATION_WINDOW + RULING_WINDOW + 1);
        // Expire any dispute still open.
        for p in 0..self.people.len() {
            let did = self.people[p].did.clone();
            for service in self.services.clone() {
                if self.try_tab(&did, &service).is_none() {
                    continue;
                }
                for d in self.w.deliveries(&did, &service) {
                    if matches!(
                        d.state,
                        DeliveryState::Disputed
                            | DeliveryState::Contested
                            | DeliveryState::Escalated
                    ) {
                        let anyone = self.lenders[0].clone();
                        let _ = self.w.book_exec(
                            &anyone,
                            &BookMsg::ResolveExpired {
                                did: did.clone(),
                                service_id: service.clone(),
                                denom: UMEC.into(),
                                seq: d.seq,
                            },
                            &[],
                        );
                    }
                }
                if let Some(tab) = self.try_tab(&did, &service) {
                    let due = if tab.last_seq > tab.settled_seq {
                        self.w.due(&did, &service, tab.last_seq).due.u128()
                    } else {
                        0
                    };
                    if due > 0 {
                        let owner = self.people[p].owner.clone();
                        let funds = if due == 0 { vec![] } else { coins(due, UMEC) };
                        self.w
                            .book_exec(
                                &owner,
                                &BookMsg::Settle {
                                    did: did.clone(),
                                    service_id: service.clone(),
                                    denom: UMEC.into(),
                                    through_seq: tab.last_seq,
                                },
                                &funds,
                            )
                            .unwrap();
                    }
                }
                // Refunds of financed deliveries not yet recorded.
                for d in self.w.deliveries(&did, &service) {
                    if d.state == DeliveryState::Refunded {
                        let anyone = self.lenders[0].clone();
                        let _ = self.w.vault_exec(
                            &anyone,
                            &ExecuteMsg::RecoverDispute {
                                did: did.clone(),
                                service_id: service.clone(),
                                seq: d.seq,
                            },
                            &[],
                        );
                    }
                }
            }
        }
        let pool = self.w.vault_pool();
        assert_eq!(
            pool.advanced.u128(),
            0,
            "every advance came back or was lost"
        );
        for l in self.lenders.clone() {
            let shares = self.w.shares_of(&l);
            if shares > 0 {
                self.w.vault_ok(
                    &l,
                    ExecuteMsg::RequestRedeem {
                        shares: Uint128::new(shares),
                    },
                    &[],
                );
            }
            let _ = self
                .w
                .vault_exec(&l, &ExecuteMsg::Withdraw { limit: None }, &[]);
            for id in 1..=3 {
                let _ =
                    self.w
                        .vault_exec(&l, &ExecuteMsg::ClaimRecovery { write_down_id: id }, &[]);
            }
        }
        let pool = self.w.vault_pool();
        assert_eq!(pool.queued_shares.u128(), 0, "every redemption was filled");
        assert!(
            pool.total_shares.u128() <= tab_types::vault::DEAD_SHARES,
            "only the locked shares are left: {}",
            pool.total_shares
        );
        assert!(
            pool.queue_cash.u128() <= 3,
            "only rounding dust: {}",
            pool.queue_cash
        );
        for l in &self.lenders {
            let info: tab_types::vault::LenderResponse =
                self.w.vault_query(&tab_types::vault::QueryMsg::Lender {
                    address: l.to_string(),
                });
            assert_eq!(info.claimable.u128(), 0);
        }
    }
}

fn run(
    seeds: std::ops::RangeInclusive<u64>,
    steps: u32,
    params: VaultParams,
    drains: bool,
) -> ([u32; 16], u32) {
    let mut total = [0u32; 16];
    let mut uncovered = 0;
    for seed in seeds {
        let mut r = Run::new(seed, params.clone(), drains);
        for _ in 0..steps {
            r.step();
        }
        r.wind_down();
        for (t, c) in total.iter_mut().zip(r.counts) {
            *t += c;
        }
        uncovered += r.uncovered;
    }
    (total, uncovered)
}

#[test]
fn random_runs_keep_every_invariant_and_every_lender_can_leave() {
    let (counts, _) = run(
        1..=10,
        160,
        VaultParams {
            did_cap_bps: 5_000,
            ..World::vault_params()
        },
        false,
    );
    // Every kind of step from deposits to share transfers (operations 0 to
    // 12) succeeded somewhere; recovery claims (13) are not required here,
    // and Bond drains (14) belong to the runs beyond the Bond.
    for (op, count) in counts.iter().enumerate().take(13) {
        assert!(*count > 0, "operation {op} never succeeded: {counts:?}");
    }
}

#[test]
fn random_runs_with_bonds_drained_past_a_silent_vault_keep_every_invariant() {
    let (counts, uncovered) = run(
        101..=110,
        160,
        VaultParams {
            did_cap_bps: 10_000,
            ..World::vault_params()
        },
        true,
    );
    assert!(counts[5] > 0, "advances happened: {counts:?}");
    assert!(counts[9] > 0, "write-downs happened: {counts:?}");
    assert!(
        uncovered > 0,
        "some write-down went beyond the Bond: {counts:?}"
    );
}
