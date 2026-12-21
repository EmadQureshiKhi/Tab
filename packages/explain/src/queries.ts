/**
 * The chain-reader seam and the typed contract queries the explainer runs.
 *
 * `ChainReader` is the one thing a host must provide: a smart query against a
 * contract that resolves to the contract's JSON answer. The app wires it to
 * its cosmjs client, the AI service to REST. Every answer is checked against
 * the shape `contracts/schema` gives it before the explainer uses it; extra
 * fields are dropped (responses may grow additively), missing or mistyped
 * ones make the read fail rather than be guessed.
 */

import { err, ok, type Result, type TabError } from "@tabai/shared";
import { z } from "zod";

/** A contract's cw2 record: the name and version its code stores under the raw key `contract_info`. */
export interface ContractVersionInfo {
  readonly contract: string;
  readonly version: string;
}

/**
 * A smart query against a contract, resolving to the contract's JSON answer,
 * and, when the host can make raw reads, the contract's cw2 record.
 *
 * `contractVersion` is optional so older hosts keep working: the AI service
 * wires it to `contractVersion` of `@tabai/chain` over its client's
 * `rawQuery`, the app to `restRawReader` of `@tabai/chain`. It answers `null`
 * when the contract stores no cw2 record. Without it, the sheets that differ
 * between contract versions judge the version from the contract's own
 * `config` answer (a field the newer version always answers, the older never
 * does), and only when that cannot be read either do they say the version is
 * unknown; see `versions.ts`.
 */
export interface ChainReader {
  smart(contract: string, query: Record<string, unknown>): Promise<Result<unknown>>;
  contractVersion?(contract: string): Promise<Result<ContractVersionInfo | null>>;
}

/** Whether `from` has paid `to` before, from indexed history: the "first payment to this person" fact. */
export interface PaymentHistoryReader {
  paidBefore(from: string, to: string): Promise<Result<boolean>>;
}

/**
 * The published tree of a Merkle-mode round: the raw `TreeDocument` JSON
 * (`tab-on-me/merkle-tree/v1`) for the round's current split version, `null`
 * when none is published, or an error when it could not be read. The app
 * wires it to the indexer's `GET /rounds/:roundId/tree`, or, before
 * `seal_tree`, to the tree the creator just drafted. The document is never
 * trusted as served: the explainer rebuilds it and checks it against the
 * round on chain and the message.
 */
export interface RoundTreeReader {
  tree(roundId: number): Promise<Result<unknown>>;
}

/** The four contracts every host routes; `ExplainedKind` adds Tab Vault. */
export type ContractKind = "tab-book" | "tab-registry" | "tab-bond" | "tab-rounds";

export const CONTRACT_KINDS: readonly ContractKind[] = ["tab-book", "tab-registry", "tab-bond", "tab-rounds"];

/**
 * Every contract the explainer covers: the four, plus Tab Vault (phase two).
 * A host passes `tab-vault` once it routes vault
 * messages; `ContractKind` stays the four so existing hosts are unchanged.
 */
export type ExplainedKind = ContractKind | "tab-vault";

export const EXPLAINED_KINDS: readonly ExplainedKind[] = [...CONTRACT_KINDS, "tab-vault"];

/** Tab's contract addresses on the network being explained. */
export type Deployment = Partial<Record<ExplainedKind, string>>;

const uint128 = z.string().regex(/^(0|[1-9][0-9]*)$/);
const u64 = z.number().int().min(0);
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable().optional().transform((value) => value ?? null);

const collectionInfo = z.object({ denom: z.string(), address: z.string() });
const serviceInfo = z.object({
  service_id: z.string(),
  owner: z.string(),
  owner_did: z.string(),
  operator: z.string(),
  collections: z.array(collectionInfo),
  settlement_window_secs: u64,
  dispute_window_secs: u64,
  tier: z.enum(["permissionless", "curated"]),
  registered_at: u64,
  /** Set by curation: a paused service takes no new charges. */
  paused: z.boolean(),
});
export type ServiceInfo = z.infer<typeof serviceInfo>;

const billing = z.object({
  service: nullable(serviceInfo),
  collection: nullable(z.string()),
  /** Whether curation paused the service; `false` for an unknown service. */
  paused: z.boolean(),
  prices: z.array(z.object({ tool: z.string(), unit_price: nullable(uint128) })),
});
export type Billing = z.infer<typeof billing>;

const registryConfig = z.object({
  curation: z.string(),
  timelock_secs: u64,
  max_settlement_window_secs: u64,
  /** The Tab contracts the registry may migrate and no collection may name. */
  tab_contracts: z.array(z.string()),
  /** Least delay of a migration (registry 0.2.0 on; absent before). */
  migrate_delay_secs: u64.optional(),
  /** Set for good by `renounce_upgrades` (registry 0.2.0 on). */
  upgrades_renounced: z.boolean().optional(),
  /** The floor no `set_timelock` change may go below (registry 0.3.0 on; absent before). */
  min_timelock_secs: u64.optional(),
});
export type RegistryConfig = z.infer<typeof registryConfig>;

const priceAnswer = z.object({ unit_price: nullable(uint128) });

const pendingChange = z.object({
  change: z.object({
    id: u64,
    target: z.unknown(),
    change: z.unknown(),
    proposer: z.string(),
    queued_at: u64,
    eta: u64,
    /** The change applies only up to here (`eta` plus 7 days); after it anyone may prune it. */
    expires_at: u64,
  }),
});
export type PendingChange = z.infer<typeof pendingChange>["change"];

const bookConfig = z.object({
  registry: z.string(),
  bond: z.string(),
  /** The registry's curation, read live by the book. */
  curation: z.string(),
  treasury: z.string(),
  vault: nullable(z.string()),
  /** A proposed vault waiting for `accept_vault`. */
  pending_vault: nullable(z.object({ vault: z.string(), eta: u64 })),
  protocol_fee_bps: z.number().int().min(0).max(10_000),
  response_window_secs: u64,
  escalation_window_secs: u64,
  ruling_window_secs: u64,
  dispute_cap_bps: z.number().int().min(0).max(10_000),
  max_open_disputes: z.number().int().min(0),
  /** Each delivery gets at least these windows, whatever the service set. */
  min_settlement_window_secs: u64,
  min_dispute_window_secs: u64,
  /** Tier-two credit terms per denom; the cover pool exists only in these denoms. */
  credit: z.array(z.object({ denom: z.string(), tier_two: z.object({ baseline: uint128, ceiling: uint128 }) })).optional(),
  /** How old a metering claim may be when it is recorded. */
  claim_max_age_secs: u64.optional(),
  /** The cover pool's share of each protocol fee (tab-book 0.6.0 on; absent before). */
  cover_share_bps: z.number().int().min(0).max(10_000).optional(),
  /** How long a lost dispute takes away a person's cap exemption (tab-book 0.6.0 on; absent before). */
  lost_dispute_cooldown_secs: u64.optional(),
});
export type BookConfig = z.infer<typeof bookConfig>;

const owner = z.object({
  did: z.string(),
  main: z.string(),
  guardian: nullable(z.string()),
  frozen: z.boolean(),
  registered_at: u64,
  delinquent_tabs: z.number().int().min(0),
  /** When the person last lost a dispute (tab-book 0.6.0 on; absent before and when never). */
  lost_dispute_at: nullable(u64).optional(),
});
export type Owner = z.infer<typeof owner>;

const agentInfo = z.object({
  address: z.string(),
  did: z.string(),
  label: z.string(),
  caps: z.array(z.object({ denom: z.string(), max_spend: uint128, spent: uint128 })),
  expiry: u64,
  revoked: z.boolean(),
  /** The services the agent may authorise; `null` or absent is any (tab-book 0.6.0 on). */
  services: nullable(z.array(z.string())).optional(),
  /** When the agent was revoked (tab-book 0.6.0 on; absent before and for a revocation before 0.6.0). */
  revoked_at: nullable(u64).optional(),
});
export type AgentInfo = z.infer<typeof agentInfo>;

const authorisation = z.object({ agent: z.string(), service_id: z.string(), denom: z.string(), max: uint128, spent: uint128, expiry: u64 });
export type Authorisation = z.infer<typeof authorisation>;

const settlementRecord = z.object({
  service_id: z.string(),
  amount: uint128,
  settled_at: u64,
  first_delivery_at: u64,
  curated: z.boolean(),
  bonded: z.boolean(),
  on_time: z.boolean(),
});
export type SettlementRecord = z.infer<typeof settlementRecord>;

/**
 * Whether a settlement record can count toward the credit limit, as tab-book's
 * `contributes` decides it: curated, bonded, on time, a delivery strictly
 * before the settlement, and a non-zero amount.
 */
export const countsTowardLimit = (record: SettlementRecord): boolean =>
  record.curated &&
  record.bonded &&
  record.on_time &&
  record.first_delivery_at !== 0 &&
  record.first_delivery_at < record.settled_at &&
  record.amount !== "0";

const tabInfo = z.object({
  did: z.string(),
  service_id: z.string(),
  denom: z.string(),
  last_seq: u64,
  settled_seq: u64,
  open: uint128,
  prepaid: uint128,
  delinquent_seq: nullable(u64),
  financed_seq: u64,
  /** The vault that financed up to `financed_seq` (absent before tab-book 0.5.0's answer carried it). */
  financed_by: nullable(z.string()).optional(),
  /** What the cover pool paid on this tab and has not had back (tab-book 0.6.0; absent before). */
  covered: uint128.optional(),
});
export type TabInfo = z.infer<typeof tabInfo>;

/** `split` is tab-book 0.6.0's end of an escalated dispute curation let expire. */
const deliveryState = z.enum(["open", "disputed", "contested", "escalated", "refunded", "upheld", "split"]);
const delivery = z.object({
  seq: u64,
  agent: z.string(),
  tool: z.string(),
  units: u64,
  unit_price: uint128,
  amount: uint128,
  at: u64,
  settle_by: u64,
  dispute_by: u64,
  from_prepaid: uint128,
  state: deliveryState,
  settled: z.boolean(),
});
export type Delivery = z.infer<typeof delivery>;

const due = z.object({
  from_seq: u64,
  through_seq: u64,
  total: uint128,
  prepaid: uint128,
  disputed: uint128,
  due: uint128,
  financed: uint128,
});
export type Due = z.infer<typeof due>;

const dispute = z.object({
  did: z.string(),
  service_id: z.string(),
  denom: z.string(),
  seq: u64,
  amount: uint128,
  /** The part paid from prepaid credit (tab-book 0.4.0 on; absent before). */
  credit: uint128.optional(),
  status: z.enum(["open", "contested", "escalated", "refunded", "upheld", "split"]),
  deadline: u64,
  financed: z.boolean(),
});
export type DisputeInfo = z.infer<typeof dispute>;

const bondConfig = z.object({
  registry: z.string(),
  notice_secs: u64,
  vault: nullable(z.string()),
  /** A vault proposed and not yet accepted. */
  proposed_vault: nullable(z.object({ vault: z.string(), proposed_by: z.string(), accept_after: u64 })),
  /** Replaced vaults the bond still holds services to (absent before tab-bond 0.3.0). */
  retiring: z.array(z.string()).optional(),
  /** A retiring vault curation proposed to remove (absent before tab-bond 0.3.0). */
  proposed_removal: nullable(z.object({ vault: z.string(), service_id: z.string(), denom: z.string(), witnessed: z.boolean(), proposed_by: z.string(), remove_after: u64 })).optional(),
  /** How long a requested withdrawal still counts toward credit (tab-bond 0.4.0 on; absent before). */
  credit_grace_secs: u64.optional(),
});
export type BondConfig = z.infer<typeof bondConfig>;

const bondPosition = z.object({
  denom: z.string(),
  staked: uint128,
  pending: uint128,
  notice_ends: nullable(u64),
  /** When the pending amount stops counting toward credit (tab-bond 0.4.0 on; absent before). */
  credit_ends: nullable(u64).optional(),
  free: uint128,
});
export type BondPosition = z.infer<typeof bondPosition>;

const vaultParams = z.object({
  advance_bps: z.number().int().min(0),
  discount_bps: z.number().int().min(0),
  bond_cover_bps: z.number().int().min(0),
  did_cap_bps: z.number().int().min(0),
  treasury_share_bps: z.number().int().min(0),
  write_down_windows: z.number().int().min(0),
  min_hold_secs: z.number().int().min(0).optional(),
});
export type VaultParams = z.infer<typeof vaultParams>;

const vaultConfig = z.object({
  registry: z.string(),
  book: z.string(),
  bond: z.string(),
  treasury: z.string(),
  denom: z.string(),
  params: vaultParams,
  pending_params: nullable(z.object({ params: vaultParams, eta: u64, proposed_by: z.string() })),
});
export type VaultConfig = z.infer<typeof vaultConfig>;

const vaultPool = z.object({
  denom: z.string(),
  idle: uint128,
  advanced: uint128,
  total_assets: uint128,
  total_shares: uint128,
  queued_shares: uint128,
  losses: uint128,
});
export type VaultPool = z.infer<typeof vaultPool>;

const vaultLender = z.object({
  address: z.string(),
  shares: uint128,
  queued: uint128,
  claimable: uint128,
  value: uint128,
});
export type VaultLender = z.infer<typeof vaultLender>;

const vaultService = z.object({
  service_id: z.string(),
  advanced: uint128,
  holdback: uint128,
  payable: uint128,
  required_bond: uint128,
});
export type VaultService = z.infer<typeof vaultService>;

const vaultPosition = z.object({
  did: z.string(),
  service_id: z.string(),
  face: uint128,
  principal: uint128,
  through_seq: u64,
  written_down: nullable(z.object({ at: u64, write_down_id: nullable(u64), owed_to_lenders: uint128 })),
});
export type VaultPosition = z.infer<typeof vaultPosition>;

const vaultRecovery = z.object({ write_down_id: u64, address: z.string(), shares: uint128, entitled: uint128, claimed: uint128 });
export type VaultRecovery = z.infer<typeof vaultRecovery>;

const heldHook = z.object({
  id: u64,
  did: z.string(),
  service_id: z.string(),
  denom: z.string(),
  source: z.enum(["settlement", "dispute_release"]),
  seq: u64,
  amount: uint128,
});
export type HeldHook = z.infer<typeof heldHook>;

const approver = z.object({ address: z.string(), did: z.string() });
const roundStatus = z.enum(["open", "drafting", "sealed", "approved", "closed", "cancelled"]);
const roundInfo = z.object({
  id: u64,
  creator: z.string(),
  region: z.string(),
  min_kyc: z.number().int().min(0).max(255),
  denom: z.string(),
  pool: uint128,
  approvers: z.array(approver),
  quorum: z.number().int().min(0),
  approve_by: u64,
  pay_by: u64,
  refund_to: z.string(),
  title: z.string(),
  split_version: z.number().int().min(0),
  split_hash: nullable(z.string()),
  line_count: z.number().int().min(0),
  total: uint128,
  cursor: z.number().int().min(0),
  /** Lines paid or skipped; the round is done when this equals `line_count`. */
  processed: z.number().int().min(0),
  paid: uint128,
  skipped: uint128,
  refunded: uint128,
  approvals: z.number().int().min(0),
  status: roundStatus,
  /** `lines` or `merkle`; a round stored before tab-rounds 0.3.0 has none and is in lines mode. */
  mode: z
    .enum(["lines", "merkle"])
    .optional()
    .transform((value) => value ?? "lines"),
  /** The sealed Merkle root (Merkle mode, once sealed). */
  root: nullable(z.string()),
  /** The sealed tree's version (tab-rounds 0.4.0 on); absent or null means version 1. */
  tree_version: z.number().int().min(0).nullable().optional(),
  /**
   * Who gets the unspent pool: `pro_rata` for every round created from
   * tab-rounds 0.4.0 on, `refund_to` (all of it to the refund address) for
   * every round created before, which has no such field.
   */
  return_rule: z
    .enum(["refund_to", "pro_rata"])
    .optional()
    .transform((value) => value ?? "refund_to"),
  /** `pro_rata` rounds: contributors so far, the creator included. */
  funders: z.number().int().min(0).optional(),
  /** `pro_rata` rounds: what each address added, from the `round` query (tab-rounds 0.4.0 on). */
  contributions: z.array(z.object({ funder: z.string(), amount: uint128 })).optional(),
});
export type RoundInfo = z.infer<typeof roundInfo>;

const lineState = z.union([
  z.literal("pending"),
  z.literal("paid"),
  z.object({ skipped: z.object({ reason: z.enum(["no_id", "inactive", "region", "kyc"]) }) }),
]);
export type LineState = z.infer<typeof lineState>;
const line = z.object({
  index: z.number().int().min(0),
  address: z.string(),
  did: z.string(),
  amount: uint128,
  note_hash: z.string(),
  state: lineState,
});
export type RoundLine = z.infer<typeof line>;

const approval = z.object({ address: z.string(), did: z.string(), split_version: z.number().int().min(0), approved_at: u64 });
export type RoundApproval = z.infer<typeof approval>;

const roundsConfig = z.object({
  max_chunk: z.number().int().min(0),
  /**
   * Most contributors a `pro_rata` round holds (tab-rounds 0.4.0 on). Absent
   * (or `null`) before, which means no limit: such a contract records no
   * contributions and returns everything it does not pay to `refund_to`.
   */
  max_funders: nullable(z.number().int().min(0)),
  /** The Merkle tree versions `seal_tree` takes (tab-rounds 0.4.0 on; absent before, when only version 1 exists). */
  tree_versions: z.array(z.number().int().min(0)).optional(),
});
export type RoundsConfig = z.infer<typeof roundsConfig>;

const coverPool = z.object({ denom: z.string(), amount: uint128 });

/**
 * The contracts' own words for "no such record" (tab-book, tab-registry,
 * tab-rounds), plus cosmwasm-std's `not found`. A query error counts as
 * "none" only when the contract ran and refused in these words (category
 * `CHAIN` with the contract's text in `details.contractMessage`, as the chain
 * layer and the app report it); anything else stays an error, so an outage is
 * never read as "none".
 */
const NOT_FOUND_WORDS =
  /not found|is not a registered owner|no owner is registered for DID|^no service |^unknown service |^no tab for |^no dispute on delivery|^no queued change|^round \d+ does not exist| is not an agent$/;

/** Whether a query error is the contract saying "no such record". */
export function isMissingRecord(error: TabError): boolean {
  const message = error.details?.["contractMessage"];
  if (error.category !== "CHAIN" || typeof message !== "string") return false;
  return NOT_FOUND_WORDS.test(message.trim().replace(/^Generic error: /, ""));
}

/** `null` for a record the contract says does not exist; any other error stays an error. */
const orNone = <T>(answer: Result<T>): Result<T | null> => (answer.ok ? answer : isMissingRecord(answer.error) ? ok(null) : answer);

/** The most pages one listing walks; a longer listing is reported as partial. */
export const MAX_PAGES = 10;
const PAGE = 100;

const unconfigured = (kind: ExplainedKind): TabError => ({
  category: "UNAVAILABLE",
  code: "CONTRACT_UNCONFIGURED",
  message: `no ${kind} address is configured for this network`,
  retryable: false,
});

/** The typed queries, each checked against its schema. */
export class TabQueries {
  private readonly chain: ChainReader;
  private readonly deployment: Deployment;
  /** cw2 reads, once per address for the sheet. */
  private readonly versions = new Map<string, Promise<Result<ContractVersionInfo | null>>>();

  constructor(chain: ChainReader, deployment: Deployment) {
    this.chain = chain;
    this.deployment = deployment;
  }

  /** Whether the host can read cw2 records at all. */
  get readsVersions(): boolean {
    return this.chain.contractVersion !== undefined;
  }

  /** The address of `kind` on this network, when configured. */
  address(kind: ExplainedKind): string | undefined {
    return this.deployment[kind];
  }

  /**
   * The cw2 record at `address`, read once per sheet; an error when the host
   * cannot read cw2 records or the read fails, `null` when the contract stores none.
   */
  contractVersion(address: string): Promise<Result<ContractVersionInfo | null>> {
    let pending = this.versions.get(address);
    if (pending === undefined) {
      const reader = this.chain.contractVersion?.bind(this.chain);
      pending =
        reader === undefined
          ? Promise.resolve(err({ category: "UNAVAILABLE", code: "VERSION_UNREADABLE", message: "this device cannot read contract versions", retryable: false }))
          : reader(address).catch(
              (cause: unknown): Result<ContractVersionInfo | null> =>
                err({ category: "UPSTREAM", code: "VERSION_UNREADABLE", message: `the version read failed (${cause instanceof Error ? cause.message : String(cause)})`, retryable: true }),
            );
      this.versions.set(address, pending);
    }
    return pending;
  }

  private async query<T>(kind: ExplainedKind, query: Record<string, unknown>, schema: z.ZodType<T>): Promise<Result<T>> {
    const contract = this.deployment[kind];
    if (contract === undefined) return err(unconfigured(kind));
    const answer = await this.chain.smart(contract, query);
    if (!answer.ok) return answer;
    const parsed = schema.safeParse(answer.value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return err({
        category: "UPSTREAM",
        code: "UNEXPECTED_ANSWER",
        message: `${kind} answered \`${Object.keys(query)[0] ?? "?"}\` in an unexpected shape${
          issue === undefined ? "" : ` (${issue.path.join(".") || "root"}: ${issue.message})`
        }`,
        retryable: false,
      });
    }
    return ok(parsed.data);
  }

  registryConfig = (): Promise<Result<RegistryConfig>> => this.query("tab-registry", { config: {} }, registryConfig);

  billing = (serviceId: string, denom: string, tools: readonly string[] = []): Promise<Result<Billing>> =>
    this.query("tab-registry", { billing: { service_id: serviceId, denom, tools } }, billing);

  async price(serviceId: string, tool: string, denom: string): Promise<Result<bigint | null>> {
    const answer = await this.query("tab-registry", { price: { service_id: serviceId, tool, denom } }, priceAnswer);
    return answer.ok ? ok(answer.value.unit_price === null ? null : BigInt(answer.value.unit_price)) : answer;
  }

  async pendingChange(changeId: number): Promise<Result<PendingChange>> {
    const answer = await this.query("tab-registry", { pending_change: { change_id: changeId } }, pendingChange);
    return answer.ok ? ok(answer.value.change) : answer;
  }

  bookConfig = (): Promise<Result<BookConfig>> => this.query("tab-book", { config: {} }, bookConfig);

  /** The queued change, or `null` when there is none (never queued, applied, cancelled or pruned). */
  pendingChangeOrNone = async (changeId: number): Promise<Result<PendingChange | null>> => orNone(await this.pendingChange(changeId));

  /** The owner record of `did`, or `null` when there is none. */
  ownerOrNone = async (did: string): Promise<Result<Owner | null>> => orNone(await this.owner(did));

  /** The owner record whose main address is `address`, or `null`. */
  ownerByAddressOrNone = async (address: string): Promise<Result<Owner | null>> => orNone(await this.ownerByAddress(address));

  /** The agent at `address`, or `null` when it is not one. */
  agentOrNone = async (address: string): Promise<Result<AgentInfo | null>> => orNone(await this.agent(address));

  async owner(did: string): Promise<Result<Owner>> {
    const answer = await this.query("tab-book", { owner: { did } }, z.object({ owner }));
    return answer.ok ? ok(answer.value.owner) : answer;
  }

  async ownerByAddress(address: string): Promise<Result<Owner>> {
    const answer = await this.query("tab-book", { owner_by_address: { address } }, z.object({ owner }));
    return answer.ok ? ok(answer.value.owner) : answer;
  }

  async agent(address: string): Promise<Result<AgentInfo>> {
    const answer = await this.query("tab-book", { agent: { agent: address } }, z.object({ agent: agentInfo }));
    return answer.ok ? ok(answer.value.agent) : answer;
  }

  async tab(did: string, serviceId: string, denom: string): Promise<Result<TabInfo>> {
    const answer = await this.query("tab-book", { tab: { did, service_id: serviceId, denom } }, z.object({ tab: tabInfo }));
    return answer.ok ? ok(answer.value.tab) : answer;
  }

  /** Deliveries `fromSeq ..= throughSeq` of one tab, walking pages; `partial` when the walk stopped early. */
  async deliveries(
    did: string,
    serviceId: string,
    denom: string,
    fromSeq: number,
    throughSeq: number,
  ): Promise<Result<{ deliveries: Delivery[]; partial: boolean }>> {
    const out: Delivery[] = [];
    let startAfter = fromSeq - 1;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (startAfter >= throughSeq) return ok({ deliveries: out, partial: false });
      const answer = await this.query(
        "tab-book",
        { deliveries: { did, service_id: serviceId, denom, start_after: startAfter, limit: PAGE } },
        z.object({ deliveries: z.array(delivery) }),
      );
      if (!answer.ok) return answer;
      const batch = answer.value.deliveries;
      for (const item of batch) if (item.seq >= fromSeq && item.seq <= throughSeq) out.push(item);
      const last = batch[batch.length - 1];
      if (batch.length < PAGE || last === undefined) return ok({ deliveries: out, partial: false });
      startAfter = last.seq;
    }
    return ok({ deliveries: out, partial: startAfter < throughSeq });
  }

  /** Every tab of a person, walking pages; `partial` when the walk stopped early. */
  async tabs(did: string): Promise<Result<{ tabs: TabInfo[]; partial: boolean }>> {
    const out: TabInfo[] = [];
    let startAfter: { service_id: string; denom: string } | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ tabs: TabInfo[] }> = await this.query(
        "tab-book",
        { tabs: { did, start_after: startAfter, limit: PAGE } },
        z.object({ tabs: z.array(tabInfo) }),
      );
      if (!answer.ok) return answer;
      out.push(...answer.value.tabs);
      const last: TabInfo | undefined = answer.value.tabs[answer.value.tabs.length - 1];
      if (answer.value.tabs.length < PAGE || last === undefined) return ok({ tabs: out, partial: false });
      startAfter = { service_id: last.service_id, denom: last.denom };
    }
    return ok({ tabs: out, partial: true });
  }

  /** Every dispute of a person, open or resolved, walking pages. */
  async disputes(did: string): Promise<Result<{ disputes: DisputeInfo[]; partial: boolean }>> {
    const out: DisputeInfo[] = [];
    let startAfter: { service_id: string; denom: string; seq: number } | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ disputes: DisputeInfo[] }> = await this.query(
        "tab-book",
        { disputes: { did, start_after: startAfter, limit: PAGE } },
        z.object({ disputes: z.array(dispute) }),
      );
      if (!answer.ok) return answer;
      out.push(...answer.value.disputes);
      const last: DisputeInfo | undefined = answer.value.disputes[answer.value.disputes.length - 1];
      if (answer.value.disputes.length < PAGE || last === undefined) return ok({ disputes: out, partial: false });
      startAfter = { service_id: last.service_id, denom: last.denom, seq: last.seq };
    }
    return ok({ disputes: out, partial: true });
  }

  /** A person's settlement history ring in `denom` (at most 512 records), walking pages. */
  async history(did: string, denom: string): Promise<Result<{ records: SettlementRecord[]; partial: boolean }>> {
    const out: SettlementRecord[] = [];
    let startAfter: number | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ records: { index: number; record: SettlementRecord }[] }> = await this.query(
        "tab-book",
        { history: { did, denom, start_after: startAfter, limit: PAGE } },
        z.object({ records: z.array(z.object({ index: z.number().int().min(0), record: settlementRecord })) }),
      );
      if (!answer.ok) return answer;
      out.push(...answer.value.records.map((entry) => entry.record));
      const last: { index: number } | undefined = answer.value.records[answer.value.records.length - 1];
      if (answer.value.records.length < PAGE || last === undefined) return ok({ records: out, partial: false });
      startAfter = last.index;
    }
    return ok({ records: out, partial: true });
  }

  /** Every agent of a person, walking pages. */
  async agents(did: string): Promise<Result<{ agents: AgentInfo[]; partial: boolean }>> {
    const out: AgentInfo[] = [];
    let startAfter: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ agents: AgentInfo[] }> = await this.query(
        "tab-book",
        { agents: { did, start_after: startAfter, limit: PAGE } },
        z.object({ agents: z.array(agentInfo) }),
      );
      if (!answer.ok) return answer;
      out.push(...answer.value.agents);
      const last: AgentInfo | undefined = answer.value.agents[answer.value.agents.length - 1];
      if (answer.value.agents.length < PAGE || last === undefined) return ok({ agents: out, partial: false });
      startAfter = last.address;
    }
    return ok({ agents: out, partial: true });
  }

  /** Every authorisation of one agent, walking pages. */
  async authorisations(agent: string): Promise<Result<{ authorisations: Authorisation[]; partial: boolean }>> {
    const out: Authorisation[] = [];
    let startAfter: { service_id: string; denom: string } | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ authorisations: Authorisation[] }> = await this.query(
        "tab-book",
        { authorisations: { agent, start_after: startAfter, limit: PAGE } },
        z.object({ authorisations: z.array(authorisation) }),
      );
      if (!answer.ok) return answer;
      out.push(...answer.value.authorisations);
      const last: Authorisation | undefined = answer.value.authorisations[answer.value.authorisations.length - 1];
      if (answer.value.authorisations.length < PAGE || last === undefined) return ok({ authorisations: out, partial: false });
      startAfter = { service_id: last.service_id, denom: last.denom };
    }
    return ok({ authorisations: out, partial: true });
  }

  due = (did: string, serviceId: string, denom: string, throughSeq: number): Promise<Result<Due>> =>
    this.query("tab-book", { due: { did, service_id: serviceId, denom, through_seq: throughSeq } }, due);

  async dispute(did: string, serviceId: string, denom: string, seq: number): Promise<Result<DisputeInfo>> {
    const answer = await this.query(
      "tab-book",
      { dispute: { did, service_id: serviceId, denom, seq } },
      z.object({ dispute }),
    );
    return answer.ok ? ok(answer.value.dispute) : answer;
  }

  bondConfig = (): Promise<Result<BondConfig>> => this.query("tab-bond", { config: {} }, bondConfig);

  roundsConfig = (): Promise<Result<RoundsConfig>> => this.query("tab-rounds", { config: {} }, roundsConfig);

  /** What tab-book's cover pool holds in `denom` (tab-book 0.6.0 on). */
  async coverPool(denom: string): Promise<Result<bigint>> {
    const answer = await this.query("tab-book", { cover_pool: { denom } }, coverPool);
    return answer.ok ? ok(BigInt(answer.value.amount)) : answer;
  }

  vaultConfig = (): Promise<Result<VaultConfig>> => this.query("tab-vault", { config: {} }, vaultConfig);

  vaultPool = (): Promise<Result<VaultPool>> => this.query("tab-vault", { pool: {} }, vaultPool);

  vaultLender = (address: string): Promise<Result<VaultLender>> => this.query("tab-vault", { lender: { address } }, vaultLender);

  vaultService = (serviceId: string): Promise<Result<VaultService>> =>
    this.query("tab-vault", { service: { service_id: serviceId } }, vaultService);

  /** The vault's financed tab of `did` with `serviceId`, or `null` when it holds none. */
  vaultPositionOrNone = async (did: string, serviceId: string): Promise<Result<VaultPosition | null>> => {
    const answer = await this.query("tab-vault", { position: { did, service_id: serviceId } }, z.object({ position: vaultPosition }));
    return orNone(answer.ok ? ok(answer.value.position) : answer);
  };

  vaultRecovery = (writeDownId: number, address: string): Promise<Result<VaultRecovery>> =>
    this.query("tab-vault", { recovery: { write_down_id: writeDownId, address } }, vaultRecovery);

  /** Money tab-book holds for the vault after a failed hook, or `null` when `id` holds none. */
  async heldHook(id: number): Promise<Result<HeldHook | null>> {
    const answer = await this.query("tab-book", { vault_hooks: { start_after: id - 1, limit: 1 } }, z.object({ hooks: z.array(heldHook) }));
    return answer.ok ? ok(answer.value.hooks.find((hook) => hook.id === id) ?? null) : answer;
  }

  async bondPosition(serviceId: string, denom: string): Promise<Result<BondPosition | null>> {
    const answer = await this.query(
      "tab-bond",
      { ledger: { service_id: serviceId } },
      z.object({ positions: z.array(bondPosition) }),
    );
    return answer.ok ? ok(answer.value.positions.find((position) => position.denom === denom) ?? null) : answer;
  }

  async round(roundId: number): Promise<Result<RoundInfo>> {
    const answer = await this.query(
      "tab-rounds",
      { round: { round_id: roundId } },
      z.object({ round: roundInfo, contributions: nullable(z.array(z.object({ funder: z.string(), amount: uint128 }))).optional() }),
    );
    if (!answer.ok) return answer;
    const { round, contributions } = answer.value;
    return ok(contributions === null || contributions === undefined ? round : { ...round, contributions });
  }

  /** The approvals of the round's current split version (at most 9). */
  async approvals(roundId: number): Promise<Result<RoundApproval[]>> {
    const answer = await this.query("tab-rounds", { approvals: { round_id: roundId } }, z.object({ approvals: z.array(approval) }));
    return answer.ok ? ok(answer.value.approvals) : answer;
  }

  /** Whether Merkle leaf `index` of the round's current split is pending, paid or skipped. */
  async claimState(roundId: number, index: number): Promise<Result<LineState>> {
    const answer = await this.query(
      "tab-rounds",
      { claim_state: { round_id: roundId, index } },
      z.object({ round_id: u64, index: z.number().int().min(0), state: lineState }),
    );
    return answer.ok ? ok(answer.value.state) : answer;
  }

  /** Every line of the round's current split version, in index order. */
  async lines(roundId: number): Promise<Result<{ split_version: number; lines: RoundLine[]; partial: boolean }>> {
    const out: RoundLine[] = [];
    let startAfter: number | null = null;
    let version = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const answer: Result<{ split_version: number; lines: RoundLine[] }> = await this.query(
        "tab-rounds",
        { lines: { round_id: roundId, start_after: startAfter, limit: PAGE } },
        z.object({ split_version: z.number().int().min(0), lines: z.array(line) }),
      );
      if (!answer.ok) return answer;
      version = answer.value.split_version;
      out.push(...answer.value.lines);
      const last: RoundLine | undefined = answer.value.lines[answer.value.lines.length - 1];
      if (answer.value.lines.length < PAGE || last === undefined) return ok({ split_version: version, lines: out, partial: false });
      startAfter = last.index;
    }
    return ok({ split_version: version, lines: out, partial: true });
  }
}
