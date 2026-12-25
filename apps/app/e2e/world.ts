/**
 * A fake ME Network testnet for the browser tests, and a fake wallet.
 *
 * Nothing here is in the app's bundle. The wallet is a stand-in for the Meta
 * Earth Wallet extension, injected before the page loads, so the app finds it
 * through its ordinary detection and sends it exactly what it would send the
 * real one; the page's requests to testnet's REST and RPC are answered from
 * the fixtures below. Every answer has the shape the generated contract types
 * give it.
 *
 * Merkle-mode rounds 4 (drafted from a 5,000-line AI draft), 5 (sealed, its
 * tree published, tampered or missing per the options) and 6 (approved, paid
 * by claims) move with what the wallet signs; the fake indexer stores round
 * 4's tree on the second post, as a real one does once it has read the seal.
 *
 * The contracts answer as version 2 (tab-book 0.6.0, tab-bond 0.4.0,
 * tab-registry 0.3.0, tab-rounds 0.4.0) unless a test asks for version 1, the
 * code mainnet runs until its upgrade: each reports its version in its cw2
 * record and answers in that version's shapes, so the app is tested on both.
 */

import type { Page, Route } from "@playwright/test";
import { Secp256k1, sha256 } from "@cosmjs/crypto";
import { canonicalExecute, keyAddress, noteHash, sha256Hex, splitHash, toBase64 } from "@trytabai/explain";
import { buildMerkleTree, claimInput, ME_MAINNET, toBech32, treeDocument, treeSplitHashHex, type MerkleTree } from "@tabai/shared";

import { exampleOwner } from "../src/config/example-owner";
import { addAgentConsentBytes } from "../src/screens/agent-input";

const REST = "https://beta-hub-1317.explorer-testnet.me";
const RPC = "https://beta-hub-26657.explorer-testnet.me";

const bytes = (seed: number, length: number) => new Uint8Array(length).map((_, i) => (seed * 31 + i * 7) % 256);
const contract = (seed: number) => toBech32("me", bytes(seed, 32));
const account = (seed: number) => toBech32("me", bytes(seed, 20));

export const BOOK = contract(1);
export const REGISTRY = contract(2);
export const BOND = contract(3);
export const ROUNDS = contract(4);
export const PROBE = contract(5);
/** Tab Vault (phase two, testnet only). */
export const VAULT = contract(8);
export const TREASURY = account(6);
export const CURATION = account(7);
export const OWNER = account(10);
export const NO_ID = account(11);
export const COLLECTOR = account(12);
export const OPERATOR = account(13);
export const APPROVER_B = account(14);
export const APPROVER_C = account(15);
export const PAYEE_A = account(16);
export const PAYEE_B = account(17);
export const ABROAD = account(18);
export const LEVEL_ONE = account(19);
export const OLD_AGENT = account(20);
export const DID = "2612129581092";
/** Another person, whose tab with tab.demo.a went overdue: the tab its service may claim cover for. */
export const LATE_DID = "2612129581199";

/** The environment the app's server needs so the screens see these contracts. */
export const WORLD_ENV: Record<string, string> = {
  NEXT_PUBLIC_TAB_BOOK_TESTNET: BOOK,
  NEXT_PUBLIC_TAB_REGISTRY_TESTNET: REGISTRY,
  NEXT_PUBLIC_TAB_BOND_TESTNET: BOND,
  NEXT_PUBLIC_TAB_ROUNDS_TESTNET: ROUNDS,
  NEXT_PUBLIC_TAB_PROBE_TESTNET: PROBE,
  NEXT_PUBLIC_TAB_VAULT_TESTNET: VAULT,
  NEXT_PUBLIC_AI_URL_TESTNET: "http://127.0.0.1:44040",
  // Never a real token: the browser tests answer /api/ai/draft in the page and never reach the service.
  AI_API_TOKEN: "test-only-not-a-secret",
  // An address nothing listens on: the browser's indexer reads are answered in the page below, and the
  // records page's server-side read fails fast and says so.
  NEXT_PUBLIC_INDEXER_URL_TESTNET: "http://127.0.0.1:9",
};

/**
 * A real agent key and its consent to work for the fake owner, as
 * `tab agent new --json` prints them, so the form's checks pass for real.
 */
export async function agentKey(): Promise<{ address: string; pubkey: string; consent: string }> {
  const pair = await Secp256k1.makeKeypair(new Uint8Array(32).fill(21));
  const pubkey = Secp256k1.compressPubkey(pair.pubkey);
  const signed = await Secp256k1.createSignature(sha256(addAgentConsentBytes("mechain_400-1", BOOK, DID)), pair.privkey);
  return { address: keyAddress(pubkey), pubkey: toBase64(pubkey), consent: toBase64(new Uint8Array([...signed.r(32), ...signed.s(32)])) };
}

const NOW = () => Math.floor(Date.now() / 1000);

/** The cw2 versions each world reports. */
export const WORLD_VERSIONS = {
  v2: { "tab-book": "0.6.0", "tab-bond": "0.4.0", "tab-registry": "0.3.0", "tab-rounds": "0.4.0", "tab-vault": "0.2.0", "tab-probe": "0.1.0" },
  v1: { "tab-book": "0.5.0", "tab-bond": "0.3.0", "tab-registry": "0.2.0", "tab-rounds": "0.3.0", "tab-vault": "0.1.0", "tab-probe": "0.1.0" },
} as const;

/** A cw2 record as the node's raw read answers it: base64 of its JSON. */
export const cw2Answer = (contract: string, version: string): { data: string } => ({ data: Buffer.from(JSON.stringify({ contract, version })).toString("base64") });

/** What the book's cover pool holds in the version 2 world. */
export const COVER_POOL = "2500000";

interface MeIdFixture {
  readonly level: number;
  readonly region: string;
  readonly active: boolean;
}

const ME_IDS: Record<string, MeIdFixture> = {
  [OWNER]: { level: 2, region: "ken", active: true },
  [COLLECTOR]: { level: 2, region: "ken", active: true },
  [OPERATOR]: { level: 2, region: "ken", active: true },
  [APPROVER_B]: { level: 2, region: "ken", active: true },
  [APPROVER_C]: { level: 2, region: "nga", active: true },
  [PAYEE_A]: { level: 1, region: "ken", active: true },
  [PAYEE_B]: { level: 2, region: "ken", active: true },
  [ABROAD]: { level: 2, region: "nga", active: true },
  [LEVEL_ONE]: { level: 1, region: "ken", active: true },
};

const LEVEL_NAMES = ["KYC_LEVEL_NONE", "KYC_LEVEL_ONE", "KYC_LEVEL_TWO", "KYC_LEVEL_THREE", "KYC_LEVEL_FOUR", "KYC_LEVEL_FIVE"];

/* ---- Merkle rounds: thousands of generated payees, each with an active ME ID in ken */

/** The `n`th generated payee: a marker byte and the number, so none repeats and none is a named account. */
export const merklePayee = (n: number): string => toBech32("me", new Uint8Array(20).map((_, i) => (i === 0 ? 0xee : i === 1 ? n >> 8 : i === 2 ? n & 255 : (n * 13 + i * 29) % 256)));
const MERKLE_DID_BASE = 3_000_000_000_000;
const MERKLE_PAYEES = new Map<string, number>(Array.from({ length: 5_000 }, (_, n) => [merklePayee(n), n] as const));

/** The example account a visitor with no wallet sees has the world owner's record, under its real address. */
const EXAMPLE = exampleOwner("testnet")?.address;

export function meIdAnswer(address: string): { status: number; body: unknown } {
  const generated = MERKLE_PAYEES.get(address);
  if (generated !== undefined) {
    return { status: 200, body: { info: { did: String(MERKLE_DID_BASE + generated), address, pubkey: "", status: "DID_STATUS_ACTIVE", regionId: "ken", kycLevel: "KYC_LEVEL_TWO", sub_account: "" } } };
  }
  const id = ME_IDS[address === EXAMPLE ? OWNER : address];
  if (id === undefined) return { status: 500, body: { code: 2, message: "codespace did code 111: DID not found", details: [] } };
  const did = address === OWNER || address === EXAMPLE ? DID : String(2612129581100 + Object.keys(ME_IDS).indexOf(address));
  return {
    status: 200,
    body: { info: { did, address, pubkey: "", status: id.active ? "DID_STATUS_ACTIVE" : "DID_STATUS_INACTIVE", regionId: id.region, kycLevel: LEVEL_NAMES[id.level], sub_account: "" } },
  };
}

/** How the fake book stands, beyond what it always holds. */
interface BookWorld {
  /** tab-book 0.6.0's shapes and queries; 0.5.0's otherwise. */
  readonly v2: boolean;
  /** The owner froze their agents two minutes ago. */
  readonly frozen: boolean;
  /** The owner lost a dispute a minute ago (tab-book 0.6.0 keeps the moment). */
  readonly lostDispute: boolean;
}

function bookAnswer(msg: Record<string, Record<string, unknown>>, agent: { address: string; pubkey: string }, refunded: boolean, main: string, world: BookWorld): unknown {
  const now = NOW();
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const v2 = world.v2;
  // tab-book 0.6.0 keeps the moment of a freeze and of the owner's last lost dispute; 0.5.0 has neither field.
  const owner = {
    did: DID,
    main,
    guardian: null,
    frozen: world.frozen,
    registered_at: now - 86_400,
    delinquent_tabs: 0,
    ...(v2 ? { frozen_at: world.frozen ? now - 120 : null, lost_dispute_at: world.lostDispute ? now - 60 : null } : {}),
  };
  // A tab of 0.6.0 carries what the cover pool paid on it; 0.5.0's carries no such field.
  const covered = v2 ? { covered: "0" } : {};
  const deliveries = [
    // Paid already: the bill the example's sample sheet shows as it stood.
    { seq: 1, agent: agent.address, tool: "verify", units: 1, unit_price: "100000", amount: "100000", at: now - 4_000, settle_by: now - 3_700, dispute_by: now - 3_760, from_prepaid: "0", state: "open", settled: true, cum_total: "100000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
    { seq: 2, agent: agent.address, tool: "verify", units: 3, unit_price: "100000", amount: "300000", at: now - 3_000, settle_by: now + 3_000, dispute_by: now - 60, from_prepaid: "0", state: "open", settled: false, cum_total: "400000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
    { seq: 3, agent: agent.address, tool: "summarise", units: 1, unit_price: "300000", amount: "300000", at: now - 900, settle_by: now + 9_000, dispute_by: now + 600, from_prepaid: "0", state: "disputed", settled: false, cum_total: "700000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
    { seq: 4, agent: agent.address, tool: "verify", units: 3, unit_price: "100000", amount: "300000", at: now - 120, settle_by: now + 9_000, dispute_by: now + 3_600, from_prepaid: "0", state: "open", settled: false, cum_total: "1000000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
  ];
  const tab = { did: DID, service_id: "tab.demo.a", denom: "umec", last_seq: 4, settled_seq: 1, open: "600000", prepaid: "0", delinquent_seq: null, financed_seq: 0, first_delivery_at: now - 4_000, ...covered };
  // A second, small tab, so "settle everything due" has two services to pay.
  const tabTwo = { did: DID, service_id: "other.verify", denom: "umec", last_seq: 1, settled_seq: 0, open: "100000", prepaid: "0", delinquent_seq: null, financed_seq: 0, first_delivery_at: now - 600, ...covered };
  // Another person's tab with tab.demo.a: two deliveries long overdue, marked delinquent at the first, nothing covered yet.
  const lateTab = { did: LATE_DID, service_id: "tab.demo.a", denom: "umec", last_seq: 3, settled_seq: 1, open: "1500000", prepaid: "0", delinquent_seq: 2, financed_seq: 0, first_delivery_at: now - 90_000, ...covered };
  const lateDeliveries = [
    { seq: 1, agent: OLD_AGENT, tool: "verify", units: 1, unit_price: "100000", amount: "100000", at: now - 90_000, settle_by: now - 89_700, dispute_by: now - 89_760, from_prepaid: "0", state: "open", settled: true, cum_total: "100000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
    { seq: 2, agent: OLD_AGENT, tool: "summarise", units: 3, unit_price: "300000", amount: "900000", at: now - 80_000, settle_by: now - 79_700, dispute_by: now - 79_760, from_prepaid: "0", state: "open", settled: false, cum_total: "1000000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
    { seq: 3, agent: OLD_AGENT, tool: "summarise", units: 2, unit_price: "300000", amount: "600000", at: now - 70_000, settle_by: now - 69_700, dispute_by: now - 69_760, from_prepaid: "0", state: "open", settled: false, cum_total: "1600000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
  ];
  const deliveriesTwo = [
    { seq: 1, agent: agent.address, tool: "verify", units: 1, unit_price: "100000", amount: "100000", at: now - 600, settle_by: now + 3_000, dispute_by: now + 1_200, from_prepaid: "0", state: "open", settled: false, cum_total: "100000", cum_prepaid: "0", claim_hash: "00".repeat(32) },
  ];
  const serviceOf = (args: Record<string, unknown>) => (args["service_id"] === "other.verify" ? "other.verify" : "tab.demo.a");
  const late = (args: Record<string, unknown>) => args["did"] === LATE_DID;
  const tabFor = (args: Record<string, unknown>) => (late(args) ? lateTab : serviceOf(args) === "other.verify" ? tabTwo : tab);
  const deliveriesFor = (args: Record<string, unknown>) => (late(args) ? lateDeliveries : serviceOf(args) === "other.verify" ? deliveriesTwo : deliveries);
  // tab-book 0.6.0 answers each agent's service list (null: any service) and the moment of a revocation.
  const agents = [
    { address: agent.address, did: DID, label: "research-bot", pubkey: agent.pubkey, caps: [{ denom: "umec", max_spend: "50000000", spent: "1200000" }], expiry: now + 30 * 86_400, revoked: false, added_at: now - 80_000, ...(v2 ? { services: null, revoked_at: null } : {}) },
    { address: OLD_AGENT, did: DID, label: "old-bot", pubkey: agent.pubkey, caps: [{ denom: "umec", max_spend: "10000000", spent: "10000000" }], expiry: now + 86_400, revoked: true, added_at: now - 85_000, ...(v2 ? { services: ["tab.demo.a"], revoked_at: now - 60 } : {}) },
  ];
  switch (name) {
    case "config":
      return {
        bond: BOND, registry: REGISTRY, curation: CURATION, treasury: TREASURY, vault: null, protocol_fee_bps: 50, response_window_secs: 120, escalation_window_secs: 120, ruling_window_secs: 300, dispute_cap_bps: 2000, max_open_disputes: 16, claim_max_age_secs: 300, min_settlement_window_secs: 120, min_dispute_window_secs: 60, pending_vault: null, growth_factor_bps: 5000, ramp_secs: 1800, credit: [{ denom: "umec", tier_two: { baseline: "20000000", ceiling: "200000000" } }],
        ...(v2 ? { cover_share_bps: 5000, lost_dispute_cooldown_secs: 600 } : {}),
      };
    case "cover_pool":
      // tab-book 0.5.0 has no cover pool, and refuses the query as an unknown variant.
      return v2 ? { denom: args["denom"], amount: args["denom"] === "umec" ? COVER_POOL : "0" } : { error: "Error parsing into type tab_book::msg::QueryMsg: unknown variant `cover_pool`" };
    case "owner_by_address":
      if (args["address"] !== OWNER && args["address"] !== EXAMPLE) return { error: `Generic error: ${String(args["address"])} is not a registered owner` };
      return { owner };
    case "owner":
      return args["did"] === DID ? { owner } : { error: `Generic error: no owner is registered for DID ${String(args["did"])}` };
    case "credit_limit":
      return { did: DID, denom: "umec", tier: "credit", computed: "20000000", effective: "20000000", delinquent: false, cached: { value: "20000000", tier: "credit", computed_at: now - 600 } };
    case "headroom":
      return { did: DID, denom: "umec", limit: "20000000", open: "700000", headroom: "19300000", delinquent: false };
    case "tabs":
      return { tabs: late(args) ? [lateTab] : [tab, tabTwo] };
    case "tab":
      return { tab: tabFor(args) };
    case "agents":
      return { agents };
    case "agent":
      return args["agent"] === agent.address || args["agent"] === OLD_AGENT ? { agent: agents.find((a) => a.address === args["agent"]) } : { error: `Generic error: ${String(args["agent"])} is not an agent` };
    case "authorisations":
      return {
        authorisations: [
          { agent: agent.address, service_id: "tab.demo.a", denom: "umec", max: "5000000", spent: "1200000", expiry: now + 20 * 86_400 },
          { agent: agent.address, service_id: "other.verify", denom: "umec", max: "2000000", spent: "0", expiry: now + 20 * 86_400 },
        ],
      };
    case "delegates":
      return { agent: args["agent"], delegates: [] };
    case "deliveries": {
      const after = typeof args["start_after"] === "number" ? args["start_after"] : 0;
      return { deliveries: deliveriesFor(args).filter((d) => d.seq > after) };
    }
    case "due": {
      const through = Number(args["through_seq"]);
      const owed = tabFor(args);
      const inRange = deliveriesFor(args).filter((d) => d.seq > owed.settled_seq && d.seq <= through);
      const disputed = inRange.filter((d) => d.state !== "open").reduce((sum, d) => sum + BigInt(d.amount), 0n);
      const total = inRange.reduce((sum, d) => sum + BigInt(d.amount), 0n);
      return { did: DID, service_id: owed.service_id, denom: "umec", from_seq: owed.settled_seq + 1, through_seq: through, total: total.toString(), prepaid: "0", disputed: disputed.toString(), financed: "0", due: (total - disputed).toString() };
    }
    case "disputes":
      // `refunded`: delivery 2 was disputed and refunded, so its amount still counts in the agent's `spent`.
      return { disputes: [...(refunded ? [{ did: DID, service_id: "tab.demo.a", denom: "umec", seq: 2, amount: "300000", reason_hash: "ab".repeat(32), status: "refunded", opened_at: now - 2_800, deadline: now - 100, financed: false, credit: "0", contest_hash: null, resolved_at: now - 2_000, resolved_by: "service" }] : []), { did: DID, service_id: "tab.demo.a", denom: "umec", seq: 3, amount: "300000", reason_hash: "ab".repeat(32), status: "open", opened_at: now - 800, deadline: now + 7_200, financed: false, credit: "0", contest_hash: null, resolved_at: null, resolved_by: null }] };
    case "dispute":
      return { dispute: { did: DID, service_id: "tab.demo.a", denom: "umec", seq: 3, amount: "300000", reason_hash: "ab".repeat(32), status: "open", opened_at: now - 800, deadline: now + 7_200, financed: false, credit: "0", contest_hash: null, resolved_at: null, resolved_by: null } };
    case "service_stats":
      return { service_id: args["service_id"], open_disputes: 1, lost_disputes: 2, upheld_disputes: 1, ...(v2 ? { split_disputes: 1 } : {}) };
    case "history":
      return { records: [] };
    default:
      return { error: `unknown request ${name}` };
  }
}

/** The services the registry lists; `ownLateTab` makes the late tab's person tab.demo.a's registry owner. */
const SERVICES = (v2: boolean, ownLateTab = false) => {
  const now = NOW();
  return [
    { service_id: "tab.demo.a", owner: COLLECTOR, owner_did: ownLateTab ? LATE_DID : didOf(COLLECTOR), operator: OPERATOR, collections: [{ denom: "umec", address: COLLECTOR }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated", registered_at: now - 90_000, paused: false },
    { service_id: "other.verify", owner: OPERATOR, owner_did: didOf(OPERATOR), operator: OPERATOR, collections: [{ denom: "umec", address: OPERATOR }], settlement_window_secs: 3_600, dispute_window_secs: 1_800, tier: "permissionless", registered_at: now - 50_000, paused: true },
    // The proof services the testnet run of contract version 2 registers: curated, run by the services key, described by no directory.
    ...(v2
      ? ["v2proof.own", "v2proof.peer-two", "v2proof.peer-three"].map((service_id) => ({
          service_id,
          owner: OPERATOR,
          owner_did: didOf(OPERATOR),
          operator: OPERATOR,
          collections: [{ denom: "umec", address: OPERATOR }],
          settlement_window_secs: 300,
          dispute_window_secs: 240,
          tier: "curated",
          registered_at: now - 3_600,
          paused: false,
        }))
      : []),
  ];
};

function registryAnswer(msg: Record<string, Record<string, unknown>>, v2: boolean, ownLateTab: boolean): unknown {
  const now = NOW();
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const services = SERVICES(v2, ownLateTab);
  const find = (id: unknown) => services.find((s) => s.service_id === id);
  switch (name) {
    case "config":
      return { curation: CURATION, timelock_secs: 120, max_settlement_window_secs: 86_400, tab_contracts: [BOOK, BOND, ROUNDS, VAULT], ...(v2 ? { min_timelock_secs: 60 } : {}) };
    case "services":
      return { services };
    case "service":
      return find(args["service_id"]) === undefined ? { error: `Generic error: no service ${String(args["service_id"])}` } : { service: find(args["service_id"]) };
    case "prices":
      return { service_id: args["service_id"], prices: [{ tool: "verify", denom: "umec", unit_price: "100000" }, { tool: "summarise", denom: "umec", unit_price: "300000" }] };
    case "price":
      return { service_id: args["service_id"], tool: args["tool"], denom: args["denom"], unit_price: args["tool"] === "summarise" ? "300000" : "100000" };
    case "billing": {
      const service = find(args["service_id"]) ?? null;
      return { service, collection: service?.collections[0]?.address ?? null, paused: service?.paused ?? false, prices: ((args["tools"] as string[] | undefined) ?? []).map((tool) => ({ tool, unit_price: tool === "summarise" ? "300000" : "100000" })) };
    }
    case "pending_changes":
      return {
        changes: [
          { id: 7, target: { service: { service_id: "tab.demo.a" } }, change: { set_prices: { prices: [{ tool: "verify", denom: "umec", unit_price: "120000" }] } }, proposer: COLLECTOR, queued_at: now - 30, eta: now + 90, expires_at: now + 90 + 7 * 86_400 },
          { id: 5, target: { service: { service_id: "tab.demo.a" } }, change: { set_windows: { settlement_window_secs: 600, dispute_window_secs: 300 } }, proposer: COLLECTOR, queued_at: now - 9 * 86_400, eta: now - 8 * 86_400, expires_at: now - 86_400 },
        ],
      };
    default:
      return { error: `unknown request ${name}` };
  }
}

/**
 * tab-bond: 5 MEC staked for tab.demo.a. With `leaving`, its owner asked for
 * 1 MEC back five minutes ago: under notice for ten more minutes, and on
 * tab-bond 0.4.0 still counting toward credit for one more minute of its
 * six-minute credit grace (0.3.0 has no grace and answers no `credit`).
 */
function bondAnswer(msg: Record<string, Record<string, unknown>>, v2: boolean, leaving: boolean): unknown {
  const now = NOW();
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const pending = leaving ? "100000000" : "0";
  const free = leaving ? "400000000" : "500000000";
  const creditEnds = leaving ? now + 60 : null;
  const credit = leaving && v2 ? "500000000" : free;
  switch (name) {
    case "config":
      return { registry: REGISTRY, curation: CURATION, notice_secs: 900, vault: null, ...(v2 ? { credit_grace_secs: 360 } : {}) };
    case "ledger":
      return {
        service_id: args["service_id"],
        positions: [{ denom: "umec", staked: "500000000", withdrawn: "0", taken: "0", pending, free, notice_ends: leaving ? now + 600 : null, ...(v2 ? { credit_ends: creditEnds } : {}) }],
      };
    case "free":
      return { service_id: args["service_id"], denom: args["denom"], free, ...(v2 ? { credit } : {}) };
    default:
      return { error: `unknown request ${name}` };
  }
}

/**
 * Tab Vault: one lender (the fake owner), one financed tab with tab.demo.a,
 * and a realised price history of three settlements. Shapes as the generated
 * vault types give them.
 */
function vaultAnswer(msg: Record<string, Record<string, unknown>>): unknown {
  const now = NOW();
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const params = { advance_bps: 8000, discount_bps: 150, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 };
  switch (name) {
    case "config":
      return { registry: REGISTRY, book: BOOK, bond: BOND, treasury: TREASURY, denom: "umec", params, pending_params: null };
    case "pool":
      return {
        denom: "umec",
        idle: "48430000",
        advanced: "1570000",
        clawback: "0",
        total_assets: "50040537",
        total_shares: "50000000",
        queued_shares: "0",
        queue_cash: "0",
        recovery_cash: "0",
        payable: "400000",
        income: "40537",
        losses: "0",
        share_price: "1.00081074",
      };
    case "token_info":
      return { name: "Tab Vault MEC", symbol: "tvMEC", decimals: 8, total_supply: "50000000" };
    case "price_history":
      return {
        points: [
          { index: 1, height: 5_930_100, at: now - 5_400, share_price: "1.00027", total_assets: "50013500", total_shares: "50000000" },
          { index: 2, height: 5_930_700, at: now - 3_600, share_price: "1.00054", total_assets: "50027000", total_shares: "50000000" },
          { index: 3, height: 5_931_400, at: now - 1_200, share_price: "1.00081074", total_assets: "50040537", total_shares: "50000000" },
        ],
      };
    case "positions":
      return {
        positions: [{ did: DID, service_id: "tab.demo.a", face: "2000000", principal: "1570000", discount: "30000", holdback: "400000", through_seq: 2, first_advanced_at: now - 600, last_advanced_at: now - 600, written_down: null }],
      };
    case "service":
      return { service_id: args["service_id"], advanced: "1570000", holdback: "400000", clawback: "0", payable: "400000", required_bond: "1652632" };
    case "write_downs":
      return { write_downs: [] };
    case "lender":
      return { address: args["address"], shares: "49999000", queued: "0", claimable: "0", value: "50038536", entries: [] };
    case "required_bond":
      return { service_id: args["service_id"], denom: args["denom"], required: "1652632" };
    default:
      return { error: `unknown request ${name}` };
  }
}

/** What round 2 has become through the messages the fake wallet signed. */
interface RoundTwo {
  status: string;
  splitVersion: number;
  lines: { index: number; address: string; did: string; amount: string; note_hash: string; state: "pending" }[];
  splitHash: string | null;
}

/** Applies one signed rounds message to round 2, as the contract would. */
function applyToRoundTwo(state: RoundTwo, msg: Record<string, Record<string, unknown>>): void {
  if (msg["propose_split"] !== undefined) {
    state.status = "drafting";
    state.splitVersion += 1;
    state.lines = [];
    state.splitHash = null;
  } else if (msg["append_lines"] !== undefined) {
    for (const line of (msg["append_lines"]["lines"] as { address: string; amount: string; note_hash: string }[]) ?? []) {
      state.lines.push({ index: state.lines.length, address: line.address, did: "1", amount: line.amount, note_hash: line.note_hash, state: "pending" });
    }
  } else if (msg["seal_split"] !== undefined) {
    state.status = "sealed";
    state.splitHash = splitHash(2, state.splitVersion, state.lines);
  }
}

const didOf = (address: string): string => ((meIdAnswer(address).body as { info?: { did?: string } }).info?.did ?? "0");
/** Round 3: approved and part paid, one line skipped (KYC) and one still pending. */
const ROUND_THREE_LINES = [
  { index: 0, address: PAYEE_A, did: didOf(PAYEE_A), amount: "100000000", note_hash: "11".repeat(32), state: "paid" },
  { index: 1, address: PAYEE_B, did: didOf(PAYEE_B), amount: "100000000", note_hash: "22".repeat(32), state: { skipped: { reason: "kyc" } } },
  { index: 2, address: COLLECTOR, did: didOf(COLLECTOR), amount: "90000000", note_hash: "33".repeat(32), state: "pending" },
];

/* ---- Merkle rounds: 4 is drafted here, 5 waits for approvals, 6 is paying by claims */

const merkleNote = (n: number): string => `Cleaned street ${(n % 40) + 1}`;
const merkleLine = (n: number, amount: string) => ({ address: merklePayee(n), did: String(MERKLE_DID_BASE + n), amount, note_hash: noteHash(merkleNote(n)) });
const built = (roundId: number, lines: Parameters<typeof buildMerkleTree>[0]["lines"], version: 1 | 2 = 1): MerkleTree => {
  const tree = buildMerkleTree({ roundId, splitVersion: 1, lines, version });
  if (!tree.ok) throw new Error(tree.error.message);
  return tree.value;
};
const memo = <T>(make: () => T): (() => T) => {
  let value: T | undefined;
  return () => (value ??= make());
};

/** Round 4's pool: 1,000 MEC. */
export const ROUND_FOUR_POOL = "100000000000";
/** The tree the AI drafts for round 4: 5,000 payees. */
const roundFourLines = () => Array.from({ length: 5_000 }, (_, n) => merkleLine(n, String(19_000_000 + (n % 7) * 10_000)));
const roundFourV1 = memo(() => built(4, roundFourLines()));
const roundFourV2 = memo(() => built(4, roundFourLines(), 2));
/** The tree the AI drafts for round 4 in `version` (1 unless the contract lists 2): 5,000 payees. */
export const roundFourTree = (version: 1 | 2 = 1): MerkleTree => (version === 2 ? roundFourV2() : roundFourV1());
/** Round 5's sealed tree: 300 payees of 0.01 MEC. */
export const roundFiveTree = memo(() => built(5, Array.from({ length: 300 }, (_, n) => merkleLine(n, "1000000"))));
/** A tree for round 5 whose first line pays twice as much: it rebuilds, but not to the sealed root. */
export const tamperedFiveTree = memo(() => built(5, Array.from({ length: 300 }, (_, n) => merkleLine(n, n === 0 ? "2000000" : "1000000"))));
/** Round 6's approved tree: 120 payees, PAYEE_A at line 8. */
export const ROUND_SIX_PAYEE_INDEX = 7;
export const roundSixTree = memo(() =>
  built(
    6,
    Array.from({ length: 120 }, (_, n) =>
      n === ROUND_SIX_PAYEE_INDEX ? { address: PAYEE_A, did: didOf(PAYEE_A), amount: "2500000", note_hash: noteHash("Carried water, 3 hours") } : merkleLine(n, "1000000"),
    ),
  ),
);

/** The AI service's Merkle-mode draft for round 4, as it would answer it, in the tree version asked for. */
export function merkleDraftAnswer(version: 1 | 2 = 1) {
  const tree = roundFourTree(version);
  const pool = BigInt(ROUND_FOUR_POOL);
  return {
    mode: "merkle",
    round_id: 4,
    split_version: 1,
    denom: "umec",
    pool: ROUND_FOUR_POOL,
    region: "ken",
    min_kyc: 1,
    plan: {
      address_column: "address",
      note: { kind: "column", column: "task" },
      groups: [
        { match: { kind: "equals", column: "role", value: "organiser" }, share_bps: 1000, weight: { kind: "equal" } },
        { match: { kind: "all" }, share_bps: 9000, weight: { kind: "column", column: "hours" } },
      ],
    },
    lines: tree.lines.map((line, n) => ({ index: n, leaf: n, row: n + 1, address: line.address, amount: line.amount, reason: merkleNote(n), note_hash: line.note_hash, me_id: { did: line.did, kyc_level: 2, region: "ken" } })),
    flagged: [
      { index: 5_000, row: 5_001, address: ABROAD, amount: "19000000", reason: "Cleaned street 1", flag: "wrong_region", message: "This ME ID is in Nigeria (nga), not the round's region ken." },
      { index: 5_001, row: 5_002, address: NO_ID, amount: "19000000", reason: "Cleaned street 2", flag: "no_me_id", message: "This address holds no ME ID." },
    ],
    allocated: tree.total.toString(),
    unallocated: (pool - tree.total).toString(),
    unmatched_records: 0,
    records_hash: sha256Hex("records"),
    draft_hash: sha256Hex("merkle draft"),
    split_hash: tree.splitHashHex,
    tree: treeDocument(tree),
    draft: {},
    messages: {},
    model: { requested: "claude-opus-5-5", served_by: "claude-opus-5-5", fallback: false },
    warnings: ["2 line(s) were kept out of the tree; their shares stay unallocated and return to the refund address at close."],
  };
}

/** What the Merkle rounds have become through the messages the fake wallet signed and the trees published. */
interface MerkleWorld {
  four: { status: string; splitVersion: number; draftHash: string | null; root: string | null; lineCount: number; total: string; splitHash: string | null; treeVersion?: number | null };
  /** The tree versions the rounds contract's config lists: absent (tab-rounds 0.3.0) unless a test asks for 0.4.0's. */
  treeVersions?: readonly number[];
  fourStored: boolean;
  fourPosts: number;
  fiveStored: boolean;
  fiveApprovals: { address: string; did: string; approved_at: number; split_version: number }[];
  sixClaimed: Set<number>;
}

function applyToMerkle(world: MerkleWorld, msg: Record<string, Record<string, unknown>>, signer: string): void {
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const id = Number(args["round_id"]);
  if (id === 4 && name === "propose_split") {
    world.four = { status: "drafting", splitVersion: world.four.splitVersion + 1, draftHash: String(args["draft_hash"]), root: null, lineCount: 0, total: "0", splitHash: null };
  } else if (id === 4 && name === "seal_tree") {
    const root = String(args["root"]);
    const lineCount = Number(args["line_count"]);
    const total = String(args["total"]);
    // As tab-rounds 0.4.0 seals it: the version named (1 when absent), its split hash in that version.
    const version = args["tree_version"] === 2 ? 2 : 1;
    const splitHash = treeSplitHashHex(4n, BigInt(world.four.splitVersion), root, lineCount, BigInt(total), version);
    world.four = { ...world.four, status: "sealed", root, lineCount, total, splitHash, treeVersion: version };
  } else if (id === 5 && name === "approve_split") {
    world.fiveApprovals.push({ address: signer, did: didOf(signer), approved_at: NOW(), split_version: 1 });
  } else if (id === 6 && name === "claim") {
    for (const item of (args["claims"] as { index: number }[]) ?? []) world.sixClaimed.add(item.index);
  }
}

/** Rounds 4, 5 and 6 as the contract's `round` query answers them. */
function merkleRounds(world: MerkleWorld, now: number) {
  const approvers = [
    { address: OWNER, did: DID },
    { address: APPROVER_B, did: didOf(APPROVER_B) },
    { address: APPROVER_C, did: didOf(APPROVER_C) },
  ];
  const base = { creator: OWNER, creator_did: DID, region: "ken", min_kyc: 1, denom: "umec", approvers, quorum: 2, approve_by: now + 86_400, pay_by: now + 3 * 86_400, refund_to: OWNER, purpose_hash: "cd".repeat(32), created_at: now - 3_000, records_hash: null, refunded: "0", cursor: 0, mode: "merkle" };
  const five = roundFiveTree();
  const six = roundSixTree();
  const sixPaid = [...world.sixClaimed].reduce((sum, index) => sum + BigInt(six.lines[index]?.amount ?? "0"), 0n);
  const four = world.four;
  return [
    {
      ...base,
      id: 4,
      title: "Every street, December",
      status: four.status,
      pool: ROUND_FOUR_POOL,
      total: four.total,
      paid: "0",
      skipped: "0",
      line_count: four.lineCount,
      processed: 0,
      approvals: 0,
      split_version: four.splitVersion,
      split_hash: four.splitHash,
      root: four.root,
      draft_hash: four.draftHash,
      // tab-rounds 0.4.0 serves a round's tree version; 0.3.0 has no such field.
      ...(world.treeVersions === undefined ? {} : { tree_version: four.treeVersion ?? null, return_rule: "pro_rata", funders: 1 }),
    },
    {
      ...base,
      id: 5,
      title: "Riverside planting, November",
      status: "sealed",
      pool: "400000000",
      total: five.total.toString(),
      paid: "0",
      skipped: "0",
      line_count: five.lineCount,
      processed: 0,
      approvals: world.fiveApprovals.length,
      split_version: 1,
      split_hash: five.splitHashHex,
      root: five.rootHex,
      draft_hash: "ab".repeat(32),
    },
    {
      ...base,
      id: 6,
      title: "Water carriers, October",
      status: "approved",
      approve_by: now - 100,
      pool: "130000000",
      total: six.total.toString(),
      paid: sixPaid.toString(),
      skipped: "0",
      line_count: six.lineCount,
      processed: world.sixClaimed.size,
      approvals: 2,
      split_version: 1,
      split_hash: six.splitHashHex,
      root: six.rootHex,
      draft_hash: "ab".repeat(32),
    },
  ];
}

/** The events a transaction emits, from the message the fake wallet last signed. */
function eventsFor(msg: Record<string, Record<string, unknown>> | undefined): { type: string; attributes: { key: string; value: string }[] }[] {
  const claiming = msg?.["claim"];
  if (claiming !== undefined) {
    const claims = (claiming["claims"] as { index: number; address: string; amount: string }[]) ?? [];
    return [
      { type: "wasm-tab_round_claimed", attributes: [{ key: "round_id", value: String(claiming["round_id"]) }, { key: "paid_count", value: String(claims.length) }] },
      ...claims.map((item) => ({ type: "wasm-tab_line_paid", attributes: [{ key: "index", value: String(item.index) }, { key: "address", value: item.address }, { key: "amount", value: item.amount }] })),
    ];
  }
  if (msg?.["create_round"]?.["mode"] === "merkle") return [{ type: "wasm-tab_round_created", attributes: [{ key: "round_id", value: "4" }] }];
  const paying = msg?.["pay_lines"];
  if (paying !== undefined) {
    const indices = (paying["indices"] as number[]) ?? [];
    return [
      { type: "wasm-tab_round_paid", attributes: [{ key: "round_id", value: String(paying["round_id"]) }] },
      ...indices.flatMap((index) => {
        const line = ROUND_THREE_LINES[index];
        return line === undefined ? [] : [{ type: "wasm-tab_line_paid", attributes: [{ key: "index", value: String(index) }, { key: "address", value: line.address }, { key: "amount", value: line.amount }] }];
      }),
    ];
  }
  return [{ type: "wasm-tab_round_created", attributes: [{ key: "round_id", value: "2" }] }];
}

/** Round 2's contributors in the version 2 world: its creator's pool, then one funder's addition. */
export const ROUND_TWO_CONTRIBUTIONS = [
  { funder: OWNER, amount: "80000000" },
  { funder: APPROVER_B, amount: "20000000" },
];
/**
 * Round 7 (version 2 world only): a closed pro rata round that paid 1.5 MEC
 * of its 2 MEC and returned the rest to its three contributors, as tab-rounds
 * 0.4.0 does at close.
 */
export const ROUND_SEVEN_CONTRIBUTIONS = [
  { funder: OWNER, amount: "100000000", returned: "25000000", returned_to: OWNER },
  { funder: APPROVER_B, amount: "60000000", returned: "15000000", returned_to: APPROVER_B },
  { funder: APPROVER_C, amount: "40000000", returned: "10000000", returned_to: APPROVER_C },
];

function roundsAnswer(msg: Record<string, Record<string, unknown>>, two: RoundTwo, merkle: MerkleWorld, v2: boolean): unknown {
  const now = NOW();
  const [name, args] = Object.entries(msg)[0] ?? ["", {}];
  const approvers = [
    { address: OWNER, did: DID },
    { address: APPROVER_B, did: "2612129581095" },
    { address: APPROVER_C, did: "2612129581096" },
  ];
  const base = { creator: OWNER, creator_did: DID, region: "ken", min_kyc: 1, denom: "umec", approvers, quorum: 2, approve_by: now + 86_400, pay_by: now + 3 * 86_400, refund_to: OWNER, purpose_hash: "cd".repeat(32), created_at: now - 3_000, records_hash: null, draft_hash: null, refunded: "0" };
  const rounds = [
    { ...base, id: 1, title: "Community helpers, December", status: "sealed", pool: "300000000", total: "290000000", paid: "0", skipped: "0", line_count: 3, cursor: 0, processed: 0, approvals: 1, split_version: 1, split_hash: "ef".repeat(32) },
    { ...base, id: 3, title: "Market clean-up, November", status: "approved", approve_by: now - 100, pool: "300000000", total: "290000000", paid: "100000000", skipped: "100000000", line_count: 3, cursor: 2, processed: 2, approvals: 2, split_version: 1, split_hash: "ab".repeat(32) },
    {
      ...base,
      id: 2,
      title: "Helpers' thank-you round",
      status: two.status,
      pool: "100000000",
      total: two.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n).toString(),
      paid: "0",
      skipped: "0",
      line_count: two.lines.length,
      cursor: 0,
      processed: 0,
      approvals: 0,
      split_version: two.splitVersion,
      split_hash: two.splitHash,
      // Created on tab-rounds 0.4.0, so it returns pro rata; 0.3.0 has no such fields and returns to refund_to.
      ...(v2 ? { return_rule: "pro_rata", funders: ROUND_TWO_CONTRIBUTIONS.length, tree_version: null } : {}),
    },
    ...merkleRounds(merkle, now),
    ...(v2
      ? [
          {
            ...base,
            id: 7,
            title: "Library volunteers, September",
            status: "closed",
            approve_by: now - 9 * 86_400,
            pay_by: now - 7 * 86_400,
            pool: "200000000",
            total: "150000000",
            paid: "150000000",
            skipped: "0",
            refunded: "50000000",
            line_count: 2,
            cursor: 2,
            processed: 2,
            approvals: 2,
            split_version: 1,
            split_hash: "77".repeat(32),
            return_rule: "pro_rata",
            funders: ROUND_SEVEN_CONTRIBUTIONS.length,
            tree_version: null,
          },
        ]
      : []),
  ];
  const contributionsOf = (roundId: number) => (!v2 ? undefined : roundId === 2 ? ROUND_TWO_CONTRIBUTIONS : roundId === 7 ? ROUND_SEVEN_CONTRIBUTIONS : roundId === 4 && merkle.four.status !== "open" ? [{ funder: OWNER, amount: ROUND_FOUR_POOL }] : undefined);
  const id = Number(args["round_id"]);
  switch (name) {
    case "config":
      return merkle.treeVersions === undefined ? { max_chunk: 100 } : { max_chunk: 100, tree_versions: merkle.treeVersions, max_funders: 50 };
    case "rounds":
      return { rounds };
    case "round": {
      const found = rounds.find((r) => r.id === id);
      if (found === undefined) return { error: `Generic error: round ${id} does not exist` };
      // tab-rounds 0.4.0 lists a pro rata round's contributions beside it.
      const contributions = contributionsOf(id);
      return contributions === undefined ? { round: found } : { round: found, contributions };
    }
    case "lines":
      return {
        round_id: id,
        split_version: id === 2 ? two.splitVersion : 1,
        lines:
          id === 3
            ? ROUND_THREE_LINES
            : id === 7
            ? [
                { index: 0, address: PAYEE_A, did: didOf(PAYEE_A), amount: "100000000", note_hash: "11".repeat(32), state: "paid" },
                { index: 1, address: PAYEE_B, did: didOf(PAYEE_B), amount: "50000000", note_hash: "22".repeat(32), state: "paid" },
              ]
            : id === 1
            ? [
                { index: 0, address: PAYEE_A, did: "1", amount: "100000000", note_hash: "11".repeat(32), state: "pending" },
                { index: 1, address: PAYEE_B, did: "2", amount: "100000000", note_hash: "22".repeat(32), state: "pending" },
                { index: 2, address: COLLECTOR, did: "3", amount: "90000000", note_hash: "33".repeat(32), state: "pending" },
              ]
            : two.lines,
      };
    case "claim_state":
      return { round_id: id, index: args["index"], state: id === 6 && merkle.sixClaimed.has(Number(args["index"])) ? "paid" : "pending" };
    case "claims":
      return { round_id: id, split_version: 1, claims: id === 6 ? [...merkle.sixClaimed].sort((a, b) => a - b).map((index) => ({ index, state: "paid" })) : [] };
    case "approvals":
      return {
        round_id: id,
        split_version: 1,
        approvals:
          id === 5
            ? merkle.fiveApprovals
            : id === 7
              ? [
                  { address: OWNER, did: DID, approved_at: now - 10 * 86_400, split_version: 1 },
                  { address: APPROVER_B, did: "2612129581095", approved_at: now - 10 * 86_400, split_version: 1 },
                ]
              : id === 6
              ? [
                  { address: OWNER, did: DID, approved_at: now - 400, split_version: 1 },
                  { address: APPROVER_B, did: didOf(APPROVER_B), approved_at: now - 300, split_version: 1 },
                ]
              : id === 1
            ? [{ address: APPROVER_B, did: "2612129581095", approved_at: now - 100, split_version: 1 }]
            : id === 3
              ? [
                  { address: APPROVER_B, did: "2612129581095", approved_at: now - 300, split_version: 1 },
                  { address: APPROVER_C, did: "2612129581096", approved_at: now - 200, split_version: 1 },
                ]
              : [],
      };
    default:
      return { error: `unknown request ${name}` };
  }
}

/** The AI draft for round 2, as the AI service would answer it. */
export function draftAnswer() {
  const lines = [
    { index: 0, address: PAYEE_A, amount: "50000000", model_amount: "50000000", reason: "Cleaned the market, 4 hours" },
    { index: 1, address: PAYEE_B, amount: "40000000", model_amount: "40000000", reason: "Carried water, 3 hours" },
  ].map((line) => ({ ...line, note_hash: noteHash(line.reason), me_id: { did: "1", kyc_level: 2, region: "ken" } }));
  return {
    round_id: 2,
    split_version: 1,
    denom: "umec",
    pool: "100000000",
    region: "ken",
    min_kyc: 1,
    records_hash: sha256Hex("csv"),
    draft_hash: sha256Hex("draft"),
    split_hash: splitHash(2, 1, lines),
    lines,
    flagged: [{ index: 2, address: ABROAD, amount: "10000000", reason: "Organised the day", flag: "wrong_region", message: "This ME ID is in Nigeria (nga), not the round's region ken." }],
    model_total: "100000000",
    adjustment: "none",
    allocated: "90000000",
    unallocated: "10000000",
    draft: {},
    messages: {},
    model: { requested: "claude-opus-5-5", served_by: "claude-opus-5-5", fallback: false },
    warnings: [],
  };
}

export interface WorldOptions {
  /** One charge of the agent was disputed and refunded. */
  readonly refunded?: boolean;
  /** The address the fake wallet holds. */
  readonly address?: string;
  /** Leave the wallet out, as in a browser with none. */
  readonly noWallet?: boolean;
  /** Answer the latest block as three minutes old and never moving (past the app's two-minute pause). */
  readonly halted?: boolean;
  /** The fake indexer: healthy and 2 blocks behind (the default), far behind, or absent. */
  readonly indexer?: "healthy" | "behind" | "unset";
  /** The AI service's summary: one that passes every check (the default), one stating a figure the explanation does not, or none. */
  readonly aiSummary?: "good" | "bad" | "off";
  /** Inject only the wallet and let every chain read reach the real testnet, to look at the live deployment. Never sign in this mode. */
  readonly live?: boolean;
  /** What the fake indexer publishes for Merkle round 5: its sealed tree (the default), a tampered one, or none. */
  readonly merkleTree?: "good" | "tampered" | "missing";
  /** Round 4 starts sealed with its tree published, as it is after the draft journey. */
  readonly roundFourSealed?: boolean;
  /**
   * The contracts' version: 2 (the default; tab-book 0.6.0, tab-bond 0.4.0, tab-registry 0.3.0 and tab-rounds 0.4.0,
   * whose config lists tree versions 1 and 2) or 1 (0.5.0, 0.3.0, 0.2.0 and 0.3.0, the code mainnet runs until its upgrade).
   */
  readonly versions?: "v1" | "v2";
  /** The owner's agents are frozen. */
  readonly frozen?: boolean;
  /** The owner lost a dispute a minute ago (version 2 keeps the moment). */
  readonly lostDispute?: boolean;
  /** tab.demo.a's owner asked for part of its Bond back five minutes ago. */
  readonly bondLeaving?: boolean;
  /** The person of the late tab with tab.demo.a is the service's registry owner (its `owner_did`). */
  readonly ownLateTab?: boolean;
  /** Told what the fake wallet was asked to sign, before it answers; it refuses when this throws. */
  readonly onSigned?: (contract: string, msg: Record<string, unknown>, funds: readonly { denom: string; amount: string }[]) => void;
}

/** What a test can ask the fake world after the page acted. */
export interface WorldHandle {
  /** How many times round 4's tree was posted to the indexer, and the last document posted. */
  treePosts(): number;
  postedTree(): unknown;
  /** Every request the fake wallet signed, across page loads. */
  signed(): { contractAddress: string; msg: Record<string, unknown> }[];
  /** Every body the page posted to the AI draft route. */
  draftRequests(): Record<string, unknown>[];
}

/** The summary the fake AI service writes when it behaves. */
export const GOOD_SUMMARY = "This pays every service what is due on your tabs and nothing more.";

/** The fake indexer's own answers for the reads the app makes of it. */
export const INDEXER_PAYOUT_HASH = "C0FFEE".padEnd(64, "0");
/** The claim that paid a round 6 leaf, as the indexer and the node's transaction search both name it. */
export const CLAIM_TX_HASH = "C1A1".padEnd(64, "0");
/** What the node's transaction search names for round 3: its payout and its skip. */
export const NODE_PAYOUT_HASH = "B0B0".padEnd(64, "0");
export const SKIP_TX_HASH = "5C1F".padEnd(64, "0");

/** The fake indexer's receipts for an address, newest round first: round 6's leaf (a Merkle round), then rounds 3 and 1. */
function indexerReceipts(address: string, merkle: MerkleWorld): unknown[] {
  const now = NOW();
  const out: unknown[] = [];
  const six = roundSixTree();
  const leaf = six.lines.findIndex((line) => line.address === address);
  if (leaf >= 0) {
    const paid = merkle.sixClaimed.has(leaf);
    out.push({ roundId: 6, title: "Water carriers, October", mode: "merkle", status: "approved", denom: "umec", payBy: now + 3 * 86_400, splitVersion: 1, index: leaf, amount: six.lines[leaf]?.amount, state: paid ? "paid" : "pending", skipReason: null, skipCount: 0, provenance: paid ? { height: 5_820_001, txHash: CLAIM_TX_HASH } : null });
  }
  for (const line of ROUND_THREE_LINES.filter((l) => l.address === address)) {
    const skipped = typeof line.state === "object";
    out.push({
      roundId: 3,
      title: "Market clean-up, November",
      mode: "lines",
      status: "approved",
      denom: "umec",
      payBy: now + 3 * 86_400,
      splitVersion: 1,
      index: line.index,
      amount: line.amount,
      state: skipped ? "skipped" : line.state,
      skipReason: skipped ? "kyc" : null,
      skipCount: skipped ? 1 : 0,
      provenance: line.state === "pending" ? null : { height: 5_819_000, txHash: skipped ? SKIP_TX_HASH : INDEXER_PAYOUT_HASH },
    });
  }
  const roundOne = [PAYEE_A, PAYEE_B, COLLECTOR].indexOf(address);
  if (roundOne >= 0) {
    out.push({ roundId: 1, title: "Community helpers, December", mode: "lines", status: "sealed", denom: "umec", payBy: now + 3 * 86_400, splitVersion: 1, index: roundOne, amount: roundOne === 2 ? "90000000" : "100000000", state: "pending", skipReason: null, skipCount: 0, provenance: null });
  }
  return out;
}

/** The node's `tx_search` answer for the line outcomes that name an address: round 6's claim once made, and round 3's payout or skip. */
function lineOutcomeTxs(kind: "paid" | "skipped", address: string, merkle: MerkleWorld): unknown[] {
  const event = (roundId: number, index: number, amount: string, extra: Record<string, string> = {}) => ({
    type: `wasm-tab_line_${kind}`,
    attributes: Object.entries({ _contract_address: ROUNDS, round_id: String(roundId), index: String(index), address, amount, ...extra }).map(([key, value]) => ({ key, value, index: true })),
  });
  const txs: unknown[] = [];
  const six = roundSixTree();
  const leaf = six.lines.findIndex((line) => line.address === address);
  if (kind === "paid" && leaf >= 0 && merkle.sixClaimed.has(leaf)) {
    txs.push({ hash: CLAIM_TX_HASH, height: "5820001", tx_result: { code: 0, events: [{ type: "wasm-tab_round_claimed", attributes: [{ key: "round_id", value: "6" }] }, event(6, leaf, six.lines[leaf]?.amount ?? "0")] } });
  }
  for (const line of ROUND_THREE_LINES.filter((l) => l.address === address)) {
    if (kind === "paid" && line.state === "paid") txs.push({ hash: NODE_PAYOUT_HASH, height: "5819000", tx_result: { code: 0, events: [event(3, line.index, line.amount)] } });
    if (kind === "skipped" && typeof line.state === "object") txs.push({ hash: SKIP_TX_HASH, height: "5819000", tx_result: { code: 0, events: [event(3, line.index, line.amount, { reason: "kyc" })] } });
  }
  return txs;
}

/** Installs the fake wallet and the fake chain on `page`. */
export async function installWorld(page: Page, options: WorldOptions = {}): Promise<WorldHandle> {
  const agent = await agentKey();
  const v2 = options.versions !== "v1";
  const versions = WORLD_VERSIONS[v2 ? "v2" : "v1"];
  const two: RoundTwo = { status: "open", splitVersion: 0, lines: [], splitHash: null };
  const sealedFour = roundFourTree();
  const merkle: MerkleWorld = {
    four:
      options.roundFourSealed === true
        ? { status: "sealed", splitVersion: 1, draftHash: sha256Hex("merkle draft"), root: sealedFour.rootHex, lineCount: sealedFour.lineCount, total: sealedFour.total.toString(), splitHash: sealedFour.splitHashHex }
        : { status: "open", splitVersion: 0, draftHash: null, root: null, lineCount: 0, total: "0", splitHash: null },
    fourStored: options.roundFourSealed === true,
    fourPosts: 0,
    fiveStored: false,
    fiveApprovals: [],
    sixClaimed: new Set(),
    ...(v2 ? { treeVersions: [1, 2] } : {}),
  };
  let postedTree: unknown;
  const signed: { contractAddress: string; msg: Record<string, unknown> }[] = [];
  const drafts: Record<string, unknown>[] = [];
  const handle: WorldHandle = { treePosts: () => merkle.fourPosts, postedTree: () => postedTree, signed: () => [...signed], draftRequests: () => [...drafts] };
  let lastSigned: Record<string, Record<string, unknown>> | undefined;
  if (options.noWallet !== true) {
    // The fake wallet tells the fake chain what it signed, so state moves as it would on chain.
    await page.exposeBinding("__tabSigned", (_source, request: string) => {
      const parsed = JSON.parse(request) as { contractAddress: string; msg: string; funds?: { denom: string; amount: string }[] };
      const msg = JSON.parse(parsed.msg) as Record<string, Record<string, unknown>>;
      options.onSigned?.(parsed.contractAddress, msg, parsed.funds ?? []);
      lastSigned = msg;
      signed.push({ contractAddress: parsed.contractAddress, msg });
      if (parsed.contractAddress !== ROUNDS) return;
      const roundId = Number(Object.values(msg)[0]?.["round_id"]);
      if (roundId === 4 || roundId === 5 || roundId === 6) applyToMerkle(merkle, msg, options.address ?? OWNER);
      else applyToRoundTwo(two, msg);
    });
    // A string, not a function: a function is serialised with whatever helpers the
    // TypeScript runner wrapped it in, which do not exist in the page.
    await page.addInitScript(`(() => {
      const address = ${JSON.stringify(options.address ?? OWNER)};
      const requests = [];
      window.__tabRequests = requests;
      async function digest(text) {
        const data = new Uint8Array([...text].map((c) => c.charCodeAt(0) & 255));
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
        return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
      }
      window.meWallet = {
        connect: async () => ({ status: "success", addressList: [address] }),
        requestTransaction: async (request) => {
          requests.push(request);
          await window.__tabSigned(request);
          return { txHash: await digest(request + requests.length) };
        },
      };
    })();`);
  }
  let height = 5_820_000;
  if (options.live === true) return handle;
  // Mainnet is never reached from a test. The page reads it through the app's own proxy, whose server would
  // forward to the real node, so every proxy call (and any direct call to the node) is refused here; a test that
  // shows Mainnet answers it with `fakeMainnet` in `mepass-bridge.ts`, whose routes, added later, are tried first.
  await page.route("**/api/chain/mainnet/**", (route) => route.abort("blockedbyclient"));
  await page.route(
    (url) => url.href.startsWith(ME_MAINNET.restUrl) || url.href.startsWith(ME_MAINNET.rpcUrl),
    (route) => route.abort("blockedbyclient"),
  );
  // RPC answers only tx_search (the contract-event searches); the wallet signs without RPC.
  await page.route(
    (url) => url.href.startsWith(RPC),
    (route) => {
      const request = JSON.parse(route.request().postData() ?? "{}") as { method?: string; params?: { query?: string } };
      if (request.method !== "tx_search") return route.abort();
      // The open dispute on delivery 3 of tab.demo.a, as the node returns it: plain-text attributes.
      const dispute = {
        hash: "D1".repeat(32),
        height: "5819990",
        tx_result: {
          code: 0,
          events: [
            {
              type: "wasm-tab_dispute_opened",
              attributes: [
                { key: "_contract_address", value: BOOK, index: true },
                { key: "did", value: DID, index: true },
                { key: "service_id", value: "tab.demo.a", index: true },
                { key: "denom", value: "umec", index: true },
                { key: "seq", value: "3", index: true },
              ],
            },
          ],
        },
      };
      const outcome = /^wasm-tab_line_(paid|skipped)\.address='(me1[0-9a-z]+)'$/.exec(request.params?.query ?? "");
      const plain = (type: string, attributes: Record<string, string>) => ({ type, attributes: Object.entries({ _contract_address: BOOK, ...attributes }).map(([key, value]) => ({ key, value, index: true })) });
      // tab-book 0.6.0 says each refund that lowered an agent's spending; 0.5.0 has no such event.
      const refundedFor = /^wasm-tab_dispute_refunded\.agent='(me1[0-9a-z]+)'$/.exec(request.params?.query ?? "")?.[1];
      const refundTxs =
        refundedFor === agent.address && v2 && options.refunded === true
          ? [{ hash: "D2".repeat(32), height: "5819900", tx_result: { code: 0, events: [plain("wasm-tab_dispute_refunded", { did: DID, service_id: "tab.demo.a", denom: "umec", seq: "2", agent: agent.address, amount: "300000" })] } }]
          : [];
      // The late payer's tab with tab.demo.a was marked overdue, as the node's search finds it.
      const marked =
        request.params?.query === "wasm-tab_delinquent_marked.service_id='tab.demo.a'"
          ? [{ hash: "DE".repeat(32), height: "5800000", tx_result: { code: 0, events: [plain("wasm-tab_delinquent_marked", { did: LATE_DID, service_id: "tab.demo.a", denom: "umec", seq: "2" })] } }]
          : [];
      const txs =
        request.params?.query === "wasm-tab_dispute_opened.service_id='tab.demo.a'"
          ? [dispute]
          : outcome !== null
            ? lineOutcomeTxs(outcome[1] as "paid" | "skipped", outcome[2] ?? "", merkle)
            : refundedFor !== undefined
              ? refundTxs
              : marked;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { txs, total_count: String(txs.length) } }) });
    },
  );
  await page.route(`${REST}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/cosmos/base/tendermint/v1beta1/blocks/latest") {
      if (options.halted !== true) height += 1;
      const time = new Date(Date.now() - (options.halted === true ? 180_000 : 2_000)).toISOString();
      return json(200, { sdk_block: { header: { height: String(height), time } } });
    }
    if (path === "/metaearth/did/did") {
      const answer = meIdAnswer(url.searchParams.get("address") ?? "");
      return json(answer.status, answer.body);
    }
    // A contract's cw2 record: the one raw read the app makes, to tell each contract's version.
    const raw = /^\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/raw\/(.+)$/.exec(path);
    if (raw !== null) {
      const name = raw[1] === BOOK ? "tab-book" : raw[1] === BOND ? "tab-bond" : raw[1] === REGISTRY ? "tab-registry" : raw[1] === ROUNDS ? "tab-rounds" : raw[1] === VAULT ? "tab-vault" : raw[1] === PROBE ? "tab-probe" : undefined;
      if (name === undefined) return json(500, { code: 5, message: "no such contract", details: [] });
      return json(200, decodeURIComponent(raw[2] ?? "") === "Y29udHJhY3RfaW5mbw==" ? cw2Answer(name, versions[name]) : { data: null });
    }
    const smart = /^\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/smart\/(.+)$/.exec(path);
    if (smart !== null) {
      const query = JSON.parse(Buffer.from((smart[2] ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")) as Record<string, Record<string, unknown>>;
      const target = smart[1];
      const answer =
        target === BOOK
          ? bookAnswer(query, agent, options.refunded === true, options.noWallet === true ? (EXAMPLE ?? OWNER) : OWNER, { v2, frozen: options.frozen === true, lostDispute: options.lostDispute === true })
          : target === REGISTRY
            ? registryAnswer(query, v2, options.ownLateTab === true)
            : target === BOND
              ? bondAnswer(query, v2, options.bondLeaving === true)
              : target === ROUNDS
                ? roundsAnswer(query, two, merkle, v2)
                : target === VAULT
                  ? vaultAnswer(query)
                  : { error: "no such contract" };
      const refused = (answer as { error?: string }).error;
      if (refused !== undefined) return json(500, { code: 2, message: `codespace wasm code 9: query wasm contract failed: ${refused}`, details: [] });
      return json(200, { data: answer });
    }
    if (path === "/cosmos/tx/v1beta1/txs") {
      const events = url.searchParams.getAll("events").join(" ");
      // As the real node: REST refuses an event type with a hyphen, so contract events need RPC tx_search.
      if (/(^|\s)[a-z0-9_]+-[a-z0-9_-]*\./i.test(events)) return json(400, { code: 3, message: `invalid event; event ${events} should be of the format: {eventType}.{eventAttribute}={value}`, details: [] });
      if (events.includes("tx.hash")) return json(200, { total: "1", tx_responses: [{}] });
      return json(200, { total: "0", tx_responses: [] });
    }
    const tx = /^\/cosmos\/tx\/v1beta1\/txs\/([0-9A-F]{64})$/.exec(path);
    if (tx !== null) {
      return json(200, {
        tx_response: { txhash: tx[1], height: String(height), code: 0, raw_log: "", gas_used: "180000", timestamp: new Date().toISOString(), events: eventsFor(lastSigned) },
        tx: { auth_info: { fee: { granter: "" } } },
      });
    }
    if (path.startsWith("/cosmos/feegrant/v1beta1/allowances/")) return json(200, { allowances: [], pagination: { next_key: null, total: "0" } });
    // Delegated settlement: the owner has let the approver's address settle on tab-book, as testnet answers it.
    const granterOf = /^\/cosmos\/authz\/v1beta1\/grants\/granter\/(me1[0-9a-z]+)$/.exec(path);
    if (granterOf !== null) {
      const grants =
        granterOf[1] === OWNER
          ? [
              {
                granter: OWNER,
                grantee: APPROVER_B,
                authorization: {
                  "@type": "/cosmwasm.wasm.v1.ContractExecutionAuthorization",
                  grants: [
                    {
                      contract: BOOK,
                      limit: { "@type": "/cosmwasm.wasm.v1.MaxFundsLimit", amounts: [{ denom: "umec", amount: "2500000" }] },
                      filter: { "@type": "/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", keys: ["settle_own", "settle_batch_own"] },
                    },
                  ],
                },
                expiration: "2027-01-31T10:00:00Z",
              },
            ]
          : [];
      return json(200, { grants, pagination: { next_key: null, total: String(grants.length) } });
    }
    return json(404, { code: 5, message: "not found" });
  });
  const indexerMode = options.indexer ?? "healthy";
  await page.route("**/api/indexer/testnet/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/indexer/testnet", "");
    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (indexerMode === "unset") return json(503, { error: { category: "UNAVAILABLE", code: "INDEXER_NOT_CONFIGURED", message: "no indexer" } });
    const lag = indexerMode === "behind" ? 50 : 2;
    const index = { lastHeight: height - lag, head: height, lagBlocks: lag };
    if (path === "/health") return json(200, { status: "ok", index });
    if (path === "/disputes") {
      const now = NOW();
      return json(200, {
        index,
        disputes: [{ did: DID, serviceId: url.searchParams.get("serviceId"), denom: "umec", seq: 3, amount: "300000", reasonHash: "ab".repeat(32), contestHash: null, status: "open", deadline: now + 7_200, openedAt: now - 800, resolvedBy: null, resolvedAt: null }],
      });
    }
    const payouts = /^\/rounds\/(\d+)\/payouts$/.exec(path);
    if (payouts !== null) {
      const paid = payouts[1] === "3" ? ROUND_THREE_LINES.filter((line) => line.state === "paid") : [];
      return json(200, { index, payouts: paid.map((line) => ({ index: line.index, address: line.address, amount: line.amount, provenance: { txHash: INDEXER_PAYOUT_HASH } })) });
    }
    if (path === "/payments") return json(200, { index, from: url.searchParams.get("from"), to: url.searchParams.get("to"), paidBefore: false, first: null, payments: [] });
    // A service's overdue tabs: the late payer's with tab.demo.a.
    if (path === "/tabs") {
      const overdue = url.searchParams.get("serviceId") === "tab.demo.a" && url.searchParams.get("delinquent") === "true";
      return json(200, { index, tabs: overdue ? [{ did: LATE_DID, serviceId: "tab.demo.a", denom: "umec", openAmount: "1500000", delinquent: { seq: 2 }, covered: v2 ? "0" : undefined }] : [] });
    }
    const payee = /^\/payees\/(me1[0-9a-z]+)\/receipts$/.exec(path);
    if (payee !== null) return json(200, { index, address: payee[1], receipts: indexerReceipts(payee[1] ?? "", merkle), nextCursor: null });
    // Merkle trees: round 4's is published by the page (the first try finds the seal not indexed yet), 5's per the
    // options, 6's always; a payee's leaf of round 6 with its proof and state.
    const treeOf = /^\/rounds\/(\d+)\/tree$/.exec(path);
    if (treeOf !== null && route.request().method() === "POST") {
      if (treeOf[1] === "5") {
        const posted = JSON.parse(route.request().postData() ?? "null") as { root?: unknown } | null;
        if (posted?.root !== roundFiveTree().rootHex) return json(409, { error: { category: "CONFLICT", code: "TREE_MISMATCH", message: "the tree does not rebuild to round 5's sealed root" } });
        const already = merkle.fiveStored;
        merkle.fiveStored = true;
        return json(already ? 200 : 201, { stored: !already, round_id: 5, split_version: 1, root: posted.root, line_count: 300 });
      }
      if (treeOf[1] !== "4") return json(409, { error: { category: "CONFLICT", code: "ROUND_NOT_MERKLE", message: "only rounds 4 and 5 take a tree here" } });
      merkle.fourPosts += 1;
      postedTree = JSON.parse(route.request().postData() ?? "null") as unknown;
      if (merkle.fourPosts === 1 || merkle.four.status !== "sealed") return json(409, { error: { category: "CONFLICT", code: "ROUND_NOT_SEALED", message: "round 4 has no sealed tree in the index yet", retryable: true } });
      if ((postedTree as { root?: unknown } | null)?.root !== merkle.four.root) return json(409, { error: { category: "CONFLICT", code: "TREE_MISMATCH", message: "the tree does not rebuild to round 4's sealed root" } });
      const already = merkle.fourStored;
      merkle.fourStored = true;
      return json(already ? 200 : 201, { stored: !already, round_id: 4, split_version: merkle.four.splitVersion, root: merkle.four.root, line_count: merkle.four.lineCount });
    }
    if (treeOf !== null) {
      const notFound = () => json(404, { error: { category: "NOT_FOUND", code: "TREE_NOT_FOUND", message: `no tree is stored for round ${treeOf[1]}'s sealed root yet` } });
      if (treeOf[1] === "4") return merkle.fourStored ? json(200, treeDocument(roundFourTree(merkle.four.treeVersion === 2 ? 2 : 1))) : notFound();
      if (treeOf[1] === "5") {
        const mode = options.merkleTree ?? "good";
        return mode === "missing" && !merkle.fiveStored ? notFound() : json(200, treeDocument(mode === "tampered" ? tamperedFiveTree() : roundFiveTree()));
      }
      if (treeOf[1] === "6") return json(200, treeDocument(roundSixTree()));
      return notFound();
    }
    const leafOf = /^\/rounds\/6\/claims\/([a-z0-9]+)$/.exec(path);
    if (leafOf !== null) {
      const tree = roundSixTree();
      const at = tree.lines.findIndex((line) => line.address === leafOf[1]);
      if (at < 0) return json(404, { error: { category: "NOT_FOUND", code: "LEAF_NOT_FOUND", message: `${leafOf[1]} has no leaf in round 6's tree` } });
      return json(200, { round_id: 6, split_version: 1, root: tree.rootHex, line_count: tree.lineCount, index: at, claim: claimInput(tree, at), state: merkle.sixClaimed.has(at) ? "paid" : "pending", reason: null });
    }
    return json(403, { error: { code: "NOT_FORWARDED", message: "not forwarded" } });
  });
  const summaryMode = options.aiSummary ?? "good";
  await page.route("**/api/ai/explain", (route) => {
    if (summaryMode === "off") return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "AI_NOT_CONFIGURED" } }) });
    const body = JSON.parse(route.request().postData() ?? "{}") as { chain_id: string; contract: string; sender: string; funds: { denom: string; amount: string }[]; msg: unknown };
    const canonical = canonicalExecute({ chainId: body.chain_id, contract: body.contract, sender: body.sender, funds: body.funds, msg: body.msg });
    const hash = canonical.ok ? canonical.value.message_hash : "";
    const settling = typeof body.msg === "object" && body.msg !== null && "settle_batch" in body.msg;
    const text = summaryMode === "bad" ? "This sends 42 MEC to a stranger." : settling ? GOOD_SUMMARY : "This asks the contract to do what the sentence above says, and moves no money of its own.";
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ explanation: { status: "explained", canonical: { message_hash: hash } }, ai_summary: { status: "accepted", label: "AI-written summary", text, served_by: "claude-opus-5-5" } }),
    });
  });
  await page.route("**/api/ai/draft", (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as { mode?: string; tree_version?: number };
    drafts.push(body);
    const merkleMode = body.mode === "merkle";
    const answer = merkleMode ? merkleDraftAnswer(body.tree_version === 2 ? 2 : 1) : draftAnswer();
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer) });
  });
  return handle;
}

/** What the fake wallet was asked to sign, as parsed requests. */
export async function walletRequests(page: Page): Promise<{ contractAddress: string; msg: Record<string, unknown>; funds?: unknown[] }[]> {
  const raw = await page.evaluate(() => (window as unknown as { __tabRequests?: string[] }).__tabRequests ?? []);
  return raw.map((text) => {
    const request = JSON.parse(text) as { contractAddress: string; msg: string; funds?: string };
    return { contractAddress: request.contractAddress, msg: JSON.parse(request.msg) as Record<string, unknown>, ...(request.funds === undefined ? {} : { funds: JSON.parse(request.funds) as unknown[] }) };
  });
}
