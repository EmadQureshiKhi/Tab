/**
 * The explainer's golden cases: every execute message of every Tab contract,
 * the failure paths that matter on a signing screen, and every way a message
 * is refused as unexplainable. `golden/explanations.json` holds the expected
 * output of each; `pnpm golden` rewrites it after a deliberate change.
 */

import { buildMerkleTree, sealTreeMessage, treeDocument } from "@tabai/shared";

import { MESSAGES, moduleAccountAddress, RELEASES, type ExecuteToSign, type ExplainedKind, type ExplainHost, type MeIdLookup } from "../src/index.js";
import {
  ABROAD,
  AGENT,
  AGENT_PUBKEY,
  ALICE,
  BOB,
  BOND,
  BOOK,
  BROKEN,
  CAROL,
  CHAIN_ID,
  COLLECTOR,
  CURATION,
  DAVE,
  DELEGATE_PUBKEY,
  DEPLOYMENT,
  DID_ALICE,
  DID_BOB,
  ERIN,
  FRANK,
  GUARDIAN,
  LOWKYC,
  NEWCOMER,
  NOW,
  OPERATOR,
  OTHER_PUBKEY,
  REGISTRY,
  ROUNDS,
  SLEEPER,
  TREASURY as TREASURY_ADDRESS,
  VAULT,
  VAULT_CONTRACT,
  FakeChain,
  FakeTrees,
  MERKLE_LINES,
  TREE_5,
  TREE_5_V2,
  TREE_6_V2,
  TREE_7,
  TREE_7_V2,
  TREE_8,
  agentConsent,
  addr,
  bondV040,
  bookV060,
  registryV030,
  roundsV040,
  v2,
  claimOf,
  delivery,
  merkleRound,
  crowdAddress,
  crowdDid,
  FakeMeIds,
  baseMeIds,
  basePayments,
  baseWorld,
  hash,
  tabKey,
  type WorldState,
} from "./world.js";

export interface Case {
  readonly name: string;
  readonly kind: ExplainedKind;
  readonly msg: unknown;
  readonly funds?: readonly { denom: string; amount: string }[];
  readonly sender?: string;
  readonly contract?: string;
  readonly chainId?: string;
  readonly feeGranter?: string;
  /** Block time; `null` runs without one. */
  readonly now?: number | null;
  readonly world?: (world: WorldState) => void;
  readonly meIds?: Record<string, MeIdLookup | "fail">;
  readonly failing?: readonly string[];
  /** Run without a published-tree reader. */
  readonly noTrees?: boolean;
  /** Run on a host whose chain reader cannot read contract versions (only `smart`). */
  readonly noVersions?: boolean;
}

const ADDRESS: Record<ExplainedKind, string> = { "tab-book": BOOK, "tab-registry": REGISTRY, "tab-bond": BOND, "tab-rounds": ROUNDS, "tab-vault": VAULT_CONTRACT };
const umec = (amount: string) => [{ denom: "umec", amount }];
/** A tab-book 0.6.0 that gives credit in umec, so it keeps a cover pool there holding 5 MEC. */
const withCredit = (w: WorldState): void => {
  bookV060(w);
  w.bookConfig["credit"] = [{ denom: "umec", tier_two: { baseline: "20000000", ceiling: "200000000" }, min_counterparty_contribution: null, min_bond: "1000000" }];
  w.coverPools["umec"] = "500000000";
};
/** A tab-book 0.5.0 with the same credit terms, to show what it refuses. */
const withCreditOn050 = (w: WorldState): void => {
  w.bookConfig["credit"] = [{ denom: "umec", tier_two: { baseline: "20000000", ceiling: "200000000" }, min_counterparty_contribution: null }];
};
type Json = Record<string, unknown>;
/**
 * A delinquent tab with more unsettled deliveries than one `claim_cover`
 * reads (1,000): deliveries 1 to 1,000 as `first` makes them, then delivery
 * 1,001, open, overdue and worth 0.5 MEC, which a claim reading every
 * delivery would count and tab-book does not.
 */
const pastTheReadCap =
  (first: (seq: number) => Json) =>
  (w: WorldState): void => {
    withCredit(w);
    w.tabs[0] = { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", last_seq: 1_001, settled_seq: 0, open: "51000000", prepaid: "0", first_delivery_at: NOW - 7_200, delinquent_seq: 1, financed_seq: 0, covered: "0" };
    w.deliveries[tabKey(DID_ALICE, "tab.demo.a", "umec")] = [
      ...Array.from({ length: 1_000 }, (_, i) => delivery(i + 1, first(i + 1))),
      delivery(1_001, { amount: "50000000", units: 500, at: NOW - 3_600, settle_by: NOW - 1_800, dispute_by: NOW - 1_900 }),
    ];
  };
/** Applies each world change in turn. */
const all =
  (...changes: ((w: WorldState) => void)[]) =>
  (w: WorldState): void => {
    for (const change of changes) change(w);
  };
/** The dispute on delivery 5 already ended, so the tab has no open dispute. */
const noOpenDispute = (w: WorldState): void => {
  const dispute = Object.values(w.disputes)[0];
  if (dispute !== undefined) Object.assign(dispute, { status: "refunded" });
  const fifth = w.deliveries[tabKey(DID_ALICE, "tab.demo.a", "umec")]?.[4];
  if (fifth !== undefined) fifth["state"] = "refunded";
};
/** The dispute on delivery 5 in `status`, its deadline passed or not. */
const disputeIs =
  (status: string, extra: Record<string, unknown> = {}) =>
  (w: WorldState): void => {
    const dispute = Object.values(w.disputes)[0];
    if (dispute !== undefined) Object.assign(dispute, { status, ...extra });
  };

const BASE_CASES: readonly Case[] = [
  // ------------------------------------------------------------------ tab-book: owners and agents
  { name: "book register_owner with a guardian", kind: "tab-book", msg: { register_owner: { guardian: GUARDIAN } }, sender: NEWCOMER, meIds: { [NEWCOMER]: { found: true, record: { did: "2612129581200", address: NEWCOMER, status: "active", kyc_level: 2, region: "ken" } } } },
  { name: "book register_owner at KYC level 1", kind: "tab-book", msg: { register_owner: {} }, sender: ERIN },
  { name: "book register_owner without an ME ID", kind: "tab-book", msg: { register_owner: { guardian: null } }, sender: NEWCOMER },
  { name: "book register_owner with an inactive ME ID and funds", kind: "tab-book", msg: { register_owner: {} }, sender: SLEEPER, funds: umec("1000") },
  { name: "book register_owner when the ME ID read fails", kind: "tab-book", msg: { register_owner: {} }, sender: BROKEN },
  { name: "book set_guardian", kind: "tab-book", msg: { set_guardian: { guardian: CAROL } } },
  { name: "book set_guardian cleared", kind: "tab-book", msg: { set_guardian: { guardian: null } } },
  {
    name: "book add_agent",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "research-bot",
        signature: agentConsent(DID_ALICE),
      },
    },
  },
  {
    name: "book add_agent with consent given to another person",
    kind: "tab-book",
    msg: {
      add_agent: { agent: AGENT, pubkey: AGENT_PUBKEY, caps: [], expiry: NOW + 86_400, label: "borrowed", signature: agentConsent(DID_BOB) },
    },
  },
  {
    name: "book add_agent with consent for another book",
    kind: "tab-book",
    msg: {
      add_agent: { agent: AGENT, pubkey: AGENT_PUBKEY, caps: [], expiry: NOW + 86_400, label: "elsewhere", signature: agentConsent(DID_ALICE, REGISTRY) },
    },
  },
  {
    name: "book add_agent with a key for another address and a past expiry",
    kind: "tab-book",
    msg: { add_agent: { agent: AGENT, pubkey: OTHER_PUBKEY, caps: [], expiry: NOW - 1, label: "bad\nlabel", signature: agentConsent(DID_ALICE) } },
  },
  {
    name: "book update_agent",
    kind: "tab-book",
    msg: { update_agent: { agent: AGENT, caps: [{ denom: "umec", max_spend: "1000000" }], expiry: NOW + 172_800, label: null } },
  },
  { name: "book revoke_agent", kind: "tab-book", msg: { revoke_agent: { agent: AGENT } } },
  { name: "book revoke_agent by someone else", kind: "tab-book", msg: { revoke_agent: { agent: AGENT } }, sender: BOB },
  { name: "book freeze own agents", kind: "tab-book", msg: { freeze: { did: null } } },
  { name: "book freeze as guardian", kind: "tab-book", msg: { freeze: { did: DID_ALICE } }, sender: GUARDIAN },
  { name: "book freeze as a stranger", kind: "tab-book", msg: { freeze: { did: DID_ALICE } }, sender: CAROL },
  { name: "book unfreeze", kind: "tab-book", msg: { unfreeze: {} }, sender: BOB },
  { name: "book unfreeze when not frozen", kind: "tab-book", msg: { unfreeze: {} }, sender: ALICE },
  { name: "book unfreeze by an address that is not an owner", kind: "tab-book", msg: { unfreeze: {} }, sender: CAROL },
  { name: "book register_owner by an address that is already an owner", kind: "tab-book", msg: { register_owner: {} }, sender: ALICE },
  { name: "book register_owner for a DID that already has an owner", kind: "tab-book", msg: { register_owner: {} }, sender: FRANK },
  {
    name: "book register_owner by an agent address",
    kind: "tab-book",
    msg: { register_owner: {} },
    sender: AGENT,
    meIds: { [AGENT]: { found: true, record: { did: "2612129581300", address: AGENT, status: "active", kyc_level: 2, region: "me_earth" } } },
  },
  { name: "book freeze by the owner naming their own DID", kind: "tab-book", msg: { freeze: { did: DID_ALICE } } },
  { name: "book freeze a DID with no owner", kind: "tab-book", msg: { freeze: { did: "2612129589999" } }, sender: GUARDIAN },
  { name: "book freeze an owner already frozen", kind: "tab-book", msg: { freeze: { did: null } }, sender: BOB },
  {
    name: "book authorise",
    kind: "tab-book",
    msg: { authorise: { service_id: "tab.demo.a", denom: "umec", max: "50000000", expiry: NOW + 86_400 } },
    sender: AGENT,
  },
  {
    name: "book authorise an unknown service",
    kind: "tab-book",
    msg: { authorise: { service_id: "nope.service", denom: "umec", max: "50000000", expiry: NOW + 86_400 } },
    sender: AGENT,
  },
  { name: "book revoke_authorisation", kind: "tab-book", msg: { revoke_authorisation: { service_id: "tab.demo.a", denom: "umec" } }, sender: AGENT },
  { name: "book set_delegate", kind: "tab-book", msg: { set_delegate: { pubkey: DELEGATE_PUBKEY, expiry: NOW + 3_600 } }, sender: AGENT },
  { name: "book revoke_delegate", kind: "tab-book", msg: { revoke_delegate: { pubkey: DELEGATE_PUBKEY } }, sender: AGENT },
  {
    name: "book record_deliveries",
    kind: "tab-book",
    sender: OPERATOR,
    msg: {
      record_deliveries: {
        items: [
          { agent: AGENT, service_id: "tab.demo.a", denom: "umec", tool: "verify", units: 3, expected_unit_price: "100000", issued_at: NOW - 5, nonce: 11, delegate_pubkey: null, signature: "A".repeat(86) + "==" },
          { agent: AGENT, service_id: "tab.demo.a", denom: "umec", tool: "summarise", units: 1, expected_unit_price: "200000", issued_at: NOW - 4, nonce: 12, signature: "A".repeat(86) + "==" },
        ],
      },
    },
  },

  // ------------------------------------------------------------------ tab-book: settlement
  { name: "book settle exactly what is due", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, funds: umec("800000") },
  { name: "book settle through 6, sponsored gas", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 6 } }, funds: umec("1100000"), feeGranter: CURATION },
  { name: "book settle above the due", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 6 } }, funds: umec("2000000") },
  { name: "book settle below due for someone else", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, funds: umec("100"), sender: CAROL },
  { name: "book settle when the due read fails", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, funds: umec("800000"), failing: ["due"] },
  {
    name: "book settle a financed tab",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: (w) => {
      w.bookConfig["vault"] = VAULT;
      const tab = w.tabs[0];
      if (tab !== undefined) tab["financed_seq"] = 3;
    },
  },
  { name: "book settle without funds", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } } },
  {
    name: "book settle_batch",
    kind: "tab-book",
    msg: { settle_batch: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
  },
  {
    name: "book settle_batch with the wrong total",
    kind: "tab-book",
    msg: { settle_batch: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 6 }] } },
    funds: umec("800000"),
  },
  { name: "book settle_own of your own tab", kind: "tab-book", msg: { settle_own: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, funds: umec("800000") },
  { name: "book settle_own of someone else's tab", kind: "tab-book", msg: { settle_own: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, funds: umec("800000"), sender: CAROL },
  {
    name: "book settle_batch_own of your own tabs",
    kind: "tab-book",
    msg: { settle_batch_own: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
  },
  {
    name: "book settle_batch_own with someone else's tab",
    kind: "tab-book",
    msg: { settle_batch_own: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
    sender: CAROL,
  },
  { name: "book prepay", kind: "tab-book", msg: { prepay: { service_id: "tab.demo.a", ref: "x402:abc-1" } }, funds: umec("100000"), sender: CAROL },
  { name: "book prepay in uusdt on testnet", kind: "tab-book", msg: { prepay: { service_id: "tab.demo.a", ref: "bad ref" } }, funds: [{ denom: "uusdt", amount: "250000" }] },
  { name: "book mark_delinquent", kind: "tab-book", msg: { mark_delinquent: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 3 } }, sender: CAROL },
  { name: "book mark_delinquent too early", kind: "tab-book", msg: { mark_delinquent: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6 } }, sender: CAROL },
  { name: "book refresh_limit", kind: "tab-book", msg: { refresh_limit: { did: DID_ALICE, denom: "umec" } }, sender: CAROL },
  {
    name: "book return_credit",
    kind: "tab-book",
    msg: { return_credit: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    funds: umec("250000"),
    sender: OPERATOR,
    world: (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) tab["prepaid"] = "250000";
    },
  },
  { name: "book return_credit with no credit, by a stranger", kind: "tab-book", msg: { return_credit: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } }, funds: umec("1"), sender: CAROL },
  // ------------------------------------------------------------------ tab-book: the cover pool (0.6.0)
  { name: "book fund_cover", kind: "tab-book", msg: { fund_cover: {} }, funds: umec("1000000"), sender: CAROL, world: withCredit },
  { name: "book fund_cover in a denom without credit", kind: "tab-book", msg: { fund_cover: {} }, funds: [{ denom: "uusdt", amount: "500000" }], sender: CAROL, world: withCredit },
  { name: "book claim_cover", kind: "tab-book", msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } }, sender: OPERATOR, world: withCredit },
  { name: "book claim_cover by a stranger, for a permissionless service", kind: "tab-book", msg: { claim_cover: { did: DID_ALICE, service_id: "other.verify", denom: "umec" } }, sender: CAROL, world: withCredit },
  {
    name: "book set_terms, sent by someone other than the registry",
    kind: "tab-book",
    msg: {
      set_terms: {
        terms: {
          registry: REGISTRY,
          bond: BOND,
          curation: CURATION,
          treasury: CURATION,
          protocol_fee_bps: 50,
          cover_share_bps: 5000,
          claim_max_age_secs: 300,
          response_window_secs: 120,
          escalation_window_secs: 120,
          ruling_window_secs: 300,
          dispute_cap_bps: 2000,
          max_open_disputes: 16,
          lost_dispute_cooldown_secs: 600,
          credit: [],
          growth_factor_bps: 5000,
          ramp_secs: 1800,
          min_settlement_window_secs: 300,
          min_dispute_window_secs: 240,
        },
      },
    },
    sender: CURATION,
    world: bookV060,
  },
  { name: "book update_agent names the services it may authorise", kind: "tab-book", msg: { update_agent: { agent: AGENT, services: ["tab.demo.a"] } }, sender: ALICE, world: bookV060 },

  // ------------------------------------------------------------------ tab-book: disputes
  {
    name: "book open_dispute",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
  },
  {
    name: "book open_dispute on a delivery partly paid from credit",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("200000"),
    world: (w) => {
      const last = w.deliveries[tabKey(DID_ALICE, "tab.demo.a", "umec")]?.[5];
      if (last !== undefined) Object.assign(last, { from_prepaid: "100000", cum_prepaid: "100000" });
    },
  },
  {
    name: "book open_dispute on a delivery paid from credit, with no escrow",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    world: (w) => {
      const last = w.deliveries[tabKey(DID_ALICE, "tab.demo.a", "umec")]?.[5];
      if (last !== undefined) Object.assign(last, { from_prepaid: "300000", cum_prepaid: "300000" });
    },
  },
  {
    name: "book open_dispute too late with the wrong escrow",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 3, reason_hash: "abcd" } },
    funds: umec("1"),
  },
  { name: "book accept_dispute", kind: "tab-book", msg: { accept_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } }, sender: OPERATOR, now: NOW - 20 },
  {
    name: "book contest_dispute",
    kind: "tab-book",
    msg: { contest_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5, reason_hash: hash("delivered") } },
    sender: BOB,
    now: NOW - 20,
  },
  {
    name: "book escalate_dispute",
    kind: "tab-book",
    msg: { escalate_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "contested", deadline: NOW + 60 });
    },
  },
  {
    name: "book rule_dispute for the owner",
    kind: "tab-book",
    msg: { rule_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5, for_owner: true } },
    sender: CURATION,
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "escalated", deadline: NOW + 60 });
    },
  },
  {
    name: "book rule_dispute for the service",
    kind: "tab-book",
    msg: { rule_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5, for_owner: false } },
    sender: CURATION,
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "escalated", deadline: NOW + 60 });
    },
  },
  { name: "book resolve_expired with a silent service", kind: "tab-book", msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } }, sender: CAROL },
  {
    name: "book resolve_expired with a silent owner",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "contested" });
    },
  },
  {
    name: "book set_financed",
    kind: "tab-book",
    msg: { set_financed: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    sender: VAULT,
    funds: [{ denom: "umec", amount: "600000" }],
    world: (w) => {
      w.bookConfig["vault"] = VAULT;
    },
  },
  { name: "book set_financed by a stranger paying too little", kind: "tab-book", msg: { set_financed: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, sender: CAROL, funds: [{ denom: "umec", amount: "1" }] },
  { name: "book retry_vault_hook", kind: "tab-book", msg: { retry_vault_hook: { id: 3 } }, sender: DAVE, world: (w) => { w.bookConfig["vault"] = VAULT; } },
  { name: "book retry_vault_hook with nothing held", kind: "tab-book", msg: { retry_vault_hook: { id: 9 } }, sender: DAVE },
  { name: "book set_vault", kind: "tab-book", msg: { set_vault: { vault: VAULT } }, sender: CURATION },

  // ------------------------------------------------------------------ tab-registry
  {
    name: "registry register_service",
    kind: "tab-registry",
    sender: CAROL,
    msg: {
      register_service: {
        service_id: "carol.translate",
        operator: OPERATOR,
        collections: [{ denom: "umec", address: CAROL }],
        prices: [{ tool: "translate", denom: "umec", unit_price: "50000" }],
        settlement_window_secs: 300,
        dispute_window_secs: 240,
      },
    },
  },
  {
    name: "registry register_service paying a module account",
    kind: "tab-registry",
    sender: ERIN,
    msg: {
      register_service: {
        service_id: "tab.demo.a",
        operator: OPERATOR,
        collections: [{ denom: "umec", address: "me10d07y265gmmuvt4z0w9aw880jnsr700jf37v5y" }],
        prices: [{ tool: "verify", denom: "uusdt", unit_price: "0" }],
        settlement_window_secs: 100,
        dispute_window_secs: 200,
      },
    },
  },
  {
    name: "registry queue_change set_prices",
    kind: "tab-registry",
    sender: BOB,
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_prices: { prices: [{ tool: "verify", denom: "umec", unit_price: "120000" }, { tool: "summarise", denom: "umec", unit_price: null }] } } } },
  },
  {
    name: "registry queue_change set_collections",
    kind: "tab-registry",
    sender: BOB,
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_collections: { collections: [{ denom: "umec", address: DAVE }] } } } },
  },
  {
    name: "registry queue_change set_windows",
    kind: "tab-registry",
    sender: BOB,
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_windows: { settlement_window_secs: 21_600, dispute_window_secs: 21_600 } } } },
  },
  {
    name: "registry queue_change set_operator by a stranger",
    kind: "tab-registry",
    sender: CAROL,
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_operator: { operator: CAROL } } } },
  },
  {
    name: "registry queue_change set_tier",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { service: { service_id: "other.verify" } }, change: { set_tier: { tier: "curated", owner_did: DID_BOB } } } },
  },
  { name: "registry queue_change set_timelock", kind: "tab-registry", sender: CURATION, msg: { queue_change: { target: { config: {} }, change: { set_timelock: { timelock_secs: 172_800 } } } } },
  {
    name: "registry queue_change set_book_terms",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 60, cover_share_bps: 4000, treasury: CURATION } } } } },
    world: v2,
  },
  { name: "registry queue_change set_book_terms above the fee cap", kind: "tab-registry", sender: CURATION, msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 501 } } } } }, world: v2 },
  {
    name: "registry queue_change set_max_settlement_window",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_max_settlement_window: { max_settlement_window_secs: 43_200 } } } },
  },
  { name: "registry queue_change set_curation", kind: "tab-registry", sender: CURATION, msg: { queue_change: { target: { config: {} }, change: { set_curation: { curation: DAVE } } } } },
  {
    name: "registry queue_change with a service change on the config",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_tier: { tier: "permissionless", owner_did: DID_BOB } } } },
  },
  { name: "registry apply_change", kind: "tab-registry", msg: { apply_change: { change_id: 7 } }, sender: CAROL },
  { name: "registry apply_change before its time", kind: "tab-registry", msg: { apply_change: { change_id: 7 } }, sender: CAROL, now: NOW - 100 },
  { name: "registry cancel_change", kind: "tab-registry", msg: { cancel_change: { change_id: 7 } }, sender: BOB },
  { name: "registry cancel_change of a missing change", kind: "tab-registry", msg: { cancel_change: { change_id: 99 } }, sender: BOB },
  { name: "registry apply_change of a missing change", kind: "tab-registry", msg: { apply_change: { change_id: 99 } }, sender: CAROL },
  { name: "registry cancel_change when the change read fails", kind: "tab-registry", msg: { cancel_change: { change_id: 7 } }, sender: BOB, failing: ["pending_change"] },

  {
    name: "registry queue_change set_tier for another owner",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { service: { service_id: "other.verify" } }, change: { set_tier: { tier: "curated", owner_did: DID_ALICE } } } },
  },
  { name: "registry queue_change set_paused", kind: "tab-registry", sender: CURATION, msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_paused: { paused: true } } } } },
  { name: "registry queue_change set_paused by the owner", kind: "tab-registry", sender: BOB, msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_paused: { paused: true } } } } },
  {
    name: "registry queue_change set_tab_contracts",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_tab_contracts: { contracts: [BOOK, BOND, ROUNDS, VAULT] } } } },
  },
  {
    name: "registry queue_change set_tab_contracts listing the registry twice",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_tab_contracts: { contracts: [REGISTRY, REGISTRY] } } } },
  },
  {
    name: "registry queue_change migrate",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { migrate: { contract: BOND, new_code_id: 41, msg: "e30=" } } } },
  },
  {
    name: "registry queue_change renounce_upgrades",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { renounce_upgrades: {} } } },
  },
  {
    name: "registry queue_change migrate after upgrades were renounced",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { migrate: { contract: BOND, new_code_id: 41, msg: "e30=" } } } },
    world: (w) => {
      w.registryConfig["upgrades_renounced"] = true;
    },
  },
  {
    name: "registry queue_change migrate of an unlisted contract",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { migrate: { contract: COLLECTOR, new_code_id: 41, msg: "AAEC" } } } },
  },
  {
    name: "registry queue_change set_collections naming a Tab contract",
    kind: "tab-registry",
    sender: BOB,
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_collections: { collections: [{ denom: "umec", address: BOOK }] } } } },
  },
  {
    name: "registry queue_change by an owner whose ME ID moved",
    kind: "tab-registry",
    sender: BOB,
    meIds: { [BOB]: { found: true, record: { did: "2612129581777", address: BOB, status: "active", kyc_level: 2, region: "me_earth" } } },
    msg: { queue_change: { target: { service: { service_id: "tab.demo.a" } }, change: { set_operator: { operator: DAVE } } } },
  },
  { name: "registry apply_change after it expired", kind: "tab-registry", msg: { apply_change: { change_id: 7 } }, sender: CAROL, now: NOW + 8 * 86_400 },
  {
    name: "registry apply_change queued by a previous curation",
    kind: "tab-registry",
    msg: { apply_change: { change_id: 8 } },
    sender: CAROL,
    world: (w) => {
      w.pending[8] = {
        id: 8,
        target: { config: {} },
        change: { set_timelock: { timelock_secs: 3_600 } },
        proposer: DAVE,
        queued_at: NOW - 200,
        eta: NOW - 80,
        expires_at: NOW - 80 + 7 * 86_400,
      };
    },
  },
  {
    name: "registry cancel_change of curation's change by its old proposer",
    kind: "tab-registry",
    msg: { cancel_change: { change_id: 8 } },
    sender: DAVE,
    world: (w) => {
      w.pending[8] = {
        id: 8,
        target: { service: { service_id: "tab.demo.a" } },
        change: { set_paused: { paused: true } },
        proposer: DAVE,
        queued_at: NOW - 200,
        eta: NOW - 80,
        expires_at: NOW - 80 + 7 * 86_400,
      };
    },
  },
  { name: "registry prune_change", kind: "tab-registry", msg: { prune_change: { change_id: 7 } }, sender: CAROL, now: NOW + 8 * 86_400 },
  { name: "registry prune_change before it expires", kind: "tab-registry", msg: { prune_change: { change_id: 7 } }, sender: CAROL },
  {
    name: "book authorise a paused service",
    kind: "tab-book",
    msg: { authorise: { service_id: "tab.demo.a", denom: "umec", max: "50000000", expiry: NOW + 86_400 } },
    sender: AGENT,
    world: (w) => {
      const service = w.services["tab.demo.a"];
      if (service !== undefined) service["paused"] = true;
    },
  },
  {
    name: "book prepay a paused service",
    kind: "tab-book",
    msg: { prepay: { service_id: "tab.demo.a", ref: "x402:abc-2" } },
    funds: umec("100000"),
    sender: CAROL,
    world: (w) => {
      const service = w.services["tab.demo.a"];
      if (service !== undefined) service["paused"] = true;
    },
  },
  {
    name: "book settle a paused service",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: (w) => {
      const service = w.services["tab.demo.a"];
      if (service !== undefined) service["paused"] = true;
    },
  },

  // ------------------------------------------------------------------ tab-bond
  { name: "bond deposit", kind: "tab-bond", msg: { deposit: { service_id: "tab.demo.a" } }, funds: umec("1000000000"), sender: BOB },
  { name: "bond deposit for another service", kind: "tab-bond", msg: { deposit: { service_id: "tab.demo.a" } }, funds: umec("1000000000") },
  { name: "bond request_withdraw", kind: "tab-bond", msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "500000000" } }, sender: BOB },
  { name: "bond request_withdraw above free", kind: "tab-bond", msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "9000000000" } }, sender: CAROL },
  { name: "bond cancel_withdraw", kind: "tab-bond", msg: { cancel_withdraw: { service_id: "tab.demo.a", denom: "umec" } }, sender: BOB },
  { name: "bond withdraw", kind: "tab-bond", msg: { withdraw: { service_id: "tab.demo.a", denom: "umec" } }, sender: BOB },
  { name: "bond take", kind: "tab-bond", msg: { take: { service_id: "tab.demo.a", denom: "umec", amount: "300000", to: ALICE } }, sender: CAROL },
  {
    name: "bond take reaching a pending withdrawal",
    kind: "tab-bond",
    msg: { take: { service_id: "tab.demo.a", denom: "umec", amount: "4500000000", to: ALICE } },
    sender: VAULT,
    world: (w) => {
      w.bondConfig["vault"] = VAULT;
    },
  },
  { name: "bond take beyond the whole Bond", kind: "tab-bond", msg: { take: { service_id: "tab.demo.a", denom: "umec", amount: "6000000000", to: BOND } }, sender: VAULT },
  { name: "bond propose_vault", kind: "tab-bond", msg: { propose_vault: { vault: VAULT } }, sender: CURATION },
  {
    name: "bond propose_vault by a stranger once a vault is set",
    kind: "tab-bond",
    msg: { propose_vault: { vault: VAULT } },
    sender: CAROL,
    world: (w) => {
      w.bondConfig["vault"] = VAULT;
    },
  },
  {
    name: "bond accept_vault",
    kind: "tab-bond",
    msg: { accept_vault: {} },
    sender: CAROL,
    world: (w) => {
      w.bondConfig["proposed_vault"] = { vault: VAULT, proposed_by: CURATION, accept_after: NOW - 1 };
    },
  },
  {
    name: "bond accept_vault too early after a curation change",
    kind: "tab-bond",
    msg: { accept_vault: {} },
    sender: CAROL,
    world: (w) => {
      w.bondConfig["proposed_vault"] = { vault: VAULT, proposed_by: DAVE, accept_after: NOW + 60 };
    },
  },
  { name: "bond accept_vault with no proposal", kind: "tab-bond", msg: { accept_vault: {} }, sender: CAROL },
  {
    name: "bond cancel_vault",
    kind: "tab-bond",
    msg: { cancel_vault: {} },
    sender: CURATION,
    world: (w) => {
      w.bondConfig["proposed_vault"] = { vault: VAULT, proposed_by: CURATION, accept_after: NOW + 60 };
    },
  },
  { name: "bond cancel_vault by a stranger with no proposal", kind: "tab-bond", msg: { cancel_vault: {} }, sender: CAROL },
  { name: "bond release_vaults", kind: "tab-bond", msg: { release_vaults: {} }, sender: CAROL, world: (w) => { w.bondConfig["retiring"] = [DAVE]; } },
  { name: "bond release_vaults with none replaced", kind: "tab-bond", msg: { release_vaults: {} }, sender: CAROL },
  {
    name: "bond propose_removal",
    kind: "tab-bond",
    msg: { propose_removal: { vault: DAVE, service_id: "tab.bond.probe", denom: "umec" } },
    sender: CURATION,
    world: (w) => {
      w.bondConfig["retiring"] = [DAVE];
    },
  },
  { name: "bond propose_removal of a vault not retiring, by a stranger", kind: "tab-bond", msg: { propose_removal: { vault: VAULT, service_id: "tab.demo.a", denom: "umec" } }, sender: CAROL },
  {
    name: "bond remove_vault",
    kind: "tab-bond",
    msg: { remove_vault: {} },
    sender: CAROL,
    world: (w) => {
      w.bondConfig["retiring"] = [DAVE];
      w.bondConfig["proposed_removal"] = { vault: DAVE, service_id: "tab.bond.probe", denom: "umec", witnessed: true, proposed_by: CURATION, remove_after: NOW - 1 };
    },
  },
  {
    name: "bond remove_vault before its delay",
    kind: "tab-bond",
    msg: { remove_vault: {} },
    sender: CAROL,
    world: (w) => {
      w.bondConfig["retiring"] = [DAVE];
      w.bondConfig["proposed_removal"] = { vault: DAVE, service_id: "tab.bond.probe", denom: "umec", witnessed: false, proposed_by: CURATION, remove_after: NOW + 60 };
    },
  },
  { name: "bond remove_vault with no proposal", kind: "tab-bond", msg: { remove_vault: {} }, sender: CAROL },

  // ------------------------------------------------------------------ tab-vault
  { name: "vault deposit", kind: "tab-vault", msg: { deposit: {} }, sender: CAROL, funds: umec("100000000") },
  { name: "vault deposit as the first lender", kind: "tab-vault", msg: { deposit: {} }, sender: CAROL, funds: umec("900"), world: (w) => { Object.assign(w.vaultPool, { idle: "0", advanced: "0", total_assets: "0", total_shares: "0" }); } },
  { name: "vault deposit with no coin", kind: "tab-vault", msg: { deposit: {} }, sender: CAROL },
  { name: "vault request_redeem", kind: "tab-vault", msg: { request_redeem: { shares: "100000000" } }, sender: CAROL },
  { name: "vault request_redeem in a crunch above the balance", kind: "tab-vault", msg: { request_redeem: { shares: "600000000" } }, sender: CAROL, world: (w) => { Object.assign(w.vaultPool, { idle: "0", queued_shares: "50000000" }); } },
  { name: "vault withdraw", kind: "tab-vault", msg: { withdraw: { limit: null } }, sender: CAROL },
  { name: "vault withdraw with nothing filled", kind: "tab-vault", msg: { withdraw: {} }, sender: DAVE },
  { name: "vault process_queue", kind: "tab-vault", msg: { process_queue: { limit: 10 } }, sender: DAVE },
  { name: "vault claim_recovery", kind: "tab-vault", msg: { claim_recovery: { write_down_id: 1 } }, sender: CAROL },
  {
    name: "vault advance",
    kind: "tab-vault",
    msg: { advance: { service_id: "tab.demo.a", did: DID_ALICE, denom: "umec", through_seq: 4 } },
    sender: OPERATOR,
    world: (w) => {
      const tab = w.tabs.find((item) => item["did"] === DID_ALICE && item["service_id"] === "tab.demo.a");
      if (tab !== undefined) Object.assign(tab, { settled_seq: 1, financed_seq: 2 });
    },
  },
  { name: "vault advance by a stranger on a permissionless service", kind: "tab-vault", msg: { advance: { service_id: "other.verify", did: DID_ALICE, denom: "umec", through_seq: 99 } }, sender: CAROL },
  { name: "vault pay_service", kind: "tab-vault", msg: { pay_service: { service_id: "tab.demo.a" } }, sender: DAVE },
  { name: "vault pay_service with nothing owed", kind: "tab-vault", msg: { pay_service: { service_id: "other.verify" } }, sender: DAVE },
  {
    name: "vault recover_dispute",
    kind: "tab-vault",
    msg: { recover_dispute: { did: DID_ALICE, service_id: "tab.demo.a", seq: 5 } },
    sender: DAVE,
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "refunded", financed: true });
    },
  },
  { name: "vault recover_dispute on an open dispute", kind: "tab-vault", msg: { recover_dispute: { did: DID_ALICE, service_id: "tab.demo.a", seq: 5 } }, sender: DAVE },
  {
    name: "vault write_down",
    kind: "tab-vault",
    msg: { write_down: { did: DID_ALICE, service_id: "tab.demo.a", seq: 3 } },
    sender: DAVE,
    world: (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) {
        tab["financed_seq"] = 4;
        tab["financed_by"] = VAULT_CONTRACT;
      }
      const third = w.deliveries[tabKey(DID_ALICE, "tab.demo.a", "umec")]?.[2];
      if (third !== undefined) {
        third["at"] = NOW - 3_600;
        third["settle_by"] = NOW - 3_300;
      }
    },
  },
  {
    name: "vault write_down too early, of a delivery not owed in cash",
    kind: "tab-vault",
    msg: { write_down: { did: DID_ALICE, service_id: "tab.demo.a", seq: 5 } },
    sender: DAVE,
    world: (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) {
        tab["financed_seq"] = 6;
        tab["financed_by"] = VAULT;
      }
    },
  },
  { name: "vault write_down with nothing financed", kind: "tab-vault", msg: { write_down: { did: DID_BOB, service_id: "tab.demo.a", seq: 1 } }, sender: DAVE },
  { name: "vault on_settlement from tab-book", kind: "tab-vault", msg: { on_settlement: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 3 } }, sender: BOOK, funds: umec("127388536") },
  { name: "vault on_settlement from a stranger", kind: "tab-vault", msg: { on_settlement: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 3 } }, sender: CAROL },
  { name: "vault on_dispute_refund from tab-book", kind: "tab-vault", msg: { on_dispute_refund: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 2 } }, sender: BOOK },
  { name: "vault on_dispute_release", kind: "tab-vault", msg: { on_dispute_release: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 2 } }, sender: BOOK, funds: umec("300000") },
  {
    name: "vault propose_params",
    kind: "tab-vault",
    msg: { propose_params: { params: { advance_bps: 8000, discount_bps: 200, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 } } },
    sender: CURATION,
  },
  {
    name: "vault propose_params beyond the Bond by a stranger",
    kind: "tab-vault",
    msg: { propose_params: { params: { advance_bps: 5000, discount_bps: 100, bond_cover_bps: 15000, did_cap_bps: 0, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 } } },
    sender: CAROL,
  },
  {
    name: "vault apply_params",
    kind: "tab-vault",
    msg: { apply_params: {} },
    sender: DAVE,
    world: (w) => {
      w.vaultConfig["pending_params"] = { params: { advance_bps: 8000, discount_bps: 200, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 }, eta: NOW - 1, proposed_by: CURATION };
    },
  },
  { name: "vault apply_params with nothing proposed", kind: "tab-vault", msg: { apply_params: {} }, sender: DAVE },
  {
    name: "vault cancel_params",
    kind: "tab-vault",
    msg: { cancel_params: {} },
    sender: CURATION,
    world: (w) => {
      w.vaultConfig["pending_params"] = { params: { advance_bps: 8000, discount_bps: 200, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 }, eta: NOW + 60, proposed_by: CURATION };
    },
  },
  { name: "vault transfer", kind: "tab-vault", msg: { transfer: { recipient: DAVE, amount: "1000" } }, sender: CAROL },
  { name: "vault transfer to the vault itself", kind: "tab-vault", msg: { transfer: { recipient: VAULT_CONTRACT, amount: "1000" } }, sender: CAROL },
  { name: "vault send", kind: "tab-vault", msg: { send: { contract: ROUNDS, amount: "1000", msg: "e30=" } }, sender: CAROL },
  { name: "vault increase_allowance", kind: "tab-vault", msg: { increase_allowance: { spender: DAVE, amount: "5000", expires: { at_height: 9_000_000 } } }, sender: CAROL },
  { name: "vault decrease_allowance", kind: "tab-vault", msg: { decrease_allowance: { spender: DAVE, amount: "5000", expires: null } }, sender: CAROL },
  { name: "vault transfer_from", kind: "tab-vault", msg: { transfer_from: { owner: CAROL, recipient: DAVE, amount: "1000" } }, sender: DAVE },
  { name: "vault send_from", kind: "tab-vault", msg: { send_from: { owner: CAROL, contract: ROUNDS, amount: "1000", msg: "e30=" } }, sender: DAVE },

  // ------------------------------------------------------------------ tab-rounds
  {
    name: "rounds create_round",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 1,
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "December community clean-up",
        purpose_hash: hash("purpose"),
      },
    },
  },
  {
    name: "rounds create_round with bad approvers",
    kind: "tab-rounds",
    funds: [{ denom: "umec", amount: "5" }, { denom: "uusdt", amount: "5" }],
    msg: {
      create_round: {
        region: "Kenya",
        denom: "umec",
        approvers: [BOB, FRANK, NEWCOMER],
        quorum: 3,
        approve_by: NOW + 7_200,
        pay_by: NOW + 3_600,
        refund_to: CAROL,
        title: "x",
        purpose_hash: hash("purpose"),
      },
    },
  },
  { name: "rounds fund", kind: "tab-rounds", msg: { fund: { round_id: 1 } }, funds: umec("50000000"), sender: CAROL },
  { name: "rounds propose_split", kind: "tab-rounds", msg: { propose_split: { round_id: 2, records_hash: hash("records v3"), draft_hash: hash("draft v3") } } },
  {
    name: "rounds append_lines",
    kind: "tab-rounds",
    msg: {
      append_lines: {
        round_id: 1,
        lines: [
          { address: CAROL, amount: "120000000", note_hash: hash("note carol") },
          { address: DAVE, amount: "50000000", note_hash: hash("note dave") },
        ],
      },
    },
  },
  {
    name: "rounds append_lines with ineligible payees",
    kind: "tab-rounds",
    msg: {
      append_lines: {
        round_id: 1,
        lines: [
          { address: SLEEPER, amount: "10", note_hash: hash("a") },
          { address: ABROAD, amount: "10", note_hash: hash("b") },
          { address: LOWKYC, amount: "10", note_hash: hash("c") },
          { address: NEWCOMER, amount: "0", note_hash: "ab" },
          { address: BOB, amount: "10", note_hash: hash("d") },
          { address: FRANK, amount: "10", note_hash: hash("e") },
        ],
      },
    },
    world: (w) => {
      const round = w.rounds[1];
      if (round !== undefined) round["min_kyc"] = 2;
    },
  },
  {
    name: "rounds seal_split",
    kind: "tab-rounds",
    msg: { seal_split: { round_id: 1 } },
    world: (w) => {
      w.lines[1] = w.lines[2]?.slice(0, 2) ?? [];
    },
  },
  { name: "rounds approve_split", kind: "tab-rounds", msg: { approve_split: { round_id: 2, split_hash: "" } }, sender: BOB },
  {
    name: "rounds approve_split of one line",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 2, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      w.lines[2] = w.lines[2]?.slice(0, 1) ?? [];
      const round = w.rounds[2];
      if (round !== undefined) Object.assign(round, { line_count: 1 });
    },
  },
  { name: "rounds approve_split with the wrong hash", kind: "tab-rounds", msg: { approve_split: { round_id: 2, split_hash: hash("something else") } }, sender: BOB },
  {
    name: "rounds approve_split when a line changed after sealing",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 2, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      const lines = w.lines[2]?.map((line) => ({ ...line }));
      if (lines?.[1] !== undefined) lines[1]["amount"] = "50000001";
      if (lines !== undefined) w.lines[2] = lines;
    },
  },
  { name: "rounds revoke_approval", kind: "tab-rounds", msg: { revoke_approval: { round_id: 2 } }, sender: BOB },
  { name: "rounds pay", kind: "tab-rounds", msg: { pay: { round_id: 3, limit: null } }, sender: CAROL },
  { name: "rounds pay with a limit", kind: "tab-rounds", msg: { pay: { round_id: 3, limit: 1 } }, sender: CAROL },
  { name: "rounds pay when an ME ID read fails", kind: "tab-rounds", msg: { pay: { round_id: 3 } }, sender: CAROL, meIds: { [DAVE]: "fail" } },
  {
    name: "rounds close_round after every line is paid",
    kind: "tab-rounds",
    msg: { close_round: { round_id: 3 } },
    sender: CAROL,
    world: (w) => {
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { cursor: 3, processed: 3, paid: "200000000", skipped: "0" });
    },
  },
  {
    name: "rounds close_round early with a skipped line",
    kind: "tab-rounds",
    msg: { close_round: { round_id: 3 } },
    sender: CAROL,
    world: (w) => {
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { cursor: 3, processed: 3, paid: "170000000", skipped: "30000000" });
    },
  },
  {
    name: "rounds close_round at the payout deadline with a skipped and a pending line",
    kind: "tab-rounds",
    msg: { close_round: { round_id: 3 } },
    sender: CAROL,
    now: NOW + 7_200,
    world: (w) => {
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { cursor: 2, processed: 2, paid: "120000000", skipped: "30000000" });
    },
  },
  {
    name: "rounds pay_lines retries a skipped line and passes over a paid one",
    kind: "tab-rounds",
    msg: { pay_lines: { round_id: 3, indices: [2, 0, 1] } },
    sender: CAROL,
    world: (w) => {
      w.lines[3] = (w.lines[3] ?? []).map((line, index) =>
        index === 0 ? { ...line, state: "paid" } : index === 2 ? { ...line, state: { skipped: { reason: "inactive" } } } : line,
      );
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { processed: 2, paid: "120000000", skipped: "30000000" });
    },
  },
  {
    name: "rounds pay_lines when every named line is paid",
    kind: "tab-rounds",
    msg: { pay_lines: { round_id: 3, indices: [0] } },
    sender: CAROL,
    world: (w) => {
      w.lines[3] = (w.lines[3] ?? []).map((line, index) => (index === 0 ? { ...line, state: "paid" } : line));
    },
  },
  { name: "rounds pay_lines with a repeated and a missing index", kind: "tab-rounds", msg: { pay_lines: { round_id: 3, indices: [1, 1, 7] } }, sender: CAROL },
  { name: "rounds pay_lines with no index", kind: "tab-rounds", msg: { pay_lines: { round_id: 3, indices: [] } }, sender: CAROL },
  {
    name: "rounds pay passes over lines pay_lines already processed",
    kind: "tab-rounds",
    msg: { pay: { round_id: 3, limit: 1 } },
    sender: CAROL,
    world: (w) => {
      w.lines[3] = (w.lines[3] ?? []).map((line, index) => (index === 0 ? { ...line, state: "paid" } : line));
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { processed: 1, paid: "120000000" });
    },
  },
  { name: "rounds pay with a limit out of range", kind: "tab-rounds", msg: { pay: { round_id: 3, limit: 0 } }, sender: CAROL },
  { name: "rounds pay after the payout deadline", kind: "tab-rounds", msg: { pay: { round_id: 3 } }, sender: CAROL, now: NOW + 7_200 },
  {
    name: "rounds pay with nothing pending",
    kind: "tab-rounds",
    msg: { pay: { round_id: 3 } },
    sender: CAROL,
    world: (w) => {
      w.lines[3] = (w.lines[3] ?? []).map((line) => ({ ...line, state: "paid" }));
      const round = w.rounds[3];
      if (round !== undefined) Object.assign(round, { cursor: 3, processed: 3, paid: "200000000" });
    },
  },
  {
    name: "rounds approve_split drops a stale earlier approval",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 2, split_hash: "" } },
    sender: BOB,
    meIds: { [ALICE]: { found: true, record: { did: DID_ALICE, address: ALICE, status: "inactive", kyc_level: 2, region: "me_earth" } } },
  },
  {
    name: "rounds approve_split from an address that now holds another ME ID",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 2, split_hash: "" } },
    sender: BOB,
    meIds: { [BOB]: { found: true, record: { did: "2612129581999", address: BOB, status: "active", kyc_level: 2, region: "me_earth" } } },
  },
  { name: "rounds fund after the approval deadline", kind: "tab-rounds", msg: { fund: { round_id: 4 } }, funds: umec("1000000"), sender: CAROL },
  {
    name: "rounds fund of a round that returns its pool pro rata",
    kind: "tab-rounds",
    msg: { fund: { round_id: 1 } },
    funds: umec("50000000"),
    sender: CAROL,
    world: (w) => {
      roundsV040(w);
      Object.assign(w.rounds[1] ?? {}, { return_rule: "pro_rata", funders: 1 });
      w.contributions[1] = [{ funder: ALICE, amount: "200000000", returned: null, returned_to: null }];
    },
  },
  {
    name: "rounds fund of a pro rata round that holds its most contributors",
    kind: "tab-rounds",
    msg: { fund: { round_id: 1 } },
    funds: umec("50000000"),
    sender: CAROL,
    world: (w) => {
      roundsV040(w);
      const others = Array.from({ length: 49 }, (_, i) => ({ funder: addr(`funder ${i}`), amount: "1", returned: null, returned_to: null }));
      Object.assign(w.rounds[1] ?? {}, { return_rule: "pro_rata", funders: 50, pool: "200000049" });
      w.contributions[1] = [{ funder: ALICE, amount: "200000000", returned: null, returned_to: null }, ...others];
    },
  },
  {
    name: "rounds close_round of a pro rata round with a skipped line",
    kind: "tab-rounds",
    msg: { close_round: { round_id: 3 } },
    sender: CAROL,
    now: NOW + 7_200,
    world: (w) => {
      roundsV040(w);
      Object.assign(w.rounds[3] ?? {}, { cursor: 3, processed: 3, paid: "170000000", skipped: "30000000", pool: "300000000", return_rule: "pro_rata", funders: 3 });
      w.contributions[3] = [
        { funder: ALICE, amount: "200000000", returned: null, returned_to: null },
        { funder: CAROL, amount: "70000000", returned: null, returned_to: null },
        { funder: DAVE, amount: "30000000", returned: null, returned_to: null },
      ];
    },
  },
  {
    name: "rounds cancel_round of a pro rata round",
    kind: "tab-rounds",
    msg: { cancel_round: { round_id: 1 } },
    world: (w) => {
      roundsV040(w);
      Object.assign(w.rounds[1] ?? {}, { pool: "250000000", return_rule: "pro_rata", funders: 2 });
      w.contributions[1] = [
        { funder: ALICE, amount: "200000000", returned: null, returned_to: null },
        { funder: CAROL, amount: "50000000", returned: null, returned_to: null },
      ];
    },
  },
  {
    name: "rounds cancel_round of a pro rata round whose contributions cannot be read",
    kind: "tab-rounds",
    msg: { cancel_round: { round_id: 1 } },
    world: (w) => {
      roundsV040(w);
      Object.assign(w.rounds[1] ?? {}, { return_rule: "pro_rata", funders: 1 });
    },
  },
  {
    name: "rounds create_round outside the deadline caps with one approver",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        denom: "umec",
        approvers: [BOB],
        quorum: 1,
        approve_by: NOW + 91 * 86_400,
        pay_by: NOW + 91 * 86_400 + 30,
        refund_to: ROUNDS,
        title: "   ",
        purpose_hash: hash("purpose"),
      },
    },
  },
  {
    name: "rounds create_round with a one-hour pay window",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 2,
        denom: "umec",
        approvers: [BOB, CAROL, DAVE],
        quorum: 2,
        approve_by: NOW + 86_400,
        pay_by: NOW + 86_400 + 3_600,
        refund_to: ALICE,
        title: "Water point repairs",
        purpose_hash: hash("purpose"),
      },
    },
  },
  { name: "rounds close_round without quorum", kind: "tab-rounds", msg: { close_round: { round_id: 4 } }, sender: CAROL },
  { name: "rounds close_round too early", kind: "tab-rounds", msg: { close_round: { round_id: 1 } }, sender: CAROL },
  { name: "rounds cancel_round", kind: "tab-rounds", msg: { cancel_round: { round_id: 1 } } },
  { name: "rounds cancel_round by a stranger", kind: "tab-rounds", msg: { cancel_round: { round_id: 3 } }, sender: CAROL },
  { name: "rounds pay without a block time", kind: "tab-rounds", msg: { pay: { round_id: 3 } }, sender: CAROL, now: null },

  // ------------------------------------------------------------------ tab-rounds: Merkle mode
  {
    name: "rounds create_round in Merkle mode",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 1,
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "Regional clean-up, 5,000 volunteers",
        purpose_hash: hash("purpose"),
        mode: "merkle",
      },
    },
  },
  {
    name: "rounds create_round in lines mode, named",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "December community clean-up",
        purpose_hash: hash("purpose"),
        mode: "lines",
      },
    },
  },
  {
    name: "rounds seal_tree checked against the published tree",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
  },
  {
    name: "rounds seal_tree without a tree reader",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex.toUpperCase(), line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
    noTrees: true,
  },
  {
    name: "rounds seal_tree with no tree published",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
    world: (w) => {
      delete w.trees[5];
    },
  },
  {
    name: "rounds seal_tree when the tree read fails",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
    world: (w) => {
      w.trees[5] = "fail";
    },
  },
  {
    name: "rounds seal_tree whose count and total do not match the tree",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: 4, total: "160000000" } },
  },
  {
    name: "rounds seal_tree when the published tree is tampered with",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
    world: (w) => {
      const doc = w.trees[5] as { lines: { amount: string }[] };
      w.trees[5] = { ...doc, lines: doc.lines.map((line, index) => (index === 4 ? { ...line, amount: "10000001" } : line)) };
    },
  },
  {
    name: "rounds seal_tree for another split version",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString() } },
    world: (w) => {
      const round = w.rounds[5];
      if (round !== undefined) round["split_version"] = 2;
    },
  },
  {
    name: "rounds seal_tree on a lines round with no lines, above the pool",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 1, root: "ab", line_count: 0, total: "900000000" } },
  },
  {
    name: "rounds seal_tree with a zero total by a stranger",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: 70_000, total: "0" } },
    sender: CAROL,
  },
  {
    name: "rounds seal_tree of a version 2 tree checked against the published tree",
    kind: "tab-rounds",
    msg: sealTreeMessage(TREE_5_V2),
    world: (w) => {
      roundsV040(w);
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds seal_tree of a version 2 root that does not commit to the stated total",
    kind: "tab-rounds",
    msg: { seal_tree: { ...sealTreeMessage(TREE_5_V2).seal_tree, total: (TREE_5_V2.total - 1n).toString() } },
    world: (w) => {
      roundsV040(w);
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds seal_tree of a version 2 tree without its top hash",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 2 } },
    world: roundsV040,
  },
  {
    name: "rounds seal_tree of an unknown tree version",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 3 } },
    world: roundsV040,
  },
  {
    name: "rounds seal_tree of a version 1 seal over a published version 2 tree",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString() } },
    world: (w) => {
      roundsV040(w);
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds approve_split of a version 2 tree",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 6, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      roundsV040(w);
      w.rounds[6] = merkleRound(6, TREE_6_V2, { status: "sealed", approvals: 1, tree_version: 2 });
      w.trees[6] = treeDocument(TREE_6_V2);
    },
  },
  {
    name: "rounds approve_split of a version 2 round served its lines as a version 1 tree",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 6, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      roundsV040(w);
      w.rounds[6] = merkleRound(6, TREE_6_V2, { status: "sealed", approvals: 1, tree_version: 2 });
    },
  },
  {
    name: "rounds claim two leaves of a version 2 tree",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7_V2, 0), claimOf(TREE_7_V2, 1)] } },
    sender: CAROL,
    world: (w) => {
      roundsV040(w);
      w.rounds[7] = merkleRound(7, TREE_7_V2, { status: "approved", approvals: 2, processed: 1, skipped: "20000000", tree_version: 2 });
      w.trees[7] = treeDocument(TREE_7_V2);
    },
  },
  {
    name: "rounds claim with version 1 proofs on a version 2 round",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0)] } },
    sender: CAROL,
    world: (w) => {
      roundsV040(w);
      w.rounds[7] = merkleRound(7, TREE_7_V2, { status: "approved", approvals: 2, processed: 1, skipped: "20000000", tree_version: 2 });
    },
  },
  { name: "rounds approve_split of a Merkle tree", kind: "tab-rounds", msg: { approve_split: { round_id: 6, split_hash: "" } }, sender: BOB },
  { name: "rounds approve_split of a Merkle tree without a tree reader", kind: "tab-rounds", msg: { approve_split: { round_id: 6, split_hash: "" } }, sender: BOB, noTrees: true },
  {
    name: "rounds approve_split of a Merkle tree whose published tree pays someone else",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 6, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      // A whole, self-consistent tree that pays Frank instead of Dave: it rebuilds, but not to the sealed root.
      const swapped = buildMerkleTree({ roundId: 6, splitVersion: 2, lines: MERKLE_LINES.map((line, index) => (index === 1 ? { ...line, address: FRANK } : line)) });
      if (swapped.ok) w.trees[6] = treeDocument(swapped.value);
    },
  },
  {
    name: "rounds approve_split of a Merkle tree whose published lines were edited",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 6, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      const doc = w.trees[6] as { lines: { amount: string }[] };
      w.trees[6] = { ...doc, lines: doc.lines.map((line, index) => (index === 0 ? { ...line, amount: "70000000" } : line)) };
    },
  },
  {
    name: "rounds approve_split of a Merkle tree served for another round",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 6, split_hash: "" } },
    sender: BOB,
    world: (w) => {
      w.trees[6] = w.trees[7];
    },
  },
  {
    name: "rounds approve_split of a 300-line Merkle tree shows a bounded sample",
    kind: "tab-rounds",
    msg: { approve_split: { round_id: 8, split_hash: "" } },
    sender: BOB,
    meIds: Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [
        crowdAddress(index),
        { found: true, record: { did: crowdDid(index), address: crowdAddress(index), status: "active", kyc_level: index % 50 === 0 ? 0 : 2, region: "me_earth" } },
      ]),
    ) as Record<string, MeIdLookup>,
  },
  { name: "rounds claim two leaves", kind: "tab-rounds", msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0), claimOf(TREE_7, 1)] } }, sender: CAROL },
  {
    name: "rounds claim skips an ineligible payee and retries a skipped one",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 2), claimOf(TREE_7, 3), claimOf(TREE_7, 4)] } },
    sender: NEWCOMER,
  },
  {
    name: "rounds claim with a proof that does not lead to the root",
    kind: "tab-rounds",
    msg: {
      claim: {
        round_id: 7,
        claims: [claimOf(TREE_7, 0), { ...claimOf(TREE_7, 1), amount: "60000000" }, { ...claimOf(TREE_7, 2), proof: claimOf(TREE_7, 2).proof.slice(1) }],
      },
    },
    sender: CAROL,
  },
  {
    name: "rounds claim with an uppercase note hash and proof",
    kind: "tab-rounds",
    msg: {
      claim: {
        round_id: 7,
        claims: [{ ...claimOf(TREE_7, 1), note_hash: claimOf(TREE_7, 1).note_hash.toUpperCase(), proof: claimOf(TREE_7, 1).proof.map((item) => item.toUpperCase()) }],
      },
    },
    sender: DAVE,
  },
  {
    name: "rounds claim passes over a paid leaf",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0), claimOf(TREE_7, 1)] } },
    sender: CAROL,
    world: (w) => {
      w.claimStates[7] = { ...w.claimStates[7], 0: "paid" };
      const round = w.rounds[7];
      if (round !== undefined) Object.assign(round, { processed: 2, paid: "60000000" });
    },
  },
  {
    name: "rounds claim when every named leaf is paid",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0)] } },
    sender: CAROL,
    world: (w) => {
      w.claimStates[7] = { ...w.claimStates[7], 0: "paid" };
    },
  },
  {
    name: "rounds claim past the sealed total",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0), claimOf(TREE_7, 1)] } },
    sender: CAROL,
    world: (w) => {
      const round = w.rounds[7];
      if (round !== undefined) Object.assign(round, { processed: 3, paid: "110000000", skipped: "20000000" });
    },
  },
  {
    name: "rounds claim with a repeated leaf, a missing leaf and a module account",
    kind: "tab-rounds",
    msg: {
      claim: {
        round_id: 7,
        claims: [claimOf(TREE_7, 0), claimOf(TREE_7, 0), { ...claimOf(TREE_7, 1), index: 9 }, { ...claimOf(TREE_7, 4), address: moduleAccountAddress("distribution") }],
      },
    },
    sender: CAROL,
  },
  {
    name: "rounds claim when an ME ID read fails",
    kind: "tab-rounds",
    msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0), claimOf(TREE_7, 1)] } },
    sender: CAROL,
    meIds: { [DAVE]: "fail" },
  },
  { name: "rounds claim after the payout deadline", kind: "tab-rounds", msg: { claim: { round_id: 7, claims: [claimOf(TREE_7, 0)] } }, sender: CAROL, now: NOW + 7_200 },
  {
    name: "rounds claim of 51 leaves",
    kind: "tab-rounds",
    msg: { claim: { round_id: 8, claims: Array.from({ length: 51 }, (_, index) => claimOf(TREE_8, index)) } },
    sender: CAROL,
  },
  { name: "rounds claim from a lines round", kind: "tab-rounds", msg: { claim: { round_id: 3, claims: [claimOf(TREE_7, 0)] } }, sender: CAROL },
  { name: "rounds pay from a Merkle round", kind: "tab-rounds", msg: { pay: { round_id: 7 } }, sender: CAROL },
  { name: "rounds pay_lines from a Merkle round", kind: "tab-rounds", msg: { pay_lines: { round_id: 7, indices: [0] } }, sender: CAROL },
  {
    name: "rounds append_lines to a Merkle round",
    kind: "tab-rounds",
    msg: { append_lines: { round_id: 5, lines: [{ address: CAROL, amount: "120000000", note_hash: hash("note carol") }] } },
  },
  { name: "rounds seal_split of a Merkle round", kind: "tab-rounds", msg: { seal_split: { round_id: 5 } } },
  { name: "rounds close_round of a Merkle round with a skipped leaf", kind: "tab-rounds", msg: { close_round: { round_id: 7 } }, sender: CAROL },
  { name: "book add_agent without a block time", kind: "tab-book", msg: { add_agent: { agent: AGENT, pubkey: AGENT_PUBKEY, caps: [], expiry: NOW - 1, label: "late", signature: agentConsent(DID_ALICE) } }, now: null },
  { name: "book remove_counterparty", kind: "tab-book", msg: { remove_counterparty: { denom: "umec", service_id: "nope.service" } } },
  { name: "book remove_counterparty with an unsettled tab, an open dispute and a live authorisation", kind: "tab-book", msg: { remove_counterparty: { denom: "umec", service_id: "tab.demo.a" } } },
  { name: "book remove_counterparty still in the history ring", kind: "tab-book", msg: { remove_counterparty: { denom: "umec", service_id: "other.verify" } } },
  { name: "book remove_counterparty whose authorisation expired", kind: "tab-book", msg: { remove_counterparty: { denom: "umec", service_id: "old.service" } } },
  {
    name: "book remove_counterparty authorised only by a revoked agent",
    kind: "tab-book",
    msg: { remove_counterparty: { denom: "umec", service_id: "tab.demo.a" } },
    world: (w) => {
      const agent = w.agents[0];
      if (agent !== undefined) agent["revoked"] = true;
      const tab = w.tabs[0];
      if (tab !== undefined) tab["settled_seq"] = 6;
      w.disputes = {};
    },
  },
  { name: "book set_vault proposes", kind: "tab-book", msg: { set_vault: { vault: VAULT } }, sender: CURATION, world: (w) => { w.bookConfig["pending_vault"] = { vault: DAVE, eta: NOW + 60 }; } },
  { name: "book accept_vault", kind: "tab-book", msg: { accept_vault: {} }, sender: CAROL, world: (w) => { w.bookConfig["pending_vault"] = { vault: VAULT, eta: NOW - 1 }; } },
  { name: "book accept_vault too early", kind: "tab-book", msg: { accept_vault: {} }, sender: CAROL, world: (w) => { w.bookConfig["pending_vault"] = { vault: VAULT, eta: NOW + 60 }; } },
  { name: "book cancel_vault", kind: "tab-book", msg: { cancel_vault: {} }, sender: CURATION, world: (w) => { w.bookConfig["pending_vault"] = { vault: VAULT, eta: NOW + 60 }; } },
  { name: "book cancel_vault by a stranger with nothing proposed", kind: "tab-book", msg: { cancel_vault: {} }, sender: CAROL },
  {
    name: "book open_dispute on a tab with no open dispute",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("again") } },
    funds: umec("300000"),
    world: (w) => {
      w.disputes = {};
    },
  },
  {
    name: "book settle a service that collects at a Tab contract",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: (w) => {
      const service = w.services["tab.demo.a"];
      if (service !== undefined) service["collections"] = [{ denom: "umec", address: BOND }];
    },
  },
  { name: "book register_owner without a block time needs none", kind: "tab-book", msg: { register_owner: {} }, sender: ERIN, now: null },

  // ------------------------------------------------------------------ cannot explain
  { name: "cannot: unknown network", kind: "tab-book", msg: { unfreeze: {} }, chainId: "elsewhere-1" },
  { name: "cannot: address is not Tab's contract", kind: "tab-book", msg: { unfreeze: {} }, contract: COLLECTOR },
  { name: "cannot: kind does not match the address", kind: "tab-rounds", msg: { unfreeze: {} }, contract: BOOK },
  { name: "cannot: unknown message", kind: "tab-book", msg: { withdraw_everything: { to: DAVE } } },
  { name: "cannot: extra field", kind: "tab-book", msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4, tip: "5" } }, funds: umec("800000") },
  { name: "cannot: two messages in one", kind: "tab-book", msg: { unfreeze: {}, freeze: {} } },
  { name: "cannot: a fractional number", kind: "tab-rounds", msg: { pay: { round_id: 1.5 } } },
  { name: "cannot: a number beyond 2^53", kind: "tab-rounds", msg: { pay: { round_id: 2 ** 60 } } },
  { name: "cannot: amount as a number", kind: "tab-bond", msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: 5 } } },
  { name: "cannot: amount with a leading zero", kind: "tab-bond", msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "05" } } },
  { name: "cannot: negative amount", kind: "tab-bond", msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "-5" } } },
  { name: "cannot: bad sender", kind: "tab-book", msg: { unfreeze: {} }, sender: "me1invalid" },
  { name: "cannot: zero funds", kind: "tab-book", msg: { prepay: { service_id: "tab.demo.a", ref: "r1" } }, funds: umec("0") },
  { name: "cannot: a change of an unknown kind", kind: "tab-registry", msg: { queue_change: { target: { config: {} }, change: { set_everything: {} } } } },
  { name: "cannot: not an object", kind: "tab-book", msg: ["settle"] },

  // ------------------------------------------------------------------ reads that fail, and the batch form of a settlement
  {
    name: "rounds append_lines when the round read fails",
    kind: "tab-rounds",
    msg: { append_lines: { round_id: 1, lines: [{ address: CAROL, amount: "120000000", note_hash: hash("note carol") }] } },
    failing: ["round"],
  },
  {
    name: "vault recover_dispute when the vault settings cannot be read",
    kind: "tab-vault",
    msg: { recover_dispute: { did: DID_ALICE, service_id: "tab.demo.a", seq: 5 } },
    sender: DAVE,
    failing: ["config"],
    world: (w) => {
      const dispute = Object.values(w.disputes)[0];
      if (dispute !== undefined) Object.assign(dispute, { status: "refunded", financed: true });
    },
  },
  { name: "vault write_down when the vault settings cannot be read", kind: "tab-vault", msg: { write_down: { did: DID_ALICE, service_id: "tab.demo.a", seq: 3 } }, sender: DAVE, failing: ["config"] },
  {
    name: "book settle_batch of a service that collects at a Tab contract",
    kind: "tab-book",
    msg: { settle_batch: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
    world: (w) => {
      const service = w.services["tab.demo.a"];
      if (service !== undefined) service["collections"] = [{ denom: "umec", address: BOND }];
    },
  },
  {
    name: "book settle_batch of a financed tab",
    kind: "tab-book",
    msg: { settle_batch: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
    world: (w) => {
      w.bookConfig["vault"] = VAULT;
      const tab = w.tabs[0];
      if (tab !== undefined) tab["financed_seq"] = 3;
    },
  },
  // ------------------------------------------------------------------ the rules version 2 changed, on each version
  {
    name: "book settle on tab-book 0.6.0 keeps the cover pool's share of the fee",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: withCredit,
  },
  {
    name: "book settle of a tab the cover pool paid, on tab-book 0.6.0",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: all(withCredit, (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) tab["covered"] = "300000";
    }),
  },
  {
    name: "book settle_batch of a tab the cover pool paid, on tab-book 0.6.0",
    kind: "tab-book",
    msg: { settle_batch: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } },
    funds: umec("800000"),
    world: all(withCredit, (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) tab["covered"] = "300000";
    }),
  },
  {
    name: "book settle when the book's version cannot be read",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: all(withCredit, (w) => {
      w.versions[BOOK] = "fail";
    }),
  },
  {
    name: "book settle on a host that cannot read versions, judged 0.6.0 from the book's settings",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: withCredit,
    noVersions: true,
  },
  {
    name: "book settle on a host that cannot read versions, judged 0.5.0 from the book's settings",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: withCreditOn050,
    noVersions: true,
  },
  {
    name: "book settle on a host that cannot read versions or the book's settings",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: withCredit,
    noVersions: true,
    failing: ["config"],
  },
  {
    name: "book settle on a book newer than this sheet knows",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: all(withCredit, (w) => {
      w.versions[BOOK] = { contract: "tab-book", version: "0.7.0" };
    }),
  },
  {
    name: "book settle where the book's address reports another contract",
    kind: "tab-book",
    msg: { settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    funds: umec("800000"),
    world: (w) => {
      w.versions[BOOK] = { contract: "tab-bond", version: "0.4.0" };
    },
  },
  { name: "book prepay on tab-book 0.6.0", kind: "tab-book", msg: { prepay: { service_id: "tab.demo.a", ref: "x402:abc-1" } }, funds: umec("100000"), sender: CAROL, world: withCredit },
  {
    name: "book open_dispute on tab-book 0.5.0, the tab's first",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
    world: noOpenDispute,
  },
  {
    name: "book open_dispute on tab-book 0.6.0, the tab's first",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
    world: all(bookV060, noOpenDispute),
  },
  {
    name: "book open_dispute on tab-book 0.6.0 soon after losing one",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
    world: all(bookV060, noOpenDispute, (w) => {
      const alice = w.owners.find((owner) => owner["did"] === DID_ALICE);
      if (alice !== undefined) alice["lost_dispute_at"] = NOW - 100;
    }),
  },
  {
    name: "book open_dispute on tab-book 0.6.0 after the cooldown of a lost one",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
    world: all(bookV060, noOpenDispute, (w) => {
      const alice = w.owners.find((owner) => owner["did"] === DID_ALICE);
      if (alice !== undefined) alice["lost_dispute_at"] = NOW - 600;
    }),
  },
  {
    name: "book open_dispute when the book's version cannot be read",
    kind: "tab-book",
    msg: { open_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 6, reason_hash: hash("not delivered") } },
    funds: umec("300000"),
    world: all(noOpenDispute, (w) => {
      w.versions[BOOK] = "fail";
    }),
  },
  { name: "book accept_dispute on tab-book 0.6.0", kind: "tab-book", msg: { accept_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } }, sender: OPERATOR, now: NOW - 20, world: bookV060 },
  {
    name: "book escalate_dispute on tab-book 0.6.0",
    kind: "tab-book",
    msg: { escalate_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    world: all(bookV060, disputeIs("contested", { deadline: NOW + 60 })),
  },
  {
    name: "book escalate_dispute of a financed delivery on tab-book 0.6.0",
    kind: "tab-book",
    msg: { escalate_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    world: all(bookV060, disputeIs("contested", { deadline: NOW + 60, financed: true })),
  },
  {
    name: "book escalate_dispute when the book's version cannot be read",
    kind: "tab-book",
    msg: { escalate_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    world: all(disputeIs("contested", { deadline: NOW + 60 }), (w) => {
      w.versions[BOOK] = "fail";
    }),
  },
  {
    name: "book rule_dispute for the owner on tab-book 0.6.0",
    kind: "tab-book",
    msg: { rule_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5, for_owner: true } },
    sender: CURATION,
    world: all(bookV060, disputeIs("escalated", { deadline: NOW + 60 })),
  },
  {
    name: "book rule_dispute for the service on tab-book 0.6.0",
    kind: "tab-book",
    msg: { rule_dispute: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5, for_owner: false } },
    sender: CURATION,
    world: all(bookV060, disputeIs("escalated", { deadline: NOW + 60 })),
  },
  {
    name: "book resolve_expired with a silent curation on tab-book 0.5.0",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: disputeIs("escalated", { amount: "300001" }),
  },
  {
    name: "book resolve_expired with a silent curation on tab-book 0.6.0 splits the escrow",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: all(bookV060, disputeIs("escalated", { amount: "300001" })),
  },
  {
    name: "book resolve_expired with a silent curation on a financed delivery, tab-book 0.6.0",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: all(bookV060, disputeIs("escalated", { amount: "300001", financed: true })),
  },
  {
    name: "book resolve_expired with a silent curation when the book's version cannot be read",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: all(disputeIs("escalated", { amount: "300001" }), (w) => {
      w.versions[BOOK] = "fail";
    }),
  },
  {
    name: "book resolve_expired with a silent owner on tab-book 0.6.0",
    kind: "tab-book",
    msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } },
    sender: CAROL,
    world: all(bookV060, disputeIs("contested")),
  },
  { name: "book resolve_expired with a silent service on tab-book 0.6.0", kind: "tab-book", msg: { resolve_expired: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", seq: 5 } }, sender: CAROL, world: bookV060 },
  { name: "book set_vault on tab-book 0.6.0", kind: "tab-book", msg: { set_vault: { vault: VAULT } }, sender: CURATION, world: bookV060 },
  {
    name: "book set_vault on tab-book 0.6.0 under a migrate delay longer than the bond's wait",
    kind: "tab-book",
    msg: { set_vault: { vault: VAULT } },
    sender: CURATION,
    world: all(bookV060, (w) => {
      w.registryConfig["migrate_delay_secs"] = 35 * 86_400;
    }),
  },
  {
    name: "book set_vault on tab-book 0.5.0 under a timelock longer than the bond's wait",
    kind: "tab-book",
    msg: { set_vault: { vault: VAULT } },
    sender: CURATION,
    world: (w) => {
      w.registryConfig["timelock_secs"] = 20 * 86_400;
    },
  },
  {
    name: "book set_vault when the book's version cannot be read",
    kind: "tab-book",
    msg: { set_vault: { vault: VAULT } },
    sender: CURATION,
    world: (w) => {
      w.registryConfig["migrate_delay_secs"] = 35 * 86_400;
      w.versions[BOOK] = "fail";
    },
  },
  {
    name: "book return_credit on tab-book 0.6.0",
    kind: "tab-book",
    msg: { return_credit: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    funds: umec("250000"),
    sender: OPERATOR,
    world: bookV060,
  },
  { name: "book fund_cover on tab-book 0.5.0", kind: "tab-book", msg: { fund_cover: {} }, funds: umec("1000000"), sender: CAROL, world: withCreditOn050 },
  { name: "book claim_cover on tab-book 0.5.0", kind: "tab-book", msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } }, sender: OPERATOR, world: withCreditOn050 },
  {
    name: "book claim_cover on tab-book 0.6.0 with nothing left to cover",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) tab["covered"] = "800000";
    }),
  },
  {
    name: "book claim_cover on tab-book 0.6.0 from a nearly empty pool",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      w.coverPools["umec"] = "1000";
    }),
  },
  {
    name: "book claim_cover for a tab of the person who owns the service",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      Object.assign(w.services["tab.demo.a"] ?? {}, { owner_did: DID_ALICE });
    }),
  },
  {
    name: "book claim_cover for a delinquent tab with a service that is not curated",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      Object.assign(w.services["tab.demo.a"] ?? {}, { tier: "permissionless" });
    }),
  },
  {
    name: "book claim_cover for a service whose owner ME ID is unknown",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      Object.assign(w.services["tab.demo.a"] ?? {}, { owner_did: "" });
    }),
  },
  {
    name: "book claim_cover on a tab with more deliveries than one claim reads",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: pastTheReadCap((seq) => ({ amount: "1000", units: 1, unit_price: "1000", at: NOW - 7_200 + seq, settle_by: NOW - 3_600 + seq, dispute_by: NOW - 3_700 + seq })),
  },
  {
    name: "book claim_cover on a tab whose oldest 1,000 deliveries already reach the baseline",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: pastTheReadCap((seq) => ({ amount: "30000", units: 1, unit_price: "30000", at: NOW - 7_200 + seq, settle_by: NOW - 3_600 + seq, dispute_by: NOW - 3_700 + seq })),
  },
  {
    name: "book claim_cover on a tab whose oldest 1,000 deliveries are all disputed",
    kind: "tab-book",
    msg: { claim_cover: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec" } },
    sender: OPERATOR,
    world: pastTheReadCap((seq) => ({ amount: "1000", units: 1, unit_price: "1000", state: "disputed", at: NOW - 7_200 + seq, settle_by: NOW - 3_600 + seq, dispute_by: NOW - 3_700 + seq })),
  },
  {
    name: "book set_terms on tab-book 0.5.0",
    kind: "tab-book",
    msg: {
      set_terms: {
        terms: {
          registry: REGISTRY,
          bond: BOND,
          curation: CURATION,
          treasury: TREASURY_ADDRESS,
          protocol_fee_bps: 50,
          cover_share_bps: 5000,
          claim_max_age_secs: 300,
          response_window_secs: 120,
          escalation_window_secs: 120,
          ruling_window_secs: 300,
          dispute_cap_bps: 2000,
          max_open_disputes: 16,
          lost_dispute_cooldown_secs: 600,
          credit: [],
          growth_factor_bps: 5000,
          ramp_secs: 1800,
          min_settlement_window_secs: 300,
          min_dispute_window_secs: 240,
        },
      },
    },
    sender: REGISTRY,
  },
  {
    name: "book add_agent with a list of services on tab-book 0.6.0",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "research-bot",
        signature: agentConsent(DID_ALICE),
        services: ["tab.demo.a", "other.verify"],
      },
    },
    world: bookV060,
  },
  {
    name: "book add_agent for one service alone, on tab-book 0.6.0",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "App account",
        signature: agentConsent(DID_ALICE),
        services: ["tab.demo.a"],
      },
    },
    world: bookV060,
  },
  {
    name: "book add_agent for one plan of a website",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "Plan pro: 12 x 0.05 MEC / month",
        signature: agentConsent(DID_ALICE),
        services: ["tab.demo.a"],
      },
    },
    world: bookV060,
  },
  {
    name: "book add_agent for one service, in an agent's own name",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "research-bot",
        signature: agentConsent(DID_ALICE),
        services: ["tab.demo.a"],
      },
    },
    world: bookV060,
  },
  {
    name: "book add_agent with a list of services on tab-book 0.5.0",
    kind: "tab-book",
    msg: {
      add_agent: {
        agent: AGENT,
        pubkey: AGENT_PUBKEY,
        caps: [{ denom: "umec", max_spend: "200000000" }],
        expiry: NOW + 86_400,
        label: "research-bot",
        signature: agentConsent(DID_ALICE),
        services: ["tab.demo.a"],
      },
    },
  },
  { name: "book update_agent with services null on tab-book 0.5.0", kind: "tab-book", msg: { update_agent: { agent: AGENT, label: "renamed", services: null } }, sender: ALICE },
  { name: "book update_agent with services null on tab-book 0.6.0", kind: "tab-book", msg: { update_agent: { agent: AGENT, label: "renamed", services: null } }, sender: ALICE, world: bookV060 },
  {
    name: "book update_agent names services when the book's version cannot be read",
    kind: "tab-book",
    msg: { update_agent: { agent: AGENT, services: ["tab.demo.a"] } },
    sender: ALICE,
    world: (w) => {
      w.versions[BOOK] = "fail";
    },
  },
  {
    name: "book authorise a service the agent's list leaves out, on tab-book 0.6.0",
    kind: "tab-book",
    msg: { authorise: { service_id: "tab.demo.a", denom: "umec", max: "50000000", expiry: NOW + 86_400 } },
    sender: AGENT,
    world: all(bookV060, (w) => {
      const agent = w.agents[0];
      if (agent !== undefined) agent["services"] = ["other.verify"];
    }),
  },
  { name: "book revoke_agent on tab-book 0.6.0", kind: "tab-book", msg: { revoke_agent: { agent: AGENT } }, world: bookV060 },
  { name: "book freeze own agents on tab-book 0.6.0", kind: "tab-book", msg: { freeze: { did: null } }, world: bookV060 },
  { name: "book freeze as guardian on tab-book 0.6.0", kind: "tab-book", msg: { freeze: { did: DID_ALICE } }, sender: GUARDIAN, world: bookV060 },
  {
    name: "book revoke_agent when the book's version cannot be read",
    kind: "tab-book",
    msg: { revoke_agent: { agent: AGENT } },
    world: (w) => {
      w.versions[BOOK] = "fail";
    },
  },
  {
    name: "book record_deliveries with a request hash on tab-book 0.5.0",
    kind: "tab-book",
    sender: OPERATOR,
    msg: {
      record_deliveries: {
        items: [
          { agent: AGENT, service_id: "tab.demo.a", denom: "umec", tool: "verify", units: 3, expected_unit_price: "100000", issued_at: NOW - 5, nonce: 11, signature: "A".repeat(86) + "==", request_hash: hash("request 11") },
        ],
      },
    },
  },
  {
    name: "book record_deliveries with request hashes on tab-book 0.6.0",
    kind: "tab-book",
    sender: OPERATOR,
    msg: {
      record_deliveries: {
        items: [
          { agent: AGENT, service_id: "tab.demo.a", denom: "umec", tool: "verify", units: 3, expected_unit_price: "100000", issued_at: NOW - 5, nonce: 11, signature: "A".repeat(86) + "==", request_hash: hash("request 11") },
          { agent: AGENT, service_id: "tab.demo.a", denom: "umec", tool: "verify", units: 1, expected_unit_price: "100000", issued_at: NOW - 4, nonce: 12, signature: "A".repeat(86) + "==", request_hash: "abcd" },
        ],
      },
    },
    world: bookV060,
  },
  {
    name: "bond request_withdraw on tab-bond 0.4.0 with tab-book 0.6.0",
    kind: "tab-bond",
    msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "500000000" } },
    sender: BOB,
    world: all(bondV040, bookV060),
  },
  {
    name: "bond request_withdraw on tab-bond 0.4.0 with tab-book 0.5.0",
    kind: "tab-bond",
    msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "500000000" } },
    sender: BOB,
    world: bondV040,
  },
  {
    name: "bond request_withdraw when the bond's version cannot be read",
    kind: "tab-bond",
    msg: { request_withdraw: { service_id: "tab.demo.a", denom: "umec", amount: "500000000" } },
    sender: BOB,
    world: all(bookV060, (w) => {
      w.versions[BOND] = "fail";
    }),
  },
  { name: "bond propose_vault on tab-bond 0.4.0", kind: "tab-bond", msg: { propose_vault: { vault: VAULT } }, sender: CURATION, world: bondV040 },
  {
    name: "bond propose_vault on tab-bond 0.4.0 under a migrate delay longer than its wait",
    kind: "tab-bond",
    msg: { propose_vault: { vault: VAULT } },
    sender: CURATION,
    world: all(bondV040, (w) => {
      w.registryConfig["migrate_delay_secs"] = 35 * 86_400;
    }),
  },
  {
    name: "bond propose_vault on tab-bond 0.3.0 under a migrate delay longer than its wait",
    kind: "tab-bond",
    msg: { propose_vault: { vault: VAULT } },
    sender: CURATION,
    world: (w) => {
      w.registryConfig["migrate_delay_secs"] = 35 * 86_400;
    },
  },
  {
    name: "registry queue_change set_timelock below the floor on tab-registry 0.3.0",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_timelock: { timelock_secs: 30 } } } },
    world: registryV030,
  },
  { name: "registry queue_change set_timelock on tab-registry 0.3.0", kind: "tab-registry", sender: CURATION, msg: { queue_change: { target: { config: {} }, change: { set_timelock: { timelock_secs: 172_800 } } } }, world: registryV030 },
  {
    name: "registry queue_change set_book_terms on tab-registry 0.2.0",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 60 } } } } },
  },
  {
    name: "registry queue_change set_book_terms for a tab-book 0.5.0",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 60 } } } } },
    world: registryV030,
  },
  {
    name: "registry queue_change set_book_terms with terms out of range",
    kind: "tab-registry",
    sender: CURATION,
    msg: {
      queue_change: {
        target: { config: {} },
        change: {
          set_book_terms: {
            book: BOOK,
            terms: {
              cover_share_bps: 10_001,
              dispute_cap_bps: 10_001,
              lost_dispute_cooldown_secs: 0,
              response_window_secs: 0,
              max_open_disputes: 65,
              growth_factor_bps: 10_001,
              ramp_secs: 31,
              credit: [
                { denom: "umec", tier_two: { baseline: "300", ceiling: "200" }, min_bond: "0" },
                { denom: "umec", tier_two: { baseline: "100", ceiling: "200" }, min_bond: "1" },
              ],
            },
          },
        },
      },
    },
    world: v2,
  },
  {
    name: "registry queue_change set_book_terms with a claim age above one hour",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { claim_max_age_secs: 3_601 } } } } },
    world: v2,
  },
  {
    name: "registry queue_change set_book_terms with a claim age of zero",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { claim_max_age_secs: 0 } } } } },
    world: v2,
  },
  {
    name: "registry queue_change set_book_terms with a claim age of one hour",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { claim_max_age_secs: 3_600 } } } } },
    world: v2,
  },
  {
    name: "registry apply_change of set_book_terms when the book's version cannot be read",
    kind: "tab-registry",
    msg: { apply_change: { change_id: 9 } },
    sender: CAROL,
    world: all(v2, (w) => {
      w.versions[BOOK] = "fail";
      w.pending[9] = {
        id: 9,
        target: { config: {} },
        change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 60 } } },
        proposer: CURATION,
        queued_at: NOW - 200,
        eta: NOW - 80,
        expires_at: NOW - 80 + 7 * 86_400,
      };
    }),
  },
  {
    name: "book remove_counterparty soon after revoking an agent, on tab-book 0.6.0",
    kind: "tab-book",
    msg: { remove_counterparty: { denom: "umec", service_id: "old.service" } },
    world: all(bookV060, (w) => {
      w.agents.push({ address: addr("old agent"), did: DID_ALICE, pubkey: OTHER_PUBKEY, label: "old-bot", caps: [], expiry: NOW + 86_400, revoked: true, revoked_at: NOW - 60, added_at: NOW - 7_000, services: null });
    }),
  },
  {
    name: "book remove_counterparty of a tab holding prepaid credit, on tab-book 0.5.0",
    kind: "tab-book",
    msg: { remove_counterparty: { denom: "umec", service_id: "tab.demo.a" } },
    world: (w) => {
      Object.assign(w.tabs[0] ?? {}, { settled_seq: 6, prepaid: "250000" });
    },
  },
  {
    name: "book set_financed of a tab the cover pool paid, on tab-book 0.6.0",
    kind: "tab-book",
    msg: { set_financed: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } },
    sender: VAULT,
    funds: [{ denom: "umec", amount: "600000" }],
    world: all(withCredit, (w) => {
      w.bookConfig["vault"] = VAULT;
      const tab = w.tabs[0];
      if (tab !== undefined) tab["covered"] = "300000";
    }),
  },
  {
    name: "vault advance on a tab the cover pool paid",
    kind: "tab-vault",
    msg: { advance: { service_id: "tab.demo.a", did: DID_ALICE, denom: "umec", through_seq: 4 } },
    sender: OPERATOR,
    world: all(withCredit, (w) => {
      const tab = w.tabs[0];
      if (tab !== undefined) tab["covered"] = "300000";
    }),
  },
  {
    name: "registry queue_change set_book_terms when the registry's version cannot be read",
    kind: "tab-registry",
    sender: CURATION,
    msg: { queue_change: { target: { config: {} }, change: { set_book_terms: { book: BOOK, terms: { protocol_fee_bps: 60 } } } } },
    world: all(v2, (w) => {
      w.versions[REGISTRY] = "fail";
    }),
  },
  {
    name: "rounds create_round on tab-rounds 0.4.0",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 1,
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "December community clean-up",
        purpose_hash: hash("purpose"),
      },
    },
    world: roundsV040,
  },
  {
    name: "rounds create_round with another refund address on tab-rounds 0.4.0",
    kind: "tab-rounds",
    funds: umec("200000000"),
    sender: BOB,
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 1,
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "December community clean-up",
        purpose_hash: hash("purpose"),
      },
    },
    world: roundsV040,
  },
  {
    name: "rounds create_round when the rounds contract's version cannot be read",
    kind: "tab-rounds",
    funds: umec("200000000"),
    msg: {
      create_round: {
        region: "me_earth",
        min_kyc: 1,
        denom: "umec",
        approvers: [ALICE, BOB],
        quorum: 2,
        approve_by: NOW + 3_600,
        pay_by: NOW + 7_200,
        refund_to: ALICE,
        title: "December community clean-up",
        purpose_hash: hash("purpose"),
      },
    },
    world: (w) => {
      w.versions[ROUNDS] = "fail";
    },
  },
  {
    name: "rounds seal_tree of a version 2 tree on tab-rounds 0.3.0",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 2, top_hash: TREE_5_V2.topHex } },
    world: (w) => {
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds seal_tree naming tree_version 1 on tab-rounds 0.3.0",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5.rootHex, line_count: TREE_5.lineCount, total: TREE_5.total.toString(), tree_version: 1 } },
  },
  {
    name: "rounds seal_tree of a version 2 tree on a host that cannot read versions, judged 0.3.0 from settings without tree_versions",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 2, top_hash: TREE_5_V2.topHex } },
    noVersions: true,
    world: (w) => {
      w.roundsConfig = { max_chunk: 100 };
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds fund on a host that cannot read versions, judged 0.3.0 from settings without max_funders",
    kind: "tab-rounds",
    msg: { fund: { round_id: 1 } },
    funds: umec("50000000"),
    sender: CAROL,
    noVersions: true,
    world: (w) => {
      w.roundsConfig = { max_chunk: 100 };
    },
  },
  {
    name: "rounds seal_tree of a version 2 tree on a host that cannot read versions, with max_funders answered as null",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 2, top_hash: TREE_5_V2.topHex } },
    noVersions: true,
    world: (w) => {
      roundsV040(w);
      w.roundsConfig = { max_chunk: 100, tree_versions: [1, 2], max_funders: null };
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
  {
    name: "rounds seal_tree of a version 2 tree on a host that cannot read versions",
    kind: "tab-rounds",
    msg: { seal_tree: { round_id: 5, root: TREE_5_V2.rootHex, line_count: TREE_5_V2.lineCount, total: TREE_5_V2.total.toString(), tree_version: 2, top_hash: TREE_5_V2.topHex } },
    noVersions: true,
    world: (w) => {
      roundsV040(w);
      w.trees[5] = treeDocument(TREE_5_V2);
    },
  },
];

/** The contracts whose rules differ between their two live versions. */
const VERSIONED: readonly ("tab-book" | "tab-registry" | "tab-bond" | "tab-rounds")[] = ["tab-book", "tab-registry", "tab-bond", "tab-rounds"];

/** The version of `kind` a case's world reports. */
export function caseVersion(c: Case, kind: ExplainedKind = c.kind): string | undefined {
  const world = baseWorld();
  c.world?.(world);
  const found = world.versions[ADDRESS[kind]];
  return found === undefined || found === null || found === "fail" ? undefined : found.version;
}

/**
 * The first case of each message of the four versioned contracts, again with
 * every contract at version 2, so each message is explained against both
 * versions' state.
 */
function versionTwins(cases: readonly Case[]): Case[] {
  const twins: Case[] = [];
  const seen = new Set<string>();
  for (const c of cases) {
    if (!(VERSIONED as readonly string[]).includes(c.kind) || typeof c.msg !== "object" || c.msg === null || Array.isArray(c.msg)) continue;
    if (c.contract !== undefined || c.chainId !== undefined) continue;
    const variant = Object.keys(c.msg)[0] ?? "";
    const key = `${c.kind}/${variant}`;
    if (!Object.prototype.hasOwnProperty.call(MESSAGES[c.kind], variant) || seen.has(key)) continue;
    seen.add(key);
    // A message whose first case already runs on version 2 (the cover pool, set_terms) has its 0.5.0 cases by hand.
    if (caseVersion(c) !== RELEASES[c.kind as keyof typeof RELEASES].older) continue;
    const own = c.world;
    twins.push({ ...c, name: `${c.name}, with every contract at version 2`, world: own === undefined ? v2 : all(v2, own) });
  }
  return twins;
}

export const CASES: readonly Case[] = [...BASE_CASES, ...versionTwins(BASE_CASES)];

/** The message input and host for a case. */
export function setup(c: Case): { input: ExecuteToSign; host: ExplainHost; chain: FakeChain; meIds: FakeMeIds } {
  const world = baseWorld();
  c.world?.(world);
  const chain = new FakeChain(world, c.failing ?? []);
  const meIds = new FakeMeIds({ ...baseMeIds(), ...(c.meIds ?? {}) });
  const funds = c.funds ?? [];
  let msg = c.msg;
  // The approve cases name the sealed hash read from the world, as an approver's device would.
  const approve = (msg as { approve_split?: { round_id: number; split_hash: string } }).approve_split;
  if (approve !== undefined && approve.split_hash === "") {
    msg = { approve_split: { ...approve, split_hash: String(world.rounds[approve.round_id]?.["split_hash"] ?? "") } };
  }
  return {
    input: {
      chain_id: c.chainId ?? CHAIN_ID,
      contract: c.contract ?? ADDRESS[c.kind],
      kind: c.kind,
      sender: c.sender ?? ALICE,
      msg,
      funds,
      fee_granter: c.feeGranter ?? null,
    },
    host: {
      meId: meIds,
      chain: c.noVersions === true ? { smart: (contract, query) => chain.smart(contract, query) } : chain,
      payments: basePayments(),
      trees: c.noTrees === true ? undefined : new FakeTrees(world),
      deployment: DEPLOYMENT,
      now: c.now === null ? undefined : (c.now ?? NOW),
    },
    chain,
    meIds,
  };
}

/** Addresses the cases use, so a reader of the golden file can tell who is who. */
export const CAST: Record<string, string> = {
  ALICE,
  BOB,
  CAROL,
  DAVE,
  ERIN,
  FRANK,
  GUARDIAN,
  OPERATOR,
  COLLECTOR,
  NEWCOMER,
  SLEEPER,
  ABROAD,
  LOWKYC,
  BROKEN,
  CURATION,
  VAULT,
  AGENT,
  BOOK,
  REGISTRY,
  BOND,
  ROUNDS,
  DID_ALICE,
  DID_BOB,
};
