/**
 * The simulated world: tab-book's metering, settlement, delinquency, limit
 * cache and disputes, the Bonds, the keeper and a small vault, stepped in
 * fixed ticks. Every credit limit is `creditLimit` from `@tabai/chain`, held
 * bit for bit to the contracts' `tab-limit` (`agree.ts`); the rest follows the
 * book's rules as `contracts/INTERFACES.md` states them:
 *
 * - the limit at delivery is `min(cached limit, ceiling, 95% of the
 *   counterparties' free Bonds now)`, zero while the person is delinquent;
 *   the cache moves at settlement (once per batch), when the keeper's
 *   `refresh_limit` finds it would rise, when it is first needed, and when a
 *   counterparty's free Bond falls below what the cached growth relied on;
 * - history is a ring of the latest 512 records per person and denom;
 * - a settlement record is `on_time` when the oldest open delivery it paid was
 *   inside its window, `bonded` when the service's free Bond is at least the
 *   denom's `min_bond`; each counterparty adds at most its own free Bond;
 * - the protocol fee is charged on the service's share only (financed volume
 *   pays the vault its face, no fee), rounded down; `cover_share_bps` of each
 *   fee (rounded down) stays in the cover pool and the treasury takes the
 *   rest, so revenue counts the treasury's part alone;
 * - a curated service claims cover for a tab marked delinquent: its open,
 *   unfinanced deliveries past both their settle-by and dispute windows, at
 *   most the denom's baseline on one tab at a time and at most the pool; the
 *   person's settlements of a covered tab pay the pool back first, with no fee
 *   on that part, and a covered tab is not financed. The book refuses cover to
 *   a service whose registry owner is the tab's person; every simulated
 *   service, a ring's included, is owned by an ID it never bills, so no claim
 *   here meets that refusal and a ring draws the most it could. A claim reads
 *   at most 1,000 unsettled deliveries, which no simulated tab reaches;
 * - disputes escrow the delivery, are capped at `dispute_cap_bps` of the
 *   person's unsettled charges (a tab with no open dispute may always open
 *   one, unless the person lost a dispute within `lost_dispute_cooldown_secs`)
 *   and 16 open per tab; a silent service refunds the payer, a silent owner
 *   after a contest releases to the service (a loss for the person), and a
 *   silent curation splits the escrow in half (an odd base unit to the payer;
 *   a financed delivery is refunded instead);
 * - a service that asks to withdraw its Bond (`withdrawAt`) stops counting
 *   for the vault at once, and for credit (limits, the Bond cap, `bonded`)
 *   `bond_credit_grace_secs` later;
 * - the vault advances `advance_bps - discount_bps` of face, keeps holdback,
 *   caps by Bond cover and per person, and nets a loss against holdback owed,
 *   then the service's Bond, then lenders (`tab-vault` math, rounded as there).
 *
 * Deliveries in one tick to one tab are recorded as one delivery (the gateway
 * batches anyway); calls refused for the limit are counted one by one.
 */

import { bondsStillHold, creditLimitDetail, type BondEntry, type LimitDetail, type SettlementRecord } from "@tabai/chain";

import { creditOf, DAY, type ParamSet } from "./params.js";
import { Rng } from "./rng.js";
import { HONEST, type Delays, type DelayTable, type PersonKind, type PersonSpec, type RingSpec, type Scenario, type ServiceSpec } from "./scenario.js";

const BPS = 10_000n;
const BOND_CAP_BPS = 9_500n;
const HISTORY_RING = 512;

const minB = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const maxB = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const bps = (amount: bigint, rate: bigint): bigint => (amount * rate) / BPS;
const bpsCeil = (amount: bigint, rate: bigint): bigint => (amount * rate + BPS - 1n) / BPS;

interface Service {
  readonly spec: ServiceSpec;
  readonly settlementWindow: number;
  readonly disputeWindow: number;
  /** The Bond as credit counts it (`credit` in tab-bond's answer): free, plus a withdrawal still inside its grace. */
  freeBond: bigint;
  /** When the credit grace of a requested withdrawal ends, once one is requested. */
  creditEnds: number | null;
  /** Sum of open, unsettled deliveries at this service. */
  exposure: bigint;
  peakExposure: bigint;
  /** Vault: advanced cash still out on this service's tabs. */
  advanced: bigint;
  /** Vault: holdback payable to the service. */
  holdbackOwed: bigint;
  billed: bigint;
  received: bigint;
  bondTaken: bigint;
}

type DeliveryState = "open" | "disputed" | "refunded" | "released";

interface Advance {
  readonly face: bigint;
  readonly paid: bigint;
  readonly holdback: bigint;
  readonly person: Person;
  open: bigint;
  writtenDown: boolean;
  /** Lenders' unrecovered loss on this advance. */
  lenderLoss: bigint;
  /** The person paid after the write-down. */
  paidLater: boolean;
}

interface Delivery {
  readonly seq: number;
  readonly amount: bigint;
  readonly at: number;
  readonly settleBy: number;
  readonly disputeBy: number;
  state: DeliveryState;
  settled: boolean;
  financed: Advance | null;
  /** Cash the vault paid for this delivery (its share of the advance). */
  financedPaid: bigint;
}

interface Tab {
  readonly service: Service;
  deliveries: Delivery[];
  lastSeq: number;
  firstDeliveryAt: number;
  delinquentSeq: number | null;
  openDisputes: number;
  /** What the cover pool paid the service on this tab and has not had back. */
  covered: bigint;
}

interface Person {
  readonly id: number;
  readonly spec: PersonSpec;
  readonly kind: PersonKind;
  readonly services: Service[];
  readonly tabs: Map<string, Tab>;
  readonly need: bigint;
  history: SettlementRecord[];
  historyCount: number;
  cache: bigint | null;
  /** The Bonds the cached value relies on (`bonds_used`). */
  cacheBonds: LimitDetail["bondsUsed"];
  personOpen: bigint;
  unsettled: bigint;
  disputed: bigint;
  delinquentTabs: number;
  stopped: boolean;
  advanced: bigint;
  attempted: number;
  refusedLimit: number;
  refusedDelinquent: number;
  bindingBond: number;
  bindingCeiling: number;
  usefulAt: number | null;
  wrappedAt: number | null;
  nextLook: number;
  limitByAge: Map<number, bigint>;
  /** Fees this person's settlements paid (rings' cost). */
  feesPaid: bigint;
  /** Volume settled. */
  settledVolume: bigint;
  /** Ring IDs: the limit when they attacked and what they took. */
  attackedAt: number | null;
  limitAtAttack: bigint;
  /** When the person last lost a dispute (upheld for the service). */
  lostDisputeAt: number | null;
}

interface Dispute {
  readonly person: Person;
  readonly tab: Tab;
  readonly delivery: Delivery;
  readonly fair: boolean;
  readonly resolveAt: number;
  readonly outcome: "refund" | "release" | "split";
}

export interface StageStats {
  /** Disputes where this party wanted to act at this stage. */
  wanted: number;
  /** Of those, how many acted within the window. */
  inTime: number;
}

export interface RingResult {
  readonly id: number;
  readonly services: number;
  readonly ids: number;
  readonly ringBond: bigint;
  readonly feesPaid: bigint;
  readonly washVolume: bigint;
  /** What the ring's IDs owed honest services when the run ended. */
  readonly takenFromServices: bigint;
  /** Vault cash paid to the ring's own services on its own IDs' tabs. */
  readonly takenFromVault: bigint;
  /** Of that, what the vault took back from the ring's Bonds and holdback. */
  readonly recoveredFromRing: bigint;
  /** Cover the ring's own curated services claimed on its own IDs' tabs and were not paid back. */
  readonly takenFromCover: bigint;
  readonly limitAtAttack: readonly bigint[];
  readonly daysToAttack: number | null;
}

export interface VaultResult {
  readonly deposit: bigint;
  readonly advancedTotal: bigint;
  readonly advances: number;
  readonly peakOutstanding: bigint;
  readonly lenderIncome: bigint;
  readonly treasuryIncome: bigint;
  readonly writeDowns: number;
  readonly writeDownAmount: bigint;
  readonly falseWriteDowns: number;
  readonly nettedFromHoldback: bigint;
  readonly bondTaken: bigint;
  readonly lenderLoss: bigint;
  readonly lenderRecovered: bigint;
  readonly refusedCover: number;
  readonly refusedDidCap: number;
  readonly refusedIdle: number;
}

export interface CoverResult {
  /** Into the pool from its share of protocol fees. */
  readonly funded: bigint;
  /** Paid to curated services for delinquent tabs. */
  readonly paid: bigint;
  /** Paid back by the people's settlements of covered tabs. */
  readonly refilled: bigint;
  /** In the pool when the run ended. */
  readonly pool: bigint;
  readonly claims: number;
  /** At the end: what curated services could still claim on delinquent tabs and the pool cannot pay (it is empty). */
  readonly shortfall: bigint;
  /** Of the pool's payments, what the people never paid back (defaulters, rings) when the run ended. */
  readonly lost: bigint;
}

export interface Result {
  readonly scenario: string;
  readonly denom: string;
  readonly decimals: number;
  readonly params: ParamSet;
  /** Honest calls attempted and refused (limit, delinquency), and how the limit bound. */
  readonly honest: {
    readonly people: number;
    readonly attempted: number;
    readonly refusedLimit: number;
    readonly refusedDelinquent: number;
    readonly bindingBond: number;
    readonly bindingCeiling: number;
    readonly usefulAfter: readonly number[];
    readonly neverUseful: number;
    readonly limitByAge: ReadonlyMap<number, readonly bigint[]>;
    readonly wrapped: number;
    readonly delinquentMarks: number;
    readonly lateRecords: number;
    readonly records: number;
  };
  readonly late: { readonly people: number; readonly attempted: number; readonly refusedDelinquent: number; readonly delinquentMarks: number };
  readonly defaulters: { readonly people: number; readonly unpaid: bigint; readonly limitAtDefault: readonly bigint[] };
  readonly rings: readonly RingResult[];
  readonly services: readonly {
    readonly id: string;
    readonly size: string;
    readonly bond: bigint;
    readonly peakExposure: bigint;
    readonly billed: bigint;
    readonly received: bigint;
    readonly unpaid: bigint;
    readonly bondTaken: bigint;
  }[];
  readonly disputes: {
    readonly opened: number;
    readonly fair: number;
    readonly refused: number;
    /** Fair disputes the cap refused. */
    readonly refusedFair: number;
    readonly missed: number;
    readonly service: StageStats;
    readonly owner: StageStats;
    readonly curation: StageStats;
    readonly wrongOutcomes: number;
    readonly resolved: number;
    /** Escalated disputes curation let expire, split in half (tab-book 0.6.0). */
    readonly split: number;
  };
  /** `protocol` is every protocol fee charged; `treasury` the part the treasury took, `cover` the part the pool kept. */
  readonly fees: { readonly protocol: bigint; readonly treasury: bigint; readonly cover: bigint; readonly vaultTreasury: bigint; readonly volume: bigint };
  readonly cover: CoverResult;
  readonly vault: VaultResult | null;
  /** Delinquency marks by kind of person. */
  readonly marksByKind: Readonly<Record<string, number>>;
  /** Mean age, in seconds, of honest charges when they were settled (weighted by amount). */
  readonly meanWaitSecs: number;
}

/** Runs one scenario under one parameter set. Deterministic for a given seed. */
export function run(set: ParamSet, scenario: Scenario): Result {
  return new World(set, scenario).run();
}

class World {
  private readonly rng: Rng;
  private readonly credit;
  private readonly baseline: bigint;
  private readonly ceiling: bigint;
  private readonly minContribution: bigint;
  /** Least free Bond for a settlement to count as bonded (one base unit at least). */
  private readonly minBond: bigint;
  private readonly feeBps: bigint;
  private readonly services = new Map<string, Service>();
  private readonly people: Person[] = [];
  private readonly ringPeople = new Map<number, Person[]>();
  private disputes: Dispute[] = [];
  private now = 0;
  private protocolFees = 0n;
  private treasuryFees = 0n;
  private readonly cover = { pool: 0n, funded: 0n, paid: 0n, refilled: 0n, claims: 0 };
  private readonly coverShareBps: bigint;
  private readonly cooldown: number;
  private readonly creditGrace: number;
  private volume = 0n;
  private readonly stage = {
    service: { wanted: 0, inTime: 0 },
    owner: { wanted: 0, inTime: 0 },
    curation: { wanted: 0, inTime: 0 },
  };
  private disputeCounts = { opened: 0, fair: 0, refused: 0, refusedFair: 0, missed: 0, wrong: 0, resolved: 0, split: 0 };
  /** Honest settled volume times its age at settlement, and the volume: the services' wait to be paid. */
  private waitSum = 0n;
  private waitVolume = 0n;
  private delinquentMarks = new Map<PersonKind, number>();
  private readonly vault: {
    idle: bigint;
    outstanding: bigint;
    peak: bigint;
    advanced: bigint;
    advances: number;
    lenderIncome: bigint;
    treasury: bigint;
    writeDowns: number;
    writeDownAmount: bigint;
    falseWriteDowns: number;
    netted: bigint;
    bondTaken: bigint;
    lenderLoss: bigint;
    recovered: bigint;
    refusedCover: number;
    refusedDidCap: number;
    refusedIdle: number;
    open: Advance[];
  } | null;
  private readonly ringResults = new Map<number, { taken: bigint; vaultTaken: bigint; recovered: bigint; attackAt: number | null }>();

  private readonly set: ParamSet;
  private readonly scenario: Scenario;

  constructor(set: ParamSet, scenario: Scenario) {
    this.set = set;
    this.scenario = scenario;
    this.rng = new Rng(scenario.seed).fork(2);
    this.credit = creditOf(set, scenario.denom);
    this.baseline = BigInt(this.credit.baseline);
    this.ceiling = BigInt(this.credit.ceiling);
    this.minContribution = this.credit.min_counterparty_contribution === null ? this.baseline / 10n : BigInt(this.credit.min_counterparty_contribution);
    this.minBond = BigInt(this.credit.min_bond) > 0n ? BigInt(this.credit.min_bond) : 1n;
    this.feeBps = BigInt(set.protocol_fee_bps);
    this.coverShareBps = BigInt(set.cover_share_bps);
    this.cooldown = set.lost_dispute_cooldown_secs;
    this.creditGrace = set.bond_credit_grace_secs;
    const settlementWindow = Math.max(set.service_settlement_window_secs, set.min_settlement_window_secs);
    const disputeWindow = Math.min(Math.max(set.service_dispute_window_secs, set.min_dispute_window_secs), settlementWindow);
    for (const spec of scenario.services) {
      this.services.set(spec.id, {
        spec,
        settlementWindow,
        disputeWindow,
        freeBond: spec.bond,
        creditEnds: null,
        exposure: 0n,
        peakExposure: 0n,
        advanced: 0n,
        holdbackOwed: 0n,
        billed: 0n,
        received: 0n,
        bondTaken: 0n,
      });
    }
    scenario.people.forEach((spec) => this.people.push(this.person(spec)));
    for (const ring of scenario.rings) {
      const members: Person[] = [];
      for (let i = 0; i < ring.ids; i += 1) {
        const spec: PersonSpec = {
          kind: "ring",
          joinAt: 0,
          services: [...ring.services, ...ring.targets],
          weights: [...ring.services.map(() => 1), ...ring.targets.map(() => 0)],
          dailySpend: 0n,
          settleFrac: 0,
          checkAt: 0,
          skip: 0,
          hand: false,
          frivolous: 0,
          notice: 0,
          defaultAt: null,
          ring: ring.id,
        };
        const p = this.person(spec);
        members.push(p);
        this.people.push(p);
      }
      this.ringPeople.set(ring.id, members);
      this.ringResults.set(ring.id, { taken: 0n, vaultTaken: 0n, recovered: 0n, attackAt: null });
    }
    this.vault =
      scenario.vaultDeposit > 0n
        ? {
            idle: scenario.vaultDeposit,
            outstanding: 0n,
            peak: 0n,
            advanced: 0n,
            advances: 0,
            lenderIncome: 0n,
            treasury: 0n,
            writeDowns: 0,
            writeDownAmount: 0n,
            falseWriteDowns: 0,
            netted: 0n,
            bondTaken: 0n,
            lenderLoss: 0n,
            recovered: 0n,
            refusedCover: 0,
            refusedDidCap: 0,
            refusedIdle: 0,
            open: [],
          }
        : null;
  }

  private person(spec: PersonSpec): Person {
    const services = spec.services.map((id) => {
      const s = this.services.get(id);
      if (!s) throw new Error(`unknown service ${id}`);
      return s;
    });
    return {
      id: this.people.length + (this.ringPeople.size + 1) * 100_000,
      spec,
      kind: spec.kind,
      services,
      tabs: new Map(),
      // Useful credit: one settlement window of the person's expected spend fits.
      need: (spec.dailySpend * BigInt(services[0]?.settlementWindow ?? DAY)) / BigInt(DAY),
      history: [],
      historyCount: 0,
      cache: null,
      cacheBonds: [],
      personOpen: 0n,
      unsettled: 0n,
      disputed: 0n,
      delinquentTabs: 0,
      stopped: false,
      advanced: 0n,
      attempted: 0,
      refusedLimit: 0,
      refusedDelinquent: 0,
      bindingBond: 0,
      bindingCeiling: 0,
      usefulAt: null,
      wrappedAt: null,
      nextLook: spec.joinAt + ((spec.checkAt - (spec.joinAt % this.scenario.lookEverySecs) + this.scenario.lookEverySecs) % this.scenario.lookEverySecs),
      limitByAge: new Map(),
      feesPaid: 0n,
      settledVolume: 0n,
      attackedAt: null,
      limitAtAttack: 0n,
      lostDisputeAt: null,
    };
  }

  /**
   * Charges the protocol fee: the cover pool keeps `cover_share_bps` of it
   * (rounded down) and the treasury takes the rest, as `take_fee`.
   */
  private takeFee(fee: bigint): void {
    const share = bps(fee, this.coverShareBps);
    this.protocolFees += fee;
    this.treasuryFees += fee - share;
    this.cover.pool += share;
    this.cover.funded += share;
  }

  /** The Bond the vault's cover reads (`free`): nothing once a withdrawal is requested. */
  private strictFree(s: Service): bigint {
    return s.creditEnds === null ? s.freeBond : 0n;
  }

  run(): Result {
    const { tickSecs, horizonSecs } = this.scenario;
    for (this.now = tickSecs; this.now <= horizonSecs; this.now += tickSecs) {
      this.resolveDisputes();
      for (const p of this.people) this.step(p);
      this.keeper();
      if (this.vault && this.now % this.scenario.vaultEverySecs === 0) this.financeAll();
      if (this.vault && this.now % DAY === 0) this.payHoldback();
    }
    return this.result();
  }

  // ------------------------------------------------------------------ credit

  private bondEntries(p: Person): BondEntry[] {
    return p.services.filter((s) => s.freeBond > 0n).map((s) => ({ serviceId: s.spec.id, denom: this.scenario.denom, amount: s.freeBond }));
  }

  private bondCap(p: Person): bigint {
    let sum = 0n;
    for (const s of p.services) sum += s.freeBond;
    return (sum * BOND_CAP_BPS) / BPS;
  }

  /** The book's full recomputation, as `credit::compute`: an error keeps the old value. */
  private compute(p: Person): LimitDetail | null {
    const result = creditLimitDetail(p.history, this.bondEntries(p), {
      denom: this.scenario.denom,
      terms: { baseline: this.baseline, ceiling: this.ceiling },
      growthFactorBps: BigInt(this.set.growth_factor_bps),
      rampSecs: BigInt(this.set.ramp_secs),
      evaluatedAt: BigInt(this.now),
      minCounterpartyContribution: this.minContribution,
    });
    return result.ok ? result.value : null;
  }

  private store(p: Person, detail: LimitDetail | null): void {
    p.cache = detail?.limit ?? 0n;
    p.cacheBonds = detail?.bondsUsed ?? [];
  }

  private refresh(p: Person): void {
    const detail = this.compute(p);
    if (detail !== null) this.store(p, detail);
  }

  /** `delivery_limit`: recomputed into the cache when there is none or a Bond it relied on fell. */
  private limitNow(p: Person): bigint {
    const free = new Map(p.services.map((s) => [s.spec.id, s.freeBond] as const));
    if (p.cache === null || !bondsStillHold({ bondsUsed: p.cacheBonds }, free)) this.store(p, this.compute(p));
    return minB(minB(p.cache ?? 0n, this.ceiling), this.bondCap(p));
  }

  // ---------------------------------------------------------------- behaviour

  private step(p: Person): void {
    if (this.now < p.spec.joinAt) return;
    if (p.kind === "ring") {
      this.ringStep(p);
      return;
    }
    if (p.stopped) return;
    if (p.spec.defaultAt !== null && this.now >= p.spec.defaultAt) {
      // Spend everything the limit allows, then never pay again.
      for (const s of p.services) this.call(p, s, Number.MAX_SAFE_INTEGER);
      p.limitAtAttack = this.limitNow(p);
      p.stopped = true;
      return;
    }
    const perTick = this.scenario.tickSecs / DAY;
    const total = p.spec.weights.reduce((a, b) => a + b, 0);
    p.services.forEach((s, i) => {
      const share = (p.spec.weights[i] ?? 0) / total;
      const mean = (Number(p.spec.dailySpend) * share * perTick) / Number(s.spec.price);
      const calls = this.rng.count(mean);
      if (calls > 0) this.call(p, s, calls);
    });
    this.settleBehaviour(p);
    this.trackLimit(p);
  }

  private trackLimit(p: Person): void {
    const age = this.now - p.spec.joinAt;
    const limit = p.delinquentTabs > 0 ? 0n : this.limitNow(p);
    if (p.usefulAt === null && limit >= p.need && p.delinquentTabs === 0) p.usefulAt = age;
    for (const reportAge of this.scenario.reportAges) {
      if (age >= reportAge && age < reportAge + this.scenario.tickSecs && !p.limitByAge.has(reportAge)) {
        p.limitByAge.set(reportAge, p.cache === null ? limit : minB(minB(p.cache, this.ceiling), this.bondCap(p)));
      }
    }
  }

  private settleBehaviour(p: Person): void {
    if (!p.spec.hand) {
      const due: Tab[] = [];
      for (const tab of p.tabs.values()) {
        const oldest = tab.deliveries.find((d) => d.state === "open" && !d.settled);
        if (oldest && this.now - oldest.at >= p.spec.settleFrac * tab.service.settlementWindow) due.push(tab);
      }
      if (due.length > 0) this.settle(p, due);
      return;
    }
    // Hand payers look now and then and pay everything.
    if (this.now >= p.nextLook) {
      p.nextLook += this.scenario.lookEverySecs;
      if (!this.rng.chance(p.spec.skip)) this.settle(p, [...p.tabs.values()]);
    }
  }

  /** `calls` calls to `s`, as many as the limit allows; one delivery for those that fit. */
  private call(p: Person, s: Service, calls: number, retry = false): Delivery | null {
    const price = s.spec.price;
    const honest = HONEST.includes(p.kind);
    if (p.delinquentTabs > 0) {
      if (calls !== Number.MAX_SAFE_INTEGER) {
        p.attempted += calls;
        p.refusedDelinquent += calls;
      }
      return null;
    }
    const limit = this.limitNow(p);
    const room = limit > p.personOpen ? limit - p.personOpen : 0n;
    const fit = Number(minB(room / price, BigInt(Math.min(calls, Number.MAX_SAFE_INTEGER))));
    if (calls !== Number.MAX_SAFE_INTEGER) {
      p.attempted += calls;
      if (fit < calls) {
        p.refusedLimit += calls - fit;
        if (honest) {
          const cap = this.bondCap(p);
          if (cap <= (p.cache ?? 0n) && cap <= this.ceiling) p.bindingBond += calls - fit;
          else if (this.ceiling <= (p.cache ?? 0n)) p.bindingCeiling += calls - fit;
        }
      }
    }
    if (fit < calls && calls !== Number.MAX_SAFE_INTEGER && !p.spec.hand && p.personOpen > 0n && !retry) {
      // The SDK's auto-settle: an agent whose call the limit refused pays its open tabs and retries.
      p.refusedLimit -= calls - fit;
      p.attempted -= calls;
      if (honest) {
        const cap = this.bondCap(p);
        if (cap <= (p.cache ?? 0n) && cap <= this.ceiling) p.bindingBond -= calls - fit;
        else if (this.ceiling <= (p.cache ?? 0n)) p.bindingCeiling -= calls - fit;
      }
      this.settle(p, [...p.tabs.values()]);
      return this.call(p, s, calls, true);
    }
    if (fit <= 0) return null;
    return this.deliver(p, s, BigInt(fit) * price);
  }

  private deliver(p: Person, s: Service, amount: bigint): Delivery {
    let tab = p.tabs.get(s.spec.id);
    if (!tab) {
      tab = { service: s, deliveries: [], lastSeq: 0, firstDeliveryAt: 0, delinquentSeq: null, openDisputes: 0, covered: 0n };
      p.tabs.set(s.spec.id, tab);
    }
    tab.lastSeq += 1;
    if (tab.firstDeliveryAt === 0) tab.firstDeliveryAt = this.now;
    const d: Delivery = {
      seq: tab.lastSeq,
      amount,
      at: this.now,
      settleBy: this.now + s.settlementWindow,
      disputeBy: this.now + s.disputeWindow,
      state: "open",
      settled: false,
      financed: null,
      financedPaid: 0n,
    };
    tab.deliveries.push(d);
    p.personOpen += amount;
    p.unsettled += amount;
    s.exposure += amount;
    s.billed += amount;
    if (s.exposure > s.peakExposure) s.peakExposure = s.exposure;
    this.maybeDispute(p, tab, d);
    return d;
  }

  // ------------------------------------------------------------- settlement

  /** `settle_batch` over `tabs`: each through its last delivery, then one cache refresh. */
  private settle(p: Person, tabs: Tab[]): void {
    let any = false;
    for (const tab of tabs) {
      const open = tab.deliveries.filter((d) => !d.settled && d.state === "open");
      if (open.length === 0) {
        tab.deliveries = tab.deliveries.filter((d) => !d.settled || d.state === "disputed");
        continue;
      }
      any = true;
      const s = tab.service;
      const oldest = open[0] as Delivery;
      const onTime = this.now <= oldest.settleBy;
      let due = 0n;
      let financed = 0n;
      for (const d of open) {
        due += d.amount;
        if (d.financed) financed += d.amount;
      }
      // Of the service's share, the cover pool first gets back what it paid on this tab, with no fee on that part.
      const gross = due - financed;
      const toCover = minB(tab.covered, gross);
      tab.covered -= toCover;
      this.cover.pool += toCover;
      this.cover.refilled += toCover;
      const fee = bps(gross - toCover, this.feeBps);
      this.takeFee(fee);
      this.volume += due;
      p.feesPaid += fee;
      p.settledVolume += due;
      s.received += gross - toCover - fee;
      s.exposure -= due;
      p.personOpen -= due;
      p.unsettled -= due;
      for (const d of open) d.settled = true;
      if (HONEST.includes(p.kind)) {
        for (const d of open) this.waitSum += d.amount * BigInt(this.now - d.at);
        this.waitVolume += due;
      }
      if (financed > 0n) this.vaultSettled(s, open);
      // Through the last sequence: every earlier delivery is settled now, disputed ones aside.
      for (const d of tab.deliveries) d.settled = true;
      if (tab.delinquentSeq !== null) {
        tab.delinquentSeq = null;
        p.delinquentTabs -= 1;
      }
      const record: SettlementRecord = {
        serviceId: s.spec.id,
        denom: this.scenario.denom,
        amount: due,
        settledAt: BigInt(this.now),
        firstDeliveryAt: BigInt(tab.firstDeliveryAt),
        curated: s.spec.curated,
        bonded: s.freeBond >= this.minBond,
        onTime,
      };
      if (p.history.length < HISTORY_RING) p.history.push(record);
      else {
        p.history[p.historyCount % HISTORY_RING] = record;
        if (p.wrappedAt === null) p.wrappedAt = this.now;
      }
      p.historyCount += 1;
      if (!onTime) this.lateRecords.set(p.kind, (this.lateRecords.get(p.kind) ?? 0) + 1);
      this.records.set(p.kind, (this.records.get(p.kind) ?? 0) + 1);
      tab.deliveries = tab.deliveries.filter((d) => d.state === "disputed");
    }
    if (any) this.refresh(p);
  }

  private lateRecords = new Map<PersonKind, number>();
  private records = new Map<PersonKind, number>();

  // ------------------------------------------------------------------ keeper

  private keeper(): void {
    const refreshTick = this.now % this.scenario.refreshEverySecs === 0;
    for (const p of this.people) {
      if (this.now < p.spec.joinAt) continue;
      for (const tab of p.tabs.values()) {
        if (tab.delinquentSeq !== null) continue;
        const oldest = tab.deliveries.find((d) => d.state === "open" && !d.settled);
        if (oldest && this.now > oldest.settleBy) {
          tab.delinquentSeq = oldest.seq;
          p.delinquentTabs += 1;
          this.delinquentMarks.set(p.kind, (this.delinquentMarks.get(p.kind) ?? 0) + 1);
        }
      }
      if (refreshTick && p.cache !== null) {
        const fresh = this.compute(p);
        if (fresh !== null && fresh.limit > p.cache) this.store(p, fresh);
      }
      // A curated service's own keeper claims cover for a delinquent tab, on the same cadence.
      if (refreshTick) for (const tab of p.tabs.values()) if (tab.delinquentSeq !== null && tab.service.spec.curated) this.claimCover(tab);
    }
    // A requested withdrawal stops counting for credit once its grace ends.
    for (const s of this.services.values()) {
      if (s.spec.withdrawAt !== undefined && s.creditEnds === null && this.now >= s.spec.withdrawAt) s.creditEnds = s.spec.withdrawAt + this.creditGrace;
      if (s.creditEnds !== null && this.now >= s.creditEnds && s.freeBond > 0n) s.freeBond = 0n;
    }
    // Anyone may write down; the services' own keeper does it with its advance requests.
    if (this.vault && this.now % this.scenario.vaultEverySecs === 0) this.writeDowns();
  }

  /** What `claim_cover` could pay on `tab` with an unlimited pool: `min(overdue, baseline) - covered`. */
  private coverRoom(tab: Tab): bigint {
    let overdue = 0n;
    for (const d of tab.deliveries) {
      if (d.state === "open" && !d.settled && d.financed === null && this.now > Math.max(d.settleBy, d.disputeBy)) overdue += d.amount;
    }
    return maxB(minB(overdue, this.baseline) - tab.covered, 0n);
  }

  /** `claim_cover`: {@link coverRoom}, at most the pool, to the service. */
  private claimCover(tab: Tab): void {
    const room = this.coverRoom(tab);
    const amount = minB(room, this.cover.pool);
    if (amount === 0n) return;
    this.cover.pool -= amount;
    this.cover.paid += amount;
    this.cover.claims += 1;
    tab.covered += amount;
    tab.service.received += amount;
  }

  // ---------------------------------------------------------------- disputes

  private delay(table: DelayTable): number {
    // Uniform within the bucket that ends at the drawn value.
    const end = this.rng.pick(table);
    const index = table.findIndex(([v]) => v === end);
    const start = index > 0 ? (table[index - 1] as readonly [number, number])[0] : 0;
    return Math.floor(this.rng.between(start, end));
  }

  private maybeDispute(p: Person, tab: Tab, d: Delivery): void {
    if (p.kind === "ring" || p.kind === "defaulter") return;
    const bad = this.rng.chance(tab.service.spec.badRate);
    const fair = bad && this.rng.chance(p.spec.notice);
    const frivolous = !bad && this.rng.chance(p.spec.frivolous);
    if (!fair && !frivolous) return;
    const at = this.now + this.delay(this.scenario.delays.ownerDispute);
    if (at > d.disputeBy || (!p.spec.hand && at > d.at + tab.service.settlementWindow * p.spec.settleFrac)) {
      // The window closed, or the person's agent paid first.
      this.disputeCounts.missed += 1;
      return;
    }
    this.pendingOpen.push({ at, p, tab, d, fair });
  }

  private pendingOpen: { at: number; p: Person; tab: Tab; d: Delivery; fair: boolean }[] = [];

  private resolveDisputes(): void {
    const ready = this.pendingOpen.filter((o) => o.at <= this.now);
    this.pendingOpen = this.pendingOpen.filter((o) => o.at > this.now);
    for (const o of ready) this.openDispute(o.p, o.tab, o.d, o.fair);
    const due = this.disputes.filter((x) => x.resolveAt <= this.now);
    this.disputes = this.disputes.filter((x) => x.resolveAt > this.now);
    for (const x of due) this.closeDispute(x);
  }

  private openDispute(p: Person, tab: Tab, d: Delivery, fair: boolean): void {
    if (d.settled || d.state !== "open" || this.now > d.disputeBy) {
      this.disputeCounts.missed += 1;
      return;
    }
    const capRoom = bps(p.unsettled, BigInt(this.set.dispute_cap_bps));
    // A tab with no open dispute may always open one, unless the person lost a dispute within the cooldown.
    const lostRecently = p.lostDisputeAt !== null && this.now < p.lostDisputeAt + this.cooldown;
    if (((tab.openDisputes > 0 || lostRecently) && p.disputed + d.amount > capRoom) || tab.openDisputes >= this.set.max_open_disputes) {
      this.disputeCounts.refused += 1;
      if (fair) this.disputeCounts.refusedFair += 1;
      return;
    }
    this.disputeCounts.opened += 1;
    if (fair) this.disputeCounts.fair += 1;
    d.state = "disputed";
    tab.openDisputes += 1;
    p.personOpen -= d.amount;
    p.disputed += d.amount;
    tab.service.exposure -= d.amount;
    // The timeline, decided now from each party's reaction time.
    const delays = this.scenario.delays;
    const response = this.set.response_window_secs;
    const escalation = this.set.escalation_window_secs;
    const ruling = this.set.ruling_window_secs;
    let t = this.now;
    let outcome: Dispute["outcome"];
    const ds = this.delay(delays.service);
    this.stage.service.wanted += 1;
    if (ds > response) {
      // Silent service: the payer is refunded.
      t += response;
      outcome = "refund";
      if (!fair) this.disputeCounts.wrong += 1;
    } else {
      this.stage.service.inTime += 1;
      t += ds;
      const accepts = fair && this.rng.chance(tab.service.spec.acceptFair);
      if (accepts) outcome = "refund";
      else {
        // Contested: the owner may escalate.
        const wants = fair ? this.rng.chance(0.9) : this.rng.chance(0.15);
        if (!wants) {
          // The owner lets it go: a choice, not the clock.
          t += escalation;
          outcome = "release";
        } else {
          this.stage.owner.wanted += 1;
          const downer = this.delay(delays.owner);
          if (downer > escalation) {
            t += escalation;
            outcome = "release";
            if (fair) this.disputeCounts.wrong += 1;
          } else {
            this.stage.owner.inTime += 1;
            t += downer;
            this.stage.curation.wanted += 1;
            const dc = this.delay(delays.curation);
            if (dc > ruling) {
              // A silent curation splits the escrow; a financed delivery is refunded instead.
              t += ruling;
              outcome = d.financed === null ? "split" : "refund";
              this.disputeCounts.wrong += outcome === "split" ? 0 : fair ? 0 : 1;
              if (outcome === "split") this.disputeCounts.split += 1;
            } else {
              this.stage.curation.inTime += 1;
              t += dc;
              outcome = fair ? "refund" : "release";
            }
          }
        }
      }
    }
    this.disputes.push({ person: p, tab, delivery: d, fair, resolveAt: t, outcome });
  }

  private closeDispute(x: Dispute): void {
    const { person: p, tab, delivery: d } = x;
    this.disputeCounts.resolved += 1;
    tab.openDisputes -= 1;
    p.disputed -= d.amount;
    p.unsettled -= d.amount;
    d.state = x.outcome === "refund" ? "refunded" : "released";
    d.settled = true;
    tab.deliveries = tab.deliveries.filter((y) => y !== d);
    const s = tab.service;
    if (x.outcome === "release") {
      // Upheld for the service: the person lost it, and loses the cap exemption for the cooldown.
      p.lostDisputeAt = this.now;
      if (d.financed) this.vaultSettled(s, [d]);
      else {
        const fee = bps(d.amount, this.feeBps);
        this.takeFee(fee);
        s.received += d.amount - fee;
      }
    } else if (x.outcome === "split") {
      // Half to the service as a normal release (rounded down), the rest back to the payer.
      const released = d.amount / 2n;
      const fee = bps(released, this.feeBps);
      this.takeFee(fee);
      s.received += released - fee;
    } else if (d.financed) this.vaultLoss(s, d.financed, d.financedPaid);
  }

  // -------------------------------------------------------------------- rings

  private ringStep(p: Person): void {
    const ringId = p.spec.ring as number;
    const spec = this.scenario.rings.find((r) => r.id === ringId) as RingSpec;
    if (p.stopped) return;
    const own = p.services.filter((s) => s.spec.ring === ringId);
    const targets = p.services.filter((s) => s.spec.ring === null);
    const limit = this.limitNow(p);
    if (limit > p.limitAtAttack) {
      // Until the attack, limitAtAttack holds the best limit so far and attackedAt when it last rose.
      p.limitAtAttack = limit;
      p.attackedAt = this.now;
    }
    const plateau = p.attackedAt !== null && this.now - p.attackedAt >= DAY;
    const ready = limit >= bps(this.ceiling, BigInt(Math.round(spec.attackShare * 10_000))) || this.now >= spec.attackAt || plateau;
    // Settle the previous tick's wash at once: on time, curated, bonded.
    this.settle(p, [...p.tabs.values()].filter((t) => t.service.spec.ring === ringId));
    if (ready) {
      p.attackedAt = this.now;
      p.limitAtAttack = this.limitNow(p);
      const result = this.ringResults.get(ringId);
      if (result && result.attackAt === null) result.attackAt = this.now;
      if (spec.useVault) {
        // Bill itself at its own services for the whole room and take advances.
        const room = this.limitNow(p) - p.personOpen;
        const per = room / BigInt(own.length);
        for (const s of own) if (per > 0n) this.deliver(p, s, per);
        for (const s of own) {
          const tab = p.tabs.get(s.spec.id);
          if (tab) this.finance(s, p, tab);
        }
      } else {
        for (const s of targets) this.call(p, s, Number.MAX_SAFE_INTEGER);
      }
      p.stopped = true;
      return;
    }
    // Wash: bill the whole room at its own services, settled next tick.
    const room = limit > p.personOpen ? limit - p.personOpen : 0n;
    const per = room / BigInt(own.length);
    for (const s of own) {
      const calls = per / s.spec.price;
      if (calls > 0n) this.deliver(p, s, calls * s.spec.price);
    }
  }

  // -------------------------------------------------------------------- vault

  private financeAll(): void {
    for (const p of this.people) {
      if (p.stopped && p.kind !== "ring") continue;
      for (const tab of p.tabs.values()) if (tab.service.spec.vault && tab.service.spec.ring === null) this.finance(tab.service, p, tab);
    }
  }

  private assets(): bigint {
    const v = this.vault;
    return v ? v.idle + v.outstanding : 0n;
  }

  /** `advance` through the tab's last delivery: open, undisputed, unsettled, not yet financed. */
  private finance(s: Service, p: Person, tab: Tab): void {
    const v = this.vault;
    if (!v || p.delinquentTabs > 0) return;
    // `set_financed` is refused while the cover pool is owed on the tab.
    if (tab.covered > 0n) return;
    if (tab.deliveries.some((d) => d.financed?.writtenDown)) return;
    const range = tab.deliveries.filter((d) => d.state === "open" && !d.settled && d.financed === null);
    if (range.length === 0) return;
    const face = range.reduce((sum, d) => sum + d.amount, 0n);
    const vp = this.set.vault;
    const advance = bps(face, BigInt(vp.advance_bps));
    const discount = bpsCeil(face, BigInt(vp.discount_bps));
    if (advance <= discount) return;
    const paid = advance - discount;
    if (paid > v.idle) {
      v.refusedIdle += 1;
      return;
    }
    if (s.advanced + paid > bps(this.strictFree(s), BigInt(vp.bond_cover_bps))) {
      v.refusedCover += 1;
      return;
    }
    if (p.advanced + paid > bps(this.assets(), BigInt(vp.did_cap_bps))) {
      v.refusedDidCap += 1;
      return;
    }
    const adv: Advance = { face, paid, holdback: face - advance, person: p, open: paid, writtenDown: false, lenderLoss: 0n, paidLater: false };
    let left = paid;
    range.forEach((d, i) => {
      d.financed = adv;
      d.financedPaid = i === range.length - 1 ? left : (paid * d.amount) / face;
      left -= d.financedPaid;
    });
    v.idle -= paid;
    v.outstanding += paid;
    if (v.outstanding > v.peak) v.peak = v.outstanding;
    v.advanced += paid;
    v.advances += 1;
    v.open.push(adv);
    s.advanced += paid;
    p.advanced += paid;
    s.received += paid;
    if (p.kind === "ring" && s.spec.ring !== null) {
      const r = this.ringResults.get(p.spec.ring as number);
      if (r) r.vaultTaken += paid;
    }
  }

  /** `on_settlement`: the vault gets face for the financed deliveries just settled. */
  private vaultSettled(s: Service, settled: Delivery[]): void {
    const v = this.vault;
    if (!v) return;
    for (const d of settled) {
      const adv = d.financed;
      if (!adv) continue;
      const share = d.financedPaid;
      if (adv.writtenDown) {
        if (!adv.paidLater) {
          adv.paidLater = true;
          v.falseWriteDowns += 1;
        }
        // A recovery after a write-down: lenders first, up to their loss, then the service.
        const toLenders = minB(adv.lenderLoss, d.amount);
        adv.lenderLoss -= toLenders;
        v.lenderLoss -= toLenders;
        v.recovered += toLenders;
        v.idle += toLenders;
        s.received += d.amount - toLenders;
        continue;
      }
      // Face back: cash returns, the discount is income, the holdback becomes payable.
      const discountShare = d.amount - share - (adv.holdback * d.amount) / adv.face;
      const treasury = bps(maxB(discountShare, 0n), BigInt(this.set.vault.treasury_share_bps));
      v.idle += d.amount - treasury - (adv.holdback * d.amount) / adv.face;
      v.outstanding -= share;
      v.lenderIncome += maxB(discountShare, 0n) - treasury;
      v.treasury += treasury;
      s.holdbackOwed += (adv.holdback * d.amount) / adv.face;
      s.advanced -= share;
      adv.person.advanced -= share;
      adv.open -= share;
    }
  }

  /** A realised loss of `amount` cash on `adv`: holdback owed, then the Bond (free), then lenders. */
  private vaultLoss(s: Service, adv: Advance, amount: bigint): void {
    const v = this.vault;
    if (!v || amount === 0n) return;
    let rest = amount;
    const netted = minB(rest, s.holdbackOwed);
    s.holdbackOwed -= netted;
    rest -= netted;
    v.netted += netted;
    const taken = minB(rest, s.freeBond);
    s.freeBond -= taken;
    s.bondTaken += taken;
    v.bondTaken += taken;
    rest -= taken;
    v.idle += netted + taken;
    v.outstanding -= amount;
    v.lenderLoss += rest;
    adv.lenderLoss += rest;
    s.advanced -= amount;
    adv.person.advanced -= amount;
    adv.open -= amount;
    if (s.spec.ring !== null) {
      const r = this.ringResults.get(s.spec.ring);
      if (r) r.recovered += netted + taken;
    }
  }

  /** `write_down`: `write_down_windows` windows after the oldest unpaid financed delivery. */
  private writeDowns(): void {
    const v = this.vault;
    if (!v) return;
    const windows = this.set.vault.write_down_windows;
    for (const p of this.people) {
      for (const tab of p.tabs.values()) {
        const financed = tab.deliveries.filter((d) => d.financed && !d.financed.writtenDown && !d.settled && d.state === "open");
        const oldest = financed[0];
        if (!oldest) continue;
        if (this.now <= oldest.settleBy || this.now < oldest.at + windows * tab.service.settlementWindow) continue;
        const adv = oldest.financed as Advance;
        const loss = financed.filter((d) => d.financed === adv).reduce((sum, d) => sum + d.financedPaid, 0n);
        adv.writtenDown = true;
        v.writeDowns += 1;
        v.writeDownAmount += loss;
        this.vaultLoss(tab.service, adv, loss);
      }
    }
  }

  /** Services collect their holdback once a day (`pay_service`). */
  private payHoldback(): void {
    for (const s of this.services.values()) {
      s.received += s.holdbackOwed;
      s.holdbackOwed = 0n;
    }
  }

  // ------------------------------------------------------------------ results

  private result(): Result {
    const honest = this.people.filter((p) => HONEST.includes(p.kind));
    const late = this.people.filter((p) => p.kind === "late");
    const defaulters = this.people.filter((p) => p.kind === "defaulter");
    const limitByAge = new Map<number, bigint[]>();
    for (const age of this.scenario.reportAges) {
      const values = honest.filter((p) => p.limitByAge.has(age)).map((p) => p.limitByAge.get(age) as bigint);
      limitByAge.set(age, values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    const sum = (ps: Person[], f: (p: Person) => number) => ps.reduce((a, p) => a + f(p), 0);
    const count = (map: Map<PersonKind, number>, kinds: readonly PersonKind[]) => kinds.reduce((a, k) => a + (map.get(k) ?? 0), 0);
    const unpaidOf = (p: Person) => {
      let total = 0n;
      for (const tab of p.tabs.values()) for (const d of tab.deliveries) if (d.state === "open" && !d.settled) total += d.amount;
      return total;
    };
    const unpaidAt = (s: Service) => {
      let total = 0n;
      for (const p of this.people) {
        const tab = p.tabs.get(s.spec.id);
        if (tab && p.stopped) for (const d of tab.deliveries) if (d.state === "open" && !d.settled) total += d.amount;
      }
      return total;
    };
    const rings: RingResult[] = this.scenario.rings.map((spec) => {
      const members = this.ringPeople.get(spec.id) ?? [];
      const r = this.ringResults.get(spec.id);
      let taken = 0n;
      for (const p of members) {
        for (const tab of p.tabs.values()) {
          if (tab.service.spec.ring !== null) continue;
          for (const d of tab.deliveries) if (d.state === "open" && !d.settled) taken += d.amount;
        }
      }
      return {
        id: spec.id,
        services: spec.services.length,
        ids: spec.ids,
        ringBond: spec.services.reduce((a, id) => a + (this.services.get(id)?.spec.bond ?? 0n), 0n),
        feesPaid: members.reduce((a, p) => a + p.feesPaid, 0n),
        washVolume: members.reduce((a, p) => a + p.settledVolume, 0n),
        takenFromServices: taken,
        takenFromVault: r?.vaultTaken ?? 0n,
        recoveredFromRing: r?.recovered ?? 0n,
        takenFromCover: members.reduce((a, p) => a + [...p.tabs.values()].filter((tab) => tab.service.spec.ring === spec.id).reduce((b, tab) => b + tab.covered, 0n), 0n),
        limitAtAttack: members.map((p) => p.limitAtAttack),
        daysToAttack: r?.attackAt === null || r === undefined ? null : r.attackAt / DAY,
      };
    });
    const v = this.vault;
    return {
      scenario: this.scenario.name,
      denom: this.scenario.denom,
      decimals: this.scenario.decimals,
      params: this.set,
      honest: {
        people: honest.length,
        attempted: sum(honest, (p) => p.attempted),
        refusedLimit: sum(honest, (p) => p.refusedLimit),
        refusedDelinquent: sum(honest, (p) => p.refusedDelinquent),
        bindingBond: sum(honest, (p) => p.bindingBond),
        bindingCeiling: sum(honest, (p) => p.bindingCeiling),
        usefulAfter: honest.filter((p) => p.usefulAt !== null).map((p) => p.usefulAt as number).sort((a, b) => a - b),
        neverUseful: honest.filter((p) => p.usefulAt === null && p.attempted > 0).length,
        limitByAge,
        wrapped: honest.filter((p) => p.wrappedAt !== null).length,
        delinquentMarks: count(this.delinquentMarks, HONEST),
        lateRecords: count(this.lateRecords, HONEST),
        records: count(this.records, HONEST),
      },
      late: {
        people: late.length,
        attempted: sum(late, (p) => p.attempted),
        refusedDelinquent: sum(late, (p) => p.refusedDelinquent),
        delinquentMarks: this.delinquentMarks.get("late") ?? 0,
      },
      defaulters: {
        people: defaulters.length,
        unpaid: defaulters.reduce((a, p) => a + unpaidOf(p), 0n),
        limitAtDefault: defaulters.filter((p) => p.stopped).map((p) => p.limitAtAttack),
      },
      rings,
      services: [...this.services.values()].map((s) => ({
        id: s.spec.id,
        size: s.spec.size,
        bond: s.spec.bond,
        peakExposure: s.peakExposure,
        billed: s.billed,
        received: s.received,
        unpaid: unpaidAt(s),
        bondTaken: s.bondTaken,
      })),
      disputes: {
        opened: this.disputeCounts.opened,
        fair: this.disputeCounts.fair,
        refused: this.disputeCounts.refused,
        refusedFair: this.disputeCounts.refusedFair,
        missed: this.disputeCounts.missed,
        service: this.stage.service,
        owner: this.stage.owner,
        curation: this.stage.curation,
        wrongOutcomes: this.disputeCounts.wrong,
        resolved: this.disputeCounts.resolved,
        split: this.disputeCounts.split,
      },
      fees: { protocol: this.protocolFees, treasury: this.treasuryFees, cover: this.cover.funded, vaultTreasury: v?.treasury ?? 0n, volume: this.volume },
      cover: {
        funded: this.cover.funded,
        paid: this.cover.paid,
        refilled: this.cover.refilled,
        pool: this.cover.pool,
        claims: this.cover.claims,
        shortfall: this.people.reduce(
          (a, p) => a + [...p.tabs.values()].filter((tab) => tab.delinquentSeq !== null && tab.service.spec.curated).reduce((b, tab) => b + this.coverRoom(tab), 0n),
          0n,
        ),
        lost: this.people.filter((p) => p.stopped).reduce((a, p) => a + [...p.tabs.values()].reduce((b, tab) => b + tab.covered, 0n), 0n),
      },
      marksByKind: Object.fromEntries(this.delinquentMarks),
      meanWaitSecs: this.waitVolume === 0n ? 0 : Number(this.waitSum / this.waitVolume),
      vault: v
        ? {
            deposit: this.scenario.vaultDeposit,
            advancedTotal: v.advanced,
            advances: v.advances,
            peakOutstanding: v.peak,
            lenderIncome: v.lenderIncome,
            treasuryIncome: v.treasury,
            writeDowns: v.writeDowns,
            writeDownAmount: v.writeDownAmount,
            falseWriteDowns: v.falseWriteDowns,
            nettedFromHoldback: v.netted,
            bondTaken: v.bondTaken,
            lenderLoss: v.lenderLoss,
            lenderRecovered: v.recovered,
            refusedCover: v.refusedCover,
            refusedDidCap: v.refusedDidCap,
            refusedIdle: v.refusedIdle,
          }
        : null,
    };
  }
}

export type { Delays };
