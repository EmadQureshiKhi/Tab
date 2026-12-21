/**
 * An in-memory Tab deployment for the explainer's tests: a fake chain that
 * answers the contracts' smart queries from plain state, a fake ME ID reader
 * and a fake payment history. Every answer has the shape `contracts/schema`
 * gives it.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { buildMerkleTree, claimInput, err, ok, toBech32, treeDocument, type ClaimInput, type MerkleLine, type MerkleTree, type Result } from "@tabai/shared";

import {
  sha256Bytes,
  splitHash,
  toBase64,
  type ChainReader,
  type ContractVersionInfo,
  type MeIdLookup,
  type MeIdReader,
  type PaymentHistoryReader,
  type RoundTreeReader,
  type SplitLine,
} from "../src/index.js";

/** A deterministic `me1` address for a test name. */
export const addr = (name: string): string => toBech32("me", sha256Bytes(`tab-on-me explain test ${name}`).slice(0, 20));
/** A deterministic 32-byte hash for a test name, as hex. */
export const hash = (name: string): string =>
  [...sha256Bytes(`tab-on-me explain test hash ${name}`)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export const CHAIN_ID = "mechain_400-1";
export const BOOK = addr("tab-book");
export const REGISTRY = addr("tab-registry");
export const BOND = addr("tab-bond");
export const ROUNDS = addr("tab-rounds");
/** Tab Vault's contract address in these tests. */
export const VAULT_CONTRACT = addr("tab-vault");
export const DEPLOYMENT = { "tab-book": BOOK, "tab-registry": REGISTRY, "tab-bond": BOND, "tab-rounds": ROUNDS, "tab-vault": VAULT_CONTRACT } as const;

export const CURATION = addr("curation");
export const TREASURY = addr("treasury");
export const VAULT = addr("vault");
export const ALICE = addr("alice");
export const BOB = addr("bob");
export const CAROL = addr("carol");
export const DAVE = addr("dave");
export const ERIN = addr("erin");
export const FRANK = addr("frank");
export const GUARDIAN = addr("guardian");
export const OPERATOR = addr("operator");
export const COLLECTOR = addr("collector");
export const NEWCOMER = addr("newcomer");
export const SLEEPER = addr("sleeper");
export const ABROAD = addr("abroad");
export const LOWKYC = addr("lowkyc");
export const BROKEN = addr("broken");
/** The agent and delegate keys from `golden/claims.json` in tab-types. */
export const AGENT = "me1nghs3x9cma3sjug767xrxvlycavd2v9y86rny9";
export const AGENT_PUBKEY = "A2CKwP7AiiUigRIByeG7d0AYYTy1/fxw2nMwX0zFJjfL";
/**
 * The agent's private key from `golden/claims.json`: a published test vector,
 * derived from a public seed, that controls no funds on any network. It is
 * here so the consent signatures in the cases are real signatures; a secret
 * scanner that flags it is flagging the published vector.
 */
const AGENT_TEST_KEY = "91969470d9561c8b2fc632194da7f6ae1a5fa852cc92e7593d3023bfea551960";

/** The agent key's add-agent consent for `did` on `book`, as base64. */
export function agentConsent(did: string, book: string = addr("tab-book"), chainId = "mechain_400-1"): string {
  const digest = sha256Bytes(["tab-on-me/add-agent/v1", chainId, book, did].join("\n"));
  const key = Uint8Array.from(AGENT_TEST_KEY.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  return toBase64(secp256k1.sign(digest, key, { prehash: false, lowS: true }));
}
export const DELEGATE_PUBKEY = "AugmxzsjDqdUzV01X40K/yhodop6F0ZQbEUYOQpaYBlX";
export const OTHER_PUBKEY = "Anm+Zn753LusVaBilc6HCwcCm/zbLc4o2VnygVsW+BeY";

export const DID_ALICE = "2612129581092";
export const DID_BOB = "2612129581093";

export const NOW = 1_794_528_000;

type Json = Record<string, unknown>;

export interface WorldState {
  registryConfig: Json;
  services: Record<string, Json>;
  prices: Record<string, string>;
  pending: Record<number, Json>;
  bookConfig: Json;
  owners: Json[];
  agents: Json[];
  tabs: Json[];
  deliveries: Record<string, Json[]>;
  disputes: Record<string, Json>;
  bondConfig: Json;
  ledgers: Record<string, Json[]>;
  rounds: Record<number, Json>;
  /** `pro_rata` rounds' contributions as the `round` query lists them (tab-rounds 0.4.0); none by default. */
  contributions: Record<number, Json[]>;
  lines: Record<number, Json[]>;
  approvals: Record<number, Json[]>;
  /** Merkle leaves already paid or skipped, by round and leaf index; unlisted leaves are pending. */
  claimStates: Record<number, Record<number, unknown>>;
  /** Published tree documents by round; `"fail"` answers as an outage would. */
  trees: Record<number, unknown>;
  /** A person's settlement history ring, keyed `did/denom`. */
  history: Record<string, Json[]>;
  /** Authorisations by agent address. */
  authorisations: Record<string, Json[]>;
  /** Money tab-book holds for the vault after a failed hook. */
  heldHooks: Json[];
  vaultConfig: Json;
  vaultPool: Json;
  vaultLenders: Record<string, Json>;
  vaultServices: Record<string, Json>;
  vaultPositions: Record<string, Json>;
  vaultRecoveries: Record<string, Json>;
  /**
   * The cw2 record each contract answers: tab-book 0.5.0, tab-registry 0.2.0,
   * tab-bond 0.3.0 and tab-rounds 0.3.0 (what mainnet runs) unless a case
   * moves one to version 2; `"fail"` fails the read as an outage would.
   */
  versions: Record<string, ContractVersionInfo | null | "fail">;
  roundsConfig: Json;
  /** What tab-book's cover pool holds, by denom (tab-book 0.6.0). */
  coverPools: Record<string, string>;
}

const service = (id: string, owner: string, extra: Json = {}): Json => ({
  service_id: id,
  owner,
  owner_did: DID_BOB,
  operator: OPERATOR,
  collections: [{ denom: "umec", address: COLLECTOR }],
  settlement_window_secs: 300,
  dispute_window_secs: 240,
  tier: "curated",
  registered_at: NOW - 86_400,
  paused: false,
  ...extra,
});

export const delivery = (seq: number, extra: Json = {}): Json => ({
  seq,
  agent: AGENT,
  tool: "verify",
  units: 3,
  unit_price: "100000",
  amount: "300000",
  at: NOW - 600 + seq,
  settle_by: NOW - 300 + seq,
  dispute_by: NOW - 360 + seq,
  claim_hash: hash(`claim ${seq}`),
  from_prepaid: "0",
  cum_total: String(300_000 * seq),
  cum_prepaid: "0",
  state: "open",
  settled: false,
  ...extra,
});

/** One settlement record that counts toward the limit, unless `extra` says otherwise. */
const settlement = (serviceId: string, extra: Json = {}): Json => ({
  service_id: serviceId,
  denom: "umec",
  amount: "1000",
  settled_at: NOW - 3_600,
  first_delivery_at: NOW - 7_200,
  curated: true,
  bonded: true,
  on_time: true,
  ...extra,
});

export const tabKey = (did: string, serviceId: string, denom: string): string => `${did}/${serviceId}/${denom}`;
const deliveryKey = (did: string, serviceId: string, denom: string, seq: number): string => `${tabKey(did, serviceId, denom)}/${seq}`;

const round = (id: number, extra: Json = {}): Json => ({
  id,
  creator: ALICE,
  creator_did: DID_ALICE,
  region: "me_earth",
  min_kyc: 1,
  denom: "umec",
  pool: "200000000",
  approvers: [
    { address: ALICE, did: DID_ALICE },
    { address: BOB, did: DID_BOB },
  ],
  quorum: 2,
  approve_by: NOW + 3_600,
  pay_by: NOW + 7_200,
  refund_to: ALICE,
  title: "December community clean-up",
  purpose_hash: hash("purpose"),
  split_version: 1,
  records_hash: hash("records"),
  draft_hash: hash("draft"),
  split_hash: null,
  line_count: 0,
  total: "0",
  cursor: 0,
  processed: 0,
  paid: "0",
  skipped: "0",
  refunded: "0",
  approvals: 0,
  status: "drafting",
  created_at: NOW - 3_600,
  ...extra,
});

/** Notes and lines of the round used for seal, approve and pay. */
export const ROUND_LINES: Json[] = [
  { index: 0, address: CAROL, did: "2612129581094", amount: "120000000", note_hash: hash("note carol"), state: "pending" },
  { index: 1, address: DAVE, did: "2612129581095", amount: "50000000", note_hash: hash("note dave"), state: "pending" },
  { index: 2, address: SLEEPER, did: "2612129581096", amount: "30000000", note_hash: hash("note sleeper"), state: "pending" },
];

/** The payees of the Merkle rounds: Carol and Dave qualify; Sleeper is inactive, Abroad in another region, Lowkyc at level 1. */
export const MERKLE_LINES: MerkleLine[] = [
  { address: CAROL, did: "2612129581094", amount: "60000000", note_hash: hash("leaf carol") },
  { address: DAVE, did: "2612129581095", amount: "50000000", note_hash: hash("leaf dave") },
  { address: SLEEPER, did: "2612129581096", amount: "30000000", note_hash: hash("leaf sleeper") },
  { address: ABROAD, did: "2612129581097", amount: "20000000", note_hash: hash("leaf abroad") },
  { address: LOWKYC, did: "2612129581098", amount: "10000000", note_hash: hash("leaf lowkyc") },
];

const tree = (roundId: number, splitVersion: number, lines: readonly MerkleLine[], version: 1 | 2 = 1): MerkleTree => {
  const built = buildMerkleTree({ roundId, splitVersion, lines, version });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
};

/** Round 5 drafts this tree (split version 1), round 6 sealed it (version 2), round 7 is paying it (version 1). */
export const TREE_5 = tree(5, 1, MERKLE_LINES);
export const TREE_6 = tree(6, 2, MERKLE_LINES);
export const TREE_7 = tree(7, 1, MERKLE_LINES);
/** The same rounds' trees in tree version 2 (tab-rounds 0.4.0), for the cases that switch a round to it. */
export const TREE_5_V2 = tree(5, 1, MERKLE_LINES, 2);
export const TREE_6_V2 = tree(6, 2, MERKLE_LINES, 2);
export const TREE_7_V2 = tree(7, 1, MERKLE_LINES, 2);

/** A payee of the 300-line tree of round 8. */
export const crowdAddress = (index: number): string => addr(`crowd ${index}`);
export const crowdDid = (index: number): string => String(2_612_129_590_000 + index);
/** Round 8: 300 payees, mostly 500,000 umec, three of them much larger. */
export const TREE_8 = tree(
  8,
  1,
  Array.from({ length: 300 }, (_, index) => ({
    address: crowdAddress(index),
    did: crowdDid(index),
    amount: index === 7 ? "9000000" : index === 150 || index === 299 ? "4000000" : "500000",
    note_hash: hash(`crowd note ${index}`),
  })),
);

/** The `claim` input of leaf `index` of a world tree. */
export function claimOf(built: MerkleTree, index: number): ClaimInput {
  const claim = claimInput(built, index);
  if (claim === undefined) throw new Error(`no leaf ${index}`);
  return claim;
}

export const merkleRound = (id: number, built: MerkleTree, extra: Json = {}): Json =>
  round(id, {
    mode: "merkle",
    split_version: Number(built.splitVersion),
    root: built.rootHex,
    line_count: built.lineCount,
    total: built.total.toString(),
    split_hash: built.splitHashHex,
    ...extra,
  });

/** The world every case starts from; a case may adjust a copy. */
export function baseWorld(): WorldState {
  return {
    registryConfig: { curation: CURATION, timelock_secs: 120, max_settlement_window_secs: 86_400, tab_contracts: [BOOK, BOND, ROUNDS], migrate_delay_secs: 1_800, upgrades_renounced: false },
    services: {
      "tab.demo.a": service("tab.demo.a", BOB),
      "other.verify": service("other.verify", BOB, { tier: "permissionless" }),
    },
    prices: { "tab.demo.a/verify/umec": "100000", "tab.demo.a/summarise/umec": "250000" },
    pending: {
      7: {
        id: 7,
        target: { service: { service_id: "tab.demo.a" } },
        change: { set_prices: { prices: [{ tool: "verify", denom: "umec", unit_price: "120000" }] } },
        proposer: BOB,
        queued_at: NOW - 200,
        eta: NOW - 80,
        expires_at: NOW - 80 + 7 * 86_400,
      },
    },
    bookConfig: {
      registry: REGISTRY,
      bond: BOND,
      curation: CURATION,
      treasury: TREASURY,
      vault: null,
      protocol_fee_bps: 50,
      claim_max_age_secs: 300,
      response_window_secs: 120,
      escalation_window_secs: 120,
      ruling_window_secs: 300,
      dispute_cap_bps: 2000,
      max_open_disputes: 16,
      credit: [],
      growth_factor_bps: 5000,
      ramp_secs: 1800,
      pending_vault: null,
      min_settlement_window_secs: 300,
      min_dispute_window_secs: 240,
    },
    owners: [
      { did: DID_ALICE, main: ALICE, guardian: GUARDIAN, frozen: false, registered_at: NOW - 7_200, delinquent_tabs: 0 },
      { did: DID_BOB, main: BOB, guardian: null, frozen: true, registered_at: NOW - 7_200, delinquent_tabs: 0 },
    ],
    agents: [
      {
        address: AGENT,
        did: DID_ALICE,
        pubkey: AGENT_PUBKEY,
        label: "research-bot",
        caps: [{ denom: "umec", max_spend: "200000000", spent: "1500000" }],
        expiry: NOW + 30 * 86_400,
        revoked: false,
        added_at: NOW - 7_000,
      },
    ],
    tabs: [
      {
        did: DID_ALICE,
        service_id: "tab.demo.a",
        denom: "umec",
        last_seq: 6,
        settled_seq: 2,
        open: "1200000",
        prepaid: "0",
        first_delivery_at: NOW - 600,
        delinquent_seq: 3,
        financed_seq: 0,
      },
    ],
    deliveries: {
      [tabKey(DID_ALICE, "tab.demo.a", "umec")]: [
        delivery(1, { settled: true }),
        delivery(2, { settled: true }),
        delivery(3),
        delivery(4, { tool: "summarise", units: 2, unit_price: "250000", amount: "500000" }),
        delivery(5, { state: "disputed" }),
        delivery(6, { at: NOW - 30, settle_by: NOW + 270, dispute_by: NOW + 210 }),
      ],
    },
    disputes: {
      [deliveryKey(DID_ALICE, "tab.demo.a", "umec", 5)]: {
        did: DID_ALICE,
        service_id: "tab.demo.a",
        denom: "umec",
        seq: 5,
        amount: "300000",
        opened_at: NOW - 300,
        reason_hash: hash("reason"),
        contest_hash: null,
        status: "open",
        deadline: NOW - 10,
        resolved_by: null,
        resolved_at: null,
        financed: false,
      },
    },
    bondConfig: { registry: REGISTRY, vault: null, proposed_vault: null, notice_secs: 691_200 },
    heldHooks: [{ id: 3, did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", source: "settlement", seq: 2, amount: "300000" }],
    vaultConfig: {
      registry: REGISTRY,
      book: BOOK,
      bond: BOND,
      treasury: TREASURY,
      denom: "umec",
      params: { advance_bps: 8000, discount_bps: 150, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 },
      pending_params: null,
    },
    vaultPool: {
      denom: "umec",
      idle: "900000000",
      advanced: "100000000",
      clawback: "0",
      total_assets: "1000000000",
      total_shares: "990000000",
      queued_shares: "0",
      queue_cash: "0",
      recovery_cash: "0",
      payable: "2000000",
      income: "10000000",
      losses: "0",
      share_price: "1.010101010101010101",
    },
    vaultLenders: {
      [CAROL]: { address: CAROL, shares: "500000000", queued: "0", claimable: "25000000", value: "505050505", entries: [] },
    },
    vaultServices: {
      "tab.demo.a": { service_id: "tab.demo.a", advanced: "100000000", holdback: "25000000", clawback: "0", payable: "2000000", required_bond: "105263158" },
    },
    vaultPositions: {
      [`${DID_ALICE}/tab.demo.a`]: {
        did: DID_ALICE,
        service_id: "tab.demo.a",
        face: "127388536",
        principal: "100000000",
        discount: "1910829",
        holdback: "25477707",
        through_seq: 3,
        first_advanced_at: NOW - 3_600,
        last_advanced_at: NOW - 3_600,
        written_down: null,
      },
    },
    vaultRecoveries: {
      [`1/${CAROL}`]: { write_down_id: 1, address: CAROL, shares: "500000000", entitled: "4000000", claimed: "1000000" },
    },
    ledgers: {
      "tab.demo.a": [
        { denom: "umec", staked: "5000000000", withdrawn: "0", taken: "0", pending: "1000000000", notice_ends: NOW - 5, free: "4000000000" },
      ],
    },
    rounds: {
      1: round(1),
      2: round(2, {
        status: "sealed",
        split_version: 2,
        line_count: 3,
        total: "200000000",
        approvals: 1,
        split_hash: splitHash(2, 2, ROUND_LINES as unknown as SplitLine[]),
      }),
      3: round(3, {
        status: "approved",
        split_version: 1,
        line_count: 3,
        total: "200000000",
        approvals: 2,
        cursor: 0,
        split_hash: splitHash(3, 1, ROUND_LINES as unknown as SplitLine[]),
      }),
      4: round(4, { status: "open", split_version: 0, approve_by: NOW - 10, pool: "90000000" }),
      5: round(5, { mode: "merkle", root: null }),
      6: merkleRound(6, TREE_6, { status: "sealed", approvals: 1 }),
      7: merkleRound(7, TREE_7, { status: "approved", approvals: 2, processed: 1, skipped: "20000000" }),
      8: merkleRound(8, TREE_8, { status: "sealed", approvals: 0 }),
    },
    contributions: {},
    lines: { 2: ROUND_LINES, 3: ROUND_LINES },
    claimStates: { 7: { 3: { skipped: { reason: "region" } } } },
    trees: { 5: treeDocument(TREE_5), 6: treeDocument(TREE_6), 7: treeDocument(TREE_7), 8: treeDocument(TREE_8) },
    history: {
      [`${DID_ALICE}/umec`]: [
        settlement("other.verify"),
        // An uncurated settlement never counts toward the limit, so it never blocks removal.
        settlement("nope.service", { curated: false }),
      ],
    },
    authorisations: {
      [AGENT]: [
        { agent: AGENT, service_id: "tab.demo.a", denom: "umec", max: "50000000", spent: "1500000", expiry: NOW + 86_400 },
        { agent: AGENT, service_id: "old.service", denom: "umec", max: "50000000", spent: "0", expiry: NOW - 1 },
      ],
    },
    approvals: {
      2: [{ address: ALICE, did: DID_ALICE, split_version: 2, approved_at: NOW - 60 }],
      6: [{ address: ALICE, did: DID_ALICE, split_version: 2, approved_at: NOW - 60 }],
    },
    versions: {
      [BOOK]: { contract: "tab-book", version: "0.5.0" },
      [REGISTRY]: { contract: "tab-registry", version: "0.2.0" },
      [BOND]: { contract: "tab-bond", version: "0.3.0" },
      [ROUNDS]: { contract: "tab-rounds", version: "0.3.0" },
      [VAULT_CONTRACT]: { contract: "tab-vault", version: "0.1.0" },
    },
    roundsConfig: { max_chunk: 100 },
    coverPools: {},
  };
}

/** tab-book 0.6.0: its config answers the cover share and the cooldown, its tabs what the pool covered. */
export function bookV060(w: WorldState): void {
  w.versions[BOOK] = { contract: "tab-book", version: "0.6.0" };
  w.bookConfig["cover_share_bps"] = 5_000;
  w.bookConfig["lost_dispute_cooldown_secs"] = 600;
  for (const tab of w.tabs) tab["covered"] ??= "0";
  for (const owner of w.owners) owner["lost_dispute_at"] ??= null;
}

/** tab-registry 0.3.0: a timelock floor. */
export function registryV030(w: WorldState): void {
  w.versions[REGISTRY] = { contract: "tab-registry", version: "0.3.0" };
  w.registryConfig["min_timelock_secs"] = 60;
}

/** tab-bond 0.4.0: a credit grace shorter than the notice. */
export function bondV040(w: WorldState): void {
  w.versions[BOND] = { contract: "tab-bond", version: "0.4.0" };
  w.bondConfig["credit_grace_secs"] = 259_200;
}

/** tab-rounds 0.4.0: version 2 trees and pro rata returns. */
export function roundsV040(w: WorldState): void {
  w.versions[ROUNDS] = { contract: "tab-rounds", version: "0.4.0" };
  w.roundsConfig = { max_chunk: 100, max_funders: 50, tree_versions: [1, 2] };
}

/** Every Tab contract at version 2, as testnet runs it after the upgrade. */
export function v2(w: WorldState): void {
  bookV060(w);
  registryV030(w);
  bondV040(w);
  roundsV040(w);
}

/** A contract's refusal of a query for a record that does not exist, in the contract's own words. */
const missing = (contractMessage: string): Result<never> =>
  err({
    category: "CHAIN",
    code: "CONTRACT_ERROR",
    message: `the contract refused the query: ${contractMessage}`,
    retryable: false,
    details: { contractMessage },
  });

/** A fake chain over `world`; `failing` names query keys that fail as an outage would. */
export class FakeChain implements ChainReader {
  readonly calls: { contract: string; query: Json }[] = [];
  /** Addresses whose cw2 record was read, in order. */
  readonly versionReads: string[] = [];
  private readonly world: WorldState;
  private readonly failing: ReadonlySet<string>;

  constructor(world: WorldState, failing: readonly string[] = []) {
    this.world = world;
    this.failing = new Set(failing);
  }

  async contractVersion(contract: string): Promise<Result<ContractVersionInfo | null>> {
    this.versionReads.push(contract);
    const found = this.world.versions[contract];
    if (found === "fail") return err({ category: "UPSTREAM", code: "RPC_TIMEOUT", message: "the node did not answer in time", retryable: true });
    return ok(found ?? null);
  }

  async smart(contract: string, query: Json): Promise<Result<unknown>> {
    this.calls.push({ contract, query });
    const [key, raw] = Object.entries(query)[0] ?? ["", {}];
    const args = raw as Json;
    if (this.failing.has(key)) return err({ category: "UPSTREAM", code: "RPC_TIMEOUT", message: "the node did not answer in time", retryable: true });
    const w = this.world;
    switch (`${contract}:${key}`) {
      case `${REGISTRY}:config`:
        return ok(w.registryConfig);
      case `${REGISTRY}:billing`: {
        const found = w.services[String(args["service_id"])] ?? null;
        const collections = (found?.["collections"] as Json[] | undefined) ?? [];
        return ok({
          service: found,
          paused: found?.["paused"] === true,
          collection: collections.find((item) => item["denom"] === args["denom"])?.["address"] ?? null,
          prices: ((args["tools"] as string[] | undefined) ?? []).map((tool) => ({
            tool,
            unit_price: w.prices[`${String(args["service_id"])}/${tool}/${String(args["denom"])}`] ?? null,
          })),
        });
      }
      case `${REGISTRY}:price`:
        return ok({
          ...args,
          unit_price: w.prices[`${String(args["service_id"])}/${String(args["tool"])}/${String(args["denom"])}`] ?? null,
        });
      case `${REGISTRY}:pending_change`: {
        const change = w.pending[Number(args["change_id"])];
        return change === undefined ? missing(`no queued change ${String(args["change_id"])}`) : ok({ change });
      }
      case `${BOOK}:config`:
        return ok(w.bookConfig);
      case `${BOOK}:owner`: {
        const owner = w.owners.find((item) => item["did"] === args["did"]);
        return owner === undefined ? missing(`Generic error: no owner is registered for DID ${String(args["did"])}`) : ok({ owner });
      }
      case `${BOOK}:owner_by_address`: {
        const owner = w.owners.find((item) => item["main"] === args["address"]);
        return owner === undefined ? missing(`Generic error: ${String(args["address"])} is not a registered owner`) : ok({ owner });
      }
      case `${BOOK}:agent`: {
        const agent = w.agents.find((item) => item["address"] === args["agent"]);
        return agent === undefined ? missing(`Generic error: ${String(args["agent"])} is not an agent`) : ok({ agent });
      }
      case `${BOOK}:tab`: {
        const tab = w.tabs.find((item) => tabKey(String(item["did"]), String(item["service_id"]), String(item["denom"])) === tabKey(String(args["did"]), String(args["service_id"]), String(args["denom"])));
        return tab === undefined ? missing(`Generic error: no tab for ${String(args["did"])} with ${String(args["service_id"])} in ${String(args["denom"])}`) : ok({ tab });
      }
      case `${BOOK}:deliveries`: {
        const list = w.deliveries[tabKey(String(args["did"]), String(args["service_id"]), String(args["denom"]))] ?? [];
        const after = (args["start_after"] as number | null) ?? 0;
        const limit = (args["limit"] as number | null) ?? 30;
        return ok({ deliveries: list.filter((item) => Number(item["seq"]) > after).slice(0, limit) });
      }
      case `${BOOK}:due`: {
        const tab = w.tabs.find((item) => tabKey(String(item["did"]), String(item["service_id"]), String(item["denom"])) === tabKey(String(args["did"]), String(args["service_id"]), String(args["denom"])));
        if (tab === undefined) return missing(`Generic error: no tab for ${String(args["did"])} with ${String(args["service_id"])} in ${String(args["denom"])}`);
        const through = Number(args["through_seq"]);
        const from = Number(tab["settled_seq"]) + 1;
        const list = (w.deliveries[tabKey(String(args["did"]), String(args["service_id"]), String(args["denom"]))] ?? []).filter(
          (item) => Number(item["seq"]) >= from && Number(item["seq"]) <= through,
        );
        let total = 0n;
        let prepaid = 0n;
        let disputed = 0n;
        let financed = 0n;
        for (const item of list) {
          total += BigInt(String(item["amount"]));
          prepaid += BigInt(String(item["from_prepaid"]));
          if (item["state"] !== "open") disputed += BigInt(String(item["amount"]));
          else if (Number(item["seq"]) <= Number(tab["financed_seq"])) financed += BigInt(String(item["amount"])) - BigInt(String(item["from_prepaid"]));
        }
        return ok({
          did: args["did"],
          service_id: args["service_id"],
          denom: args["denom"],
          from_seq: from,
          through_seq: through,
          total: total.toString(),
          prepaid: prepaid.toString(),
          disputed: disputed.toString(),
          due: (total - prepaid - disputed).toString(),
          financed: financed.toString(),
        });
      }
      case `${BOOK}:tabs`: {
        const tabs = w.tabs.filter((item) => item["did"] === args["did"]);
        return ok({ tabs });
      }
      case `${BOOK}:disputes`: {
        const disputes = Object.values(w.disputes).filter((item) => item["did"] === args["did"]);
        return ok({ disputes });
      }
      case `${BOOK}:history`: {
        const records = (w.history[`${String(args["did"])}/${String(args["denom"])}`] ?? []).map((record, index) => ({ index, record }));
        return ok({ records });
      }
      case `${BOOK}:agents`: {
        return ok({ agents: w.agents.filter((item) => item["did"] === args["did"]) });
      }
      case `${BOOK}:authorisations`: {
        return ok({ authorisations: w.authorisations[String(args["agent"])] ?? [] });
      }
      case `${BOOK}:dispute`: {
        const dispute = w.disputes[deliveryKey(String(args["did"]), String(args["service_id"]), String(args["denom"]), Number(args["seq"]))];
        return dispute === undefined ? missing(`Generic error: no dispute on delivery ${String(args["seq"])}`) : ok({ dispute });
      }
      case `${BOND}:config`:
        return ok(w.bondConfig);
      case `${ROUNDS}:config`:
        return ok(w.roundsConfig);
      case `${BOOK}:cover_pool`: {
        // tab-book 0.5.0 has no such query.
        if (w.bookConfig["cover_share_bps"] === undefined) return err({ category: "CHAIN", code: "CONTRACT_ERROR", message: "the contract refused the query: unknown variant `cover_pool`", retryable: false, details: { contractMessage: "Error parsing into type tab_types::book::QueryMsg: unknown variant `cover_pool`" } });
        return ok({ denom: args["denom"], amount: w.coverPools[String(args["denom"])] ?? "0" });
      }
      case `${BOOK}:vault_hooks`: {
        const after = (args["start_after"] as number | null) ?? 0;
        return ok({ hooks: w.heldHooks.filter((hook) => Number(hook["id"]) > after).slice(0, (args["limit"] as number | null) ?? 30) });
      }
      case `${VAULT_CONTRACT}:config`:
        return ok(w.vaultConfig);
      case `${VAULT_CONTRACT}:pool`:
        return ok(w.vaultPool);
      case `${VAULT_CONTRACT}:lender`: {
        const address = String(args["address"]);
        return ok(w.vaultLenders[address] ?? { address, shares: "0", queued: "0", claimable: "0", value: "0", entries: [] });
      }
      case `${VAULT_CONTRACT}:service`: {
        const id = String(args["service_id"]);
        return ok(w.vaultServices[id] ?? { service_id: id, advanced: "0", holdback: "0", clawback: "0", payable: "0", required_bond: "0" });
      }
      case `${VAULT_CONTRACT}:position`: {
        const found = w.vaultPositions[`${String(args["did"])}/${String(args["service_id"])}`];
        return found === undefined ? missing("Generic error: tab_vault::state::Position not found") : ok({ position: found });
      }
      case `${VAULT_CONTRACT}:recovery`: {
        const found = w.vaultRecoveries[`${String(args["write_down_id"])}/${String(args["address"])}`];
        return found === undefined ? missing(`Generic error: no write-down ${String(args["write_down_id"])}`) : ok(found);
      }
      case `${BOND}:ledger`:
        return ok({ service_id: args["service_id"], positions: w.ledgers[String(args["service_id"])] ?? [] });
      case `${ROUNDS}:round`: {
        const found = w.rounds[Number(args["round_id"])];
        const contributions = w.contributions[Number(args["round_id"])];
        if (found === undefined) return missing(`round ${String(args["round_id"])} does not exist`);
        return ok(contributions === undefined ? { round: found } : { round: found, contributions });
      }
      case `${ROUNDS}:approvals`: {
        const found = w.rounds[Number(args["round_id"])];
        if (found === undefined) return missing(`round ${String(args["round_id"])} does not exist`);
        return ok({ round_id: args["round_id"], split_version: found["split_version"], approvals: w.approvals[Number(args["round_id"])] ?? [] });
      }
      case `${ROUNDS}:lines`: {
        const found = w.rounds[Number(args["round_id"])];
        if (found === undefined) return missing(`round ${String(args["round_id"])} does not exist`);
        const after = args["start_after"] as number | null;
        const limit = (args["limit"] as number | null) ?? 30;
        const list = (w.lines[Number(args["round_id"])] ?? []).filter((item) => after === null || Number(item["index"]) > after);
        return ok({ round_id: args["round_id"], split_version: found["split_version"], lines: list.slice(0, limit) });
      }
      case `${ROUNDS}:claim_state`: {
        const found = w.rounds[Number(args["round_id"])];
        if (found === undefined) return missing(`round ${String(args["round_id"])} does not exist`);
        const index = Number(args["index"]);
        if (found["mode"] !== "merkle" || index >= Number(found["line_count"])) return missing(`Generic error: the split has no line ${index}`);
        return ok({ round_id: args["round_id"], index, state: w.claimStates[Number(args["round_id"])]?.[index] ?? "pending" });
      }
      default:
        return err({ category: "INTERNAL", code: "UNKNOWN_QUERY", message: `the fake chain has no ${key} on ${contract}`, retryable: false });
    }
  }
}

const person = (did: string, address: string, extra: Partial<{ status: "active" | "inactive"; kyc_level: 0 | 1 | 2 | 3 | 4 | 5; region: string }> = {}): MeIdLookup => ({
  found: true,
  record: { did, address, status: "active", kyc_level: 2, region: "me_earth", ...extra },
});

/** ME IDs by address; anything absent has none. */
export function baseMeIds(): Record<string, MeIdLookup | "fail"> {
  return {
    [ALICE]: person(DID_ALICE, ALICE),
    [BOB]: person(DID_BOB, BOB),
    [CAROL]: person("2612129581094", CAROL),
    [DAVE]: person("2612129581095", DAVE, { kyc_level: 3 }),
    [SLEEPER]: person("2612129581096", SLEEPER, { status: "inactive" }),
    [ABROAD]: person("2612129581097", ABROAD, { region: "ken" }),
    [LOWKYC]: person("2612129581098", LOWKYC, { kyc_level: 1 }),
    [ERIN]: person("2612129581099", ERIN, { kyc_level: 1 }),
    [FRANK]: person(DID_BOB, FRANK),
    [GUARDIAN]: person("2612129581100", GUARDIAN),
    [OPERATOR]: person(DID_BOB, OPERATOR),
    [COLLECTOR]: person(DID_BOB, COLLECTOR),
    [BROKEN]: "fail",
  };
}

export class FakeMeIds implements MeIdReader {
  readonly reads: string[] = [];
  private readonly table: Record<string, MeIdLookup | "fail">;

  constructor(table: Record<string, MeIdLookup | "fail">) {
    this.table = table;
  }

  async read(address: string): Promise<Result<MeIdLookup>> {
    this.reads.push(address);
    const entry = this.table[address];
    if (entry === "fail") return err({ category: "UPSTREAM", code: "ME_ID_UNREADABLE", message: "ME ID read answered HTTP 503", retryable: true });
    return ok(entry ?? { found: false });
  }
}

/** Pairs `from -> to` that have paid before. */
export class FakePayments implements PaymentHistoryReader {
  private readonly paid: ReadonlySet<string>;

  constructor(pairs: readonly (readonly [string, string])[]) {
    this.paid = new Set(pairs.map(([from, to]) => `${from}->${to}`));
  }

  async paidBefore(from: string, to: string): Promise<Result<boolean>> {
    return ok(this.paid.has(`${from}->${to}`));
  }
}

export const basePayments = (): FakePayments => new FakePayments([[ALICE, COLLECTOR], [ROUNDS, CAROL]]);

/** Published trees over `world`; `"fail"` entries fail as an outage would, absent ones are not published. */
export class FakeTrees implements RoundTreeReader {
  readonly reads: number[] = [];
  private readonly world: WorldState;

  constructor(world: WorldState) {
    this.world = world;
  }

  async tree(roundId: number): Promise<Result<unknown>> {
    this.reads.push(roundId);
    const found = this.world.trees[roundId];
    if (found === "fail") return err({ category: "UPSTREAM", code: "INDEXER_UNAVAILABLE", message: "the indexer answered 503", retryable: true });
    return ok(found ?? null);
  }
}
