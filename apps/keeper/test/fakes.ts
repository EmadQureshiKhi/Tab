/** Fakes of the keeper's seams: the chain, the indexer feed and the send side. */

import type { BlockStamp, ContractExecutionGrant, DelegatedSettlePlan, TabBookContractTypes, TabRoundsContractTypes, TabVaultContractTypes } from "@tabai/chain/node";
import { ok, toBech32, type Result, type TabError } from "@tabai/shared";

import type { KeeperChain, OnBehalf, Sent, TabRef, TxPort } from "../src/chain.js";
import type { DisputeHint, KeeperFeed, LimitHint, OverdueHint, VaultHookHint } from "../src/feed.js";

export const address = (seed: number, length = 20): string => toBech32("me", Uint8Array.from({ length }, (_, i) => (seed * 17 + i * 3) % 256));
export const BOOK = address(1, 32);
export const ROUNDS = address(2, 32);
export const KEEPER = address(3);
export const VAULT = address(4, 32);
export const BOND = address(5, 32);

const key = (ref: TabRef) => `${ref.did}/${ref.serviceId}/${ref.denom}`;
const err = (code: string, message: string): Result<never> => ({ ok: false, error: { category: "UPSTREAM", code, message, retryable: true } });

export class FakeChain implements KeeperChain {
  height = 1000;
  time = 1_800_000_000;
  times = new Map<number, number>();
  tabs = new Map<string, TabBookContractTypes.TabInfo>();
  deliveryLists = new Map<string, TabBookContractTypes.Delivery[]>();
  disputes = new Map<string, TabBookContractTypes.DisputeInfo>();
  rounds = new Map<number, TabRoundsContractTypes.RoundInfo>();
  lineLists = new Map<number, TabRoundsContractTypes.Line[]>();
  limits = new Map<string, TabBookContractTypes.CreditLimitResponse>();
  /** Open totals per `did/denom`, for the headroom read. */
  opens = new Map<string, string>();
  headroomReads = 0;
  plan: { name: string; height: number } | null = null;
  failHead = false;
  heldHooks: TabBookContractTypes.VaultHookInfo[] = [];
  pools = new Map<string, TabVaultContractTypes.PoolResponse>();
  exposures = new Map<string, TabVaultContractTypes.ServiceExposureResponse>();
  positions: TabVaultContractTypes.PositionInfo[] = [];
  writeDownWindows = 3;
  bondConfig: { vault: string | null; retiring: string[] } = { vault: null, retiring: [] };

  stamp(): BlockStamp {
    return { height: this.height, time: this.time };
  }

  async head(): Promise<Result<BlockStamp>> {
    return this.failHead ? err("READ_FAILED", "rpc down") : ok(this.stamp());
  }

  async blockTime(height: number): Promise<Result<number>> {
    if (height === this.height) return ok(this.time);
    const time = this.times.get(height);
    return ok(time ?? this.time - (this.height - height) * 5);
  }

  async tab(ref: TabRef) {
    return ok(this.tabs.get(key(ref)) ?? null);
  }

  async deliveries(ref: TabRef, startAfter: number, limit: number) {
    return ok((this.deliveryLists.get(key(ref)) ?? []).filter((d) => d.seq > startAfter).slice(0, limit));
  }

  async dispute(ref: TabRef, seq: number) {
    return ok(this.disputes.get(`${key(ref)}#${seq}`) ?? null);
  }

  async round(roundId: number) {
    return ok(this.rounds.get(roundId) ?? null);
  }

  async lines(roundId: number, startAfter: number | undefined, limit: number) {
    return ok((this.lineLists.get(roundId) ?? []).filter((line) => startAfter === undefined || line.index > startAfter).slice(0, limit));
  }

  /** A Merkle round's processed leaves, by round, as the contract's claim set holds them. */
  leafStates = new Map<number, Map<number, TabRoundsContractTypes.LineState>>();
  claimsReads = 0;

  async claims(roundId: number, startAfter: number | undefined, limit: number) {
    this.claimsReads += 1;
    const states = [...(this.leafStates.get(roundId) ?? new Map<number, TabRoundsContractTypes.LineState>()).entries()]
      .sort(([a], [b]) => a - b)
      .filter(([index]) => startAfter === undefined || index > startAfter)
      .slice(0, Math.min(limit, 100))
      .map(([index, state]) => ({ index, state }));
    return ok({ round_id: roundId, split_version: this.rounds.get(roundId)?.split_version ?? 0, claims: states });
  }

  async claimState(roundId: number, index: number) {
    return ok(this.leafStates.get(roundId)?.get(index) ?? ("pending" as const));
  }

  async creditLimit(did: string, denom: string) {
    const limit = this.limits.get(`${did}/${denom}`);
    return limit === undefined ? err("CONTRACT_ERROR", "owner not found") : ok(limit);
  }

  async headroom(did: string, denom: string) {
    this.headroomReads += 1;
    const open = this.opens.get(`${did}/${denom}`);
    if (open === undefined) return err("CONTRACT_ERROR", "owner not found");
    return ok({ did, denom, limit: "0", open, headroom: "0", delinquent: false });
  }

  async upgradePlan() {
    return ok(this.plan);
  }

  async heldVaultHooks() {
    return ok(this.heldHooks);
  }

  async vaultPool(vault: string) {
    const pool = this.pools.get(vault);
    return pool === undefined ? err("CONTRACT_ERROR", "no such contract") : ok(pool);
  }

  async vaultConfig(_vault: string) {
    return ok({
      registry: address(6, 32),
      book: BOOK,
      bond: BOND,
      treasury: KEEPER,
      denom: "umec",
      params: { advance_bps: 8000, discount_bps: 150, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: this.writeDownWindows, min_hold_secs: 300 },
      pending_params: null,
    });
  }

  async vaultService(_vault: string, serviceId: string) {
    return ok(this.exposures.get(serviceId) ?? { service_id: serviceId, advanced: "0", holdback: "0", clawback: "0", payable: "0", required_bond: "0" });
  }

  async vaultPositions(_vault: string, startAfter: TabVaultContractTypes.PositionKey | undefined, limit: number) {
    const key = (p: { did: string; service_id: string }) => `${p.did}\u0000${p.service_id}`;
    return ok(this.positions.filter((p) => startAfter === undefined || key(p) > key(startAfter)).slice(0, limit));
  }

  async bondVaults() {
    return ok(this.bondConfig);
  }

  /** Settlement grants the keeper holds, and the plan per `owner/denom`. */
  grants: ContractExecutionGrant[] = [];
  plans = new Map<string, DelegatedSettlePlan>();

  async settlementGrants(grantee: string) {
    return ok(this.grants.filter((grant) => grant.grantee === grantee));
  }

  async planDelegated(owner: string, _grantee: string, denom: string, _now: number): Promise<Result<DelegatedSettlePlan>> {
    const plan = this.plans.get(`${owner}/${denom}`);
    return plan === undefined ? err("READ_FAILED", "no plan") : ok(plan);
  }
}

export class FakeFeed implements KeeperFeed {
  overdueHints: OverdueHint[] = [];
  disputeHints: DisputeHint[] = [];
  roundIds: number[] = [];
  limitHints: LimitHint[] = [];
  hookHints: VaultHookHint[] = [];
  serviceHints: string[] = [];
  refundHints: DisputeHint[] = [];
  failing: string | null = null;
  befores: number[] = [];

  #answer<T>(what: string, value: T): Result<T> {
    return this.failing === what ? err("INDEXER_READ_FAILED", `${what} unavailable`) : ok(value);
  }

  async overdue(before: number) {
    this.befores.push(before);
    return this.#answer("overdue", this.overdueHints);
  }

  async disputes(before: number) {
    return this.#answer("disputes", this.disputeHints);
  }

  async rounds() {
    return this.#answer("rounds", this.roundIds);
  }

  async limits() {
    return this.#answer("limits", this.limitHints);
  }

  async vaultHooks() {
    return this.#answer("vault-hooks", this.hookHints);
  }

  async vaultServices() {
    return this.#answer("vault-services", this.serviceHints);
  }

  async vaultRefunds() {
    return this.#answer("vault-refunds", this.refundHints);
  }

  /** Tree documents by round, served as the indexer would (unchecked); absent is a 404. */
  trees = new Map<number, unknown>();
  treeReads = 0;

  async tree(roundId: number) {
    this.treeReads += 1;
    return this.#answer("tree", this.trees.get(roundId) ?? null);
  }
}

export const pool = (overrides: Partial<TabVaultContractTypes.PoolResponse> = {}): TabVaultContractTypes.PoolResponse => ({
  denom: "umec",
  idle: "0",
  advanced: "0",
  clawback: "0",
  total_assets: "0",
  total_shares: "0",
  queued_shares: "0",
  queue_cash: "0",
  recovery_cash: "0",
  payable: "0",
  income: "0",
  losses: "0",
  share_price: "1",
  ...overrides,
});

export const position = (did: string, serviceId: string, overrides: Partial<TabVaultContractTypes.PositionInfo> = {}): TabVaultContractTypes.PositionInfo => ({
  did,
  service_id: serviceId,
  face: "200",
  principal: "157",
  discount: "3",
  holdback: "40",
  through_seq: 2,
  first_advanced_at: 1,
  last_advanced_at: 1,
  written_down: null,
  ...overrides,
});

/** A send side that applies the effect of each message to the fake chain. */
export class FakePort implements TxPort {
  readonly address = KEEPER;
  sequenceNumber = 7;
  simulated: { contract: string; msg: Record<string, any>; on?: OnBehalf }[] = [];
  sent: { contract: string; msg: Record<string, any>; sequence: number; on?: OnBehalf }[] = [];
  /** Refuses a simulation when this returns an error message. */
  refuseSimulation: (msg: Record<string, any>) => string | null = () => null;
  /** The code a refused simulation carries: the contract's own refusal unless a test says otherwise. */
  refusalCode = "CONTRACT_ERROR";
  /** The next sends time out with an unknown outcome. */
  timeouts = 0;
  /** Refuses a send before it is signed (as a fee budget does) when this returns an error. */
  refuseSend: (msg: Record<string, any>) => TabError | null = () => null;
  landed = new Map<string, { height: number; code: number }>();
  effect: (msg: Record<string, any>) => void = () => {};
  #hash = 0;

  async simulate(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<bigint>> {
    const message = msg as Record<string, any>;
    this.simulated.push({ contract, msg: message, ...(on === undefined ? {} : { on }) });
    const refusal = this.refuseSimulation(message);
    if (refusal !== null) return { ok: false, error: { category: "CHAIN", code: this.refusalCode, message: refusal, retryable: false } satisfies TabError };
    return ok(150_000n);
  }

  async send(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<Sent>> {
    const message = msg as Record<string, any>;
    const refusedBeforeSigning = this.refuseSend(message);
    if (refusedBeforeSigning !== null) return { ok: false, error: refusedBeforeSigning };
    const hash = (++this.#hash).toString(16).toUpperCase().padStart(64, "0");
    this.sent.push({ contract, msg: message, sequence: this.sequenceNumber, ...(on === undefined ? {} : { on }) });
    if (this.timeouts > 0) {
      this.timeouts -= 1;
      return { ok: false, error: { category: "UPSTREAM", code: "TX_TIMEOUT", message: "not seen in time", retryable: false, details: { txHash: hash } } };
    }
    this.sequenceNumber += 1;
    this.effect(message);
    this.landed.set(hash, { height: 1, code: 0 });
    return ok({ hash, height: 1, gasUsed: "120000" });
  }

  async lookup(hash: string) {
    return ok(this.landed.get(hash) ?? null);
  }

  async sequence() {
    return ok(this.sequenceNumber);
  }
}

export const tabInfo = (did: string, serviceId: string, settledSeq = 0, delinquentSeq: number | null = null): TabBookContractTypes.TabInfo => ({
  did,
  service_id: serviceId,
  denom: "umec",
  last_seq: 3,
  settled_seq: settledSeq,
  open: "300",
  prepaid: "0",
  first_delivery_at: 1,
  delinquent_seq: delinquentSeq,
  financed_seq: 0,
  covered: "0",
});

export const delivery = (seq: number, at: number, window: number, state: TabBookContractTypes.DeliveryState = "open"): TabBookContractTypes.Delivery => ({
  seq,
  agent: KEEPER,
  tool: "t",
  units: 1,
  unit_price: "100",
  amount: "100",
  at,
  settle_by: at + window,
  dispute_by: at + window,
  claim_hash: "aa",
  from_prepaid: "0",
  cum_total: String(100 * seq),
  cum_prepaid: "0",
  state,
  settled: false,
});

export const roundInfo = (id: number, overrides: Partial<TabRoundsContractTypes.RoundInfo>): TabRoundsContractTypes.RoundInfo => ({
  id,
  creator: KEEPER,
  creator_did: "did:me:c",
  region: "ken",
  min_kyc: 1,
  denom: "umec",
  pool: "1000",
  approvers: [],
  quorum: 2,
  approve_by: 1_900_000_000,
  pay_by: 1_900_100_000,
  refund_to: KEEPER,
  title: "t",
  purpose_hash: "00",
  split_version: 1,
  records_hash: null,
  draft_hash: null,
  split_hash: null,
  line_count: 0,
  total: "0",
  cursor: 0,
  processed: 0,
  paid: "0",
  skipped: "0",
  refunded: "0",
  approvals: 0,
  status: "approved",
  created_at: 1,
  ...overrides,
});

export const lines = (count: number): TabRoundsContractTypes.Line[] =>
  Array.from({ length: count }, (_, index) => ({ index, address: address(100 + index), did: `did:me:p${index}`, amount: "10", note_hash: "00", state: "pending" as const }));
