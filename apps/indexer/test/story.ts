/**
 * One story that makes every Tab contract emit every event kind, in the order
 * the contracts would, with the contract state the indexer reads alongside.
 */

import type { TabEventName } from "@tabai/chain";
import { buildMerkleTree, type MerkleTree } from "@tabai/shared";

import { address, CONTRACTS, FakeChain, tabEvent, type Call } from "./fake-chain.js";

type Values = Record<string, string | number | boolean | null>;

export const call = (contract: string, ...events: [TabEventName, Values][]): Call => ({
  contract,
  events: events.map(([name, values]) => tabEvent(name, contract, values)),
});

export const ACTORS = {
  owner: address(10),
  agent: address(11),
  serviceOwner: address(12),
  operator: address(13),
  collection: address(14),
  payer: address(15),
  curation: address(16),
  vault: address(17, 32),
  guardian: address(25),
  creator: address(18),
  approver1: address(19),
  approver2: address(20),
  approver3: address(27),
  payee3: address(28),
  payees: [address(21), address(22), address(23)],
  refundTo: address(24),
  collectionB: address(26),
};

export const DID = "did:me:alice";
export const SERVICE_DID = "did:me:svc";
export const A = "tab.demo.a";
export const B = "tab.demo.b";
const DELEGATE = "02".padEnd(66, "a");
export const hash = (n: number): string => n.toString(16).padStart(64, "0");

const serviceInfo = (id: string, collection: string) => ({
  service_id: id,
  owner: ACTORS.serviceOwner,
  owner_did: SERVICE_DID,
  operator: ACTORS.operator,
  collections: [{ denom: "umec", address: collection }],
  settlement_window_secs: 300,
  dispute_window_secs: 240,
  tier: "permissionless",
  registered_at: 0,
});

const delivery = (seq: number, serviceId: string, amount: number, fromPrepaid = 0, index = 0): [TabEventName, Values] => [
  "delivery_recorded",
  {
    index,
    did: DID,
    agent: ACTORS.agent,
    service_id: serviceId,
    denom: "umec",
    seq,
    tool: "quote.generate",
    units: 1,
    unit_price: amount,
    amount,
    from_prepaid: fromPrepaid,
    nonce: seq + (serviceId === B ? 100 : 0),
    claim_hash: hash(seq),
  },
];

const key = (serviceId: string, seq: number) => ({ did: DID, service_id: serviceId, denom: "umec", seq });

/** Plays the whole story onto `chain`, block by block. Returns the height of each named step. */
export function playStory(chain: FakeChain): Record<string, number> {
  const at: Record<string, number> = {};
  const { registry, bond, book, rounds } = CONTRACTS;
  const mark = (name: string) => {
    at[name] = chain.height;
  };

  chain.services.set(A, serviceInfo(A, ACTORS.collection));
  chain.services.set(B, serviceInfo(B, ACTORS.collectionB));
  chain.priceLists.set(A, [{ tool: "quote.generate", denom: "umec", unit_price: "100" }]);
  chain.priceLists.set(B, [{ tool: "quote.generate", denom: "umec", unit_price: "250" }]);
  const registered = (id: string): [TabEventName, Values] => [
    "service_registered",
    { service_id: id, owner: ACTORS.serviceOwner, owner_did: SERVICE_DID, operator: ACTORS.operator, denoms: "umec", prices: 1, settlement_window_secs: 300, dispute_window_secs: 240 },
  ];
  chain.block([[call(registry, registered(A))], [call(registry, registered(B))]]);
  mark("registered");

  chain.changes.set(1, {
    id: 1,
    target: { service: { service_id: A } },
    change: { set_prices: { prices: [{ tool: "quote.generate", denom: "umec", unit_price: "120" }, { tool: "quote.summary", denom: "umec", unit_price: "30" }] } },
    proposer: ACTORS.serviceOwner,
    queued_at: 0,
    eta: 0,
  });
  chain.changes.set(2, { id: 2, target: { service: { service_id: B } }, change: { set_tier: { tier: "curated" } }, proposer: ACTORS.curation, queued_at: 0, eta: 0 });
  chain.changes.set(3, { id: 3, target: { service: { service_id: A } }, change: { set_windows: { settlement_window_secs: 600, dispute_window_secs: 300 } }, proposer: ACTORS.serviceOwner, queued_at: 0, eta: 0 });
  chain.changes.set(4, { id: 4, target: { service: { service_id: A } }, change: { set_windows: { settlement_window_secs: 600, dispute_window_secs: 300 } }, proposer: ACTORS.serviceOwner, queued_at: 0, eta: 0 });
  chain.block([
    [call(registry, ["change_queued", { change_id: 1, target: A, kind: "set_prices", proposer: ACTORS.serviceOwner, eta: 2_000_000_000 }])],
    [call(registry, ["change_queued", { change_id: 2, target: B, kind: "set_tier", proposer: ACTORS.curation, eta: 2_000_000_000 }])],
    [call(registry, ["change_queued", { change_id: 3, target: A, kind: "set_windows", proposer: ACTORS.serviceOwner, eta: 2_000_000_000 }])],
  ]);
  mark("queued");
  chain.block([
    [call(registry, ["change_applied", { change_id: 1, target: A, kind: "set_prices" }])],
    [call(registry, ["change_applied", { change_id: 2, target: B, kind: "set_tier" }], ["service_tier", { service_id: B, tier: "curated" }])],
    [call(registry, ["change_cancelled", { change_id: 3, target: A, kind: "set_windows", by: ACTORS.serviceOwner }])],
  ]);
  mark("applied");

  const change = (id: number, target: unknown, body: unknown, proposer: string) => ({ id, target, change: body, proposer, queued_at: 0, eta: 0, expires_at: 2_000_604_800 });
  const windows = { set_windows: { settlement_window_secs: 300, dispute_window_secs: 240 } };
  chain.changes.set(5, change(5, { service: { service_id: A } }, windows, ACTORS.serviceOwner));
  chain.changes.set(6, change(6, { service: { service_id: A } }, windows, ACTORS.serviceOwner));
  chain.changes.set(7, change(7, { service: { service_id: B } }, { set_paused: { paused: true } }, ACTORS.curation));
  chain.changes.set(8, change(8, { service: { service_id: A } }, { set_operator: { operator: ACTORS.payer } }, ACTORS.serviceOwner));
  chain.changes.set(9, change(9, { config: {} }, { set_tab_contracts: { contracts: [CONTRACTS.book, CONTRACTS.rounds] } }, ACTORS.curation));
  const queued = (id: number, target: string, kind: string, proposer: string): Call =>
    call(registry, ["change_queued", { change_id: id, target, kind, proposer, eta: 2_000_000_000 }]);
  chain.block([
    [queued(5, A, "set_windows", ACTORS.serviceOwner)],
    [queued(6, A, "set_windows", ACTORS.serviceOwner)],
    [queued(7, B, "set_paused", ACTORS.curation)],
    [queued(8, A, "set_operator", ACTORS.serviceOwner)],
    [queued(9, "config", "set_tab_contracts", ACTORS.curation)],
  ]);
  chain.block([
    // Applying 6 drops the earlier change of its kind on the same service.
    [
      call(
        registry,
        ["change_applied", { change_id: 6, target: A, kind: "set_windows" }],
        ["change_dropped", { change_id: 5, target: A, kind: "set_windows", reason: "superseded", superseded_by: 6 }],
      ),
    ],
    [call(registry, ["change_applied", { change_id: 7, target: B, kind: "set_paused" }], ["service_paused", { service_id: B, paused: true }])],
    [call(registry, ["change_dropped", { change_id: 8, target: A, kind: "set_operator", reason: "expired", superseded_by: null }])],
    [call(registry, ["change_applied", { change_id: 9, target: "config", kind: "set_tab_contracts" }])],
  ]);
  mark("dropped");

  chain.block([
    [call(bond, ["bond_deposited", { service_id: A, denom: "umec", amount: 1000, from: ACTORS.serviceOwner, free: 1000 }])],
    [call(bond, ["bond_deposited", { service_id: B, denom: "umec", amount: 5000, from: ACTORS.payer, free: 5000 }])],
    [call(bond, ["bond_withdraw_requested", { service_id: A, denom: "umec", amount: 200, pending: 200, notice_ends: 1_900_000_000, free: 800 }])],
    [call(bond, ["bond_withdraw_cancelled", { service_id: A, denom: "umec", amount: 200, free: 1000 }])],
    [call(bond, ["bond_withdraw_requested", { service_id: A, denom: "umec", amount: 100, pending: 100, notice_ends: 1_900_000_100, free: 900 }])],
    [call(bond, ["bond_withdrawn", { service_id: A, denom: "umec", amount: 100, to: ACTORS.serviceOwner, free: 900 }])],
    [call(bond, ["bond_withdraw_requested", { service_id: B, denom: "umec", amount: 1000, pending: 1000, notice_ends: 1_900_000_000, free: 4000 }])],
    // A take reaches into the amount pending withdrawal once the free Bond is gone.
    [call(bond, ["bond_taken", { service_id: B, denom: "umec", amount: 4050, to: ACTORS.vault, free: 0, pending: 950 }])],
    [call(bond, ["vault_proposed", { vault: ACTORS.payer, proposed_by: ACTORS.curation, accept_after: 1_800_100_000 }])],
    [call(bond, ["vault_proposal_cancelled", { vault: ACTORS.payer, by: ACTORS.curation }])],
    [call(bond, ["vault_proposed", { vault: ACTORS.vault, proposed_by: ACTORS.curation, accept_after: 1_800_100_000 }])],
    [call(bond, ["vault_set", { vault: ACTORS.vault }])],
    [call(book, ["vault_set", { vault: ACTORS.vault }])],
  ]);
  mark("bonds");

  chain.block([
    [call(book, ["owner_registered", { did: DID, owner: ACTORS.owner, guardian: null }])],
    [call(book, ["guardian_set", { did: DID, guardian: ACTORS.guardian }])],
    [call(book, ["agent_added", { did: DID, agent: ACTORS.agent, label: "research bot", expiry: 2_000_000_000, caps: "umec:5000" }])],
    [call(book, ["agent_updated", { did: DID, agent: ACTORS.agent, label: null, expiry: 2_100_000_000, caps: "umec:9000,uusdt:10" }])],
    // tab-book 0.6.0: the owner lists the agent's services, then lets it use any again.
    [call(book, ["agent_services", { did: DID, agent: ACTORS.agent, services: `${A},${B}` }])],
    [call(book, ["delegate_set", { did: DID, agent: ACTORS.agent, delegate: DELEGATE, expiry: 2_000_000_000 }])],
    [call(book, ["authorised", { did: DID, agent: ACTORS.agent, service_id: A, denom: "umec", max: 10_000, expiry: 2_000_000_000 }])],
    [call(book, ["authorised", { did: DID, agent: ACTORS.agent, service_id: B, denom: "umec", max: 10_000, expiry: 2_000_000_000 }])],
  ]);
  mark("owner");

  chain.block([
    [
      call(
        book,
        delivery(1, A, 100, 0, 0),
        delivery(2, A, 200, 0, 1),
        ["delivery_rejected", { index: 2, code: 10, reason: "price_changed_mid_call", agent: ACTORS.agent, service_id: A }],
        delivery(3, A, 300, 0, 3),
        ["delivery_request", { did: DID, service_id: A, denom: "umec", seq: 3, request_hash: hash(90) }],
      ),
    ],
    [call(book, delivery(1, B, 250))],
  ]);
  mark("deliveries");

  chain.block([
    [call(book, ["frozen", { did: DID, by: ACTORS.guardian }])],
    [call(book, ["unfrozen", { did: DID }])],
    [call(book, ["delegate_revoked", { did: DID, agent: ACTORS.agent, delegate: DELEGATE }])],
  ]);
  mark("frozen");

  chain.block([
    [call(book, ["dispute_opened", { ...key(A, 2), amount: 200, reason_hash: hash(77), deadline: 1_800_001_000 }])],
    [call(book, ["dispute_opened", { ...key(B, 1), amount: 250, reason_hash: hash(78), deadline: 1_800_001_000 }])],
  ]);
  mark("disputed");
  chain.block([
    [call(book, ["dispute_contested", { ...key(A, 2), reason_hash: hash(79), deadline: 1_800_002_000 }])],
    [call(book, ["dispute_accepted", { ...key(B, 1), amount: 250 }])],
  ]);
  chain.block([[call(book, ["dispute_escalated", { ...key(A, 2), deadline: 1_800_003_000 }])]]);
  chain.block([[call(book, ["dispute_ruled", { ...key(A, 2), for_owner: false, amount: 200, to: ACTORS.collection }])]]);
  mark("ruled");

  chain.block([
    [
      call(book, [
        "settled",
        { did: DID, service_id: A, denom: "umec", from_seq: 1, through_seq: 3, due: 400, to_service: 398, fee: 2, to_vault: 0, to_prepaid: 50, on_time: true, payer: ACTORS.payer },
      ], ["limit_refreshed", { did: DID, denom: "umec", tier: "credit", limit: 20_000_000 }]),
    ],
    [call(book, ["prepaid", { ref: "x402:abc", payer: ACTORS.payer, service_id: B, denom: "umec", amount: 500, fee: 2 }])],
    [call(book, ["financed", { did: DID, service_id: A, denom: "umec", through_seq: 3, face: 300, paid: 235, to: ACTORS.collection }])],
  ]);
  mark("settled");

  chain.block([[call(book, delivery(4, A, 100, 50), delivery(5, A, 100, 0, 1))]]);
  mark("later");
  chain.block([
    [call(book, ["delinquent_marked", { ...key(A, 4), by: ACTORS.payer }])],
    [call(book, ["dispute_opened", { ...key(A, 5), amount: 100, reason_hash: hash(80), deadline: 1_800_004_000 }])],
  ]);
  mark("marked");
  chain.block([[call(book, ["dispute_expired", { ...key(A, 5), outcome: "refunded", amount: 100, to: ACTORS.owner }])]]);
  chain.block([
    [
      call(book, [
        "settled",
        { did: DID, service_id: A, denom: "umec", from_seq: 4, through_seq: 5, due: 50, to_service: 50, fee: 0, to_vault: 0, to_prepaid: 0, on_time: false, payer: ACTORS.owner },
      ],
      // Since tab-book 0.5.0 the book says what it recorded: here curated, and not bonded (under the minimum Bond).
      ["history_recorded", { did: DID, denom: "umec", index: 1, service_id: A, curated: true, bonded: false }],
      ["delinquent_cleared", key(A, 4)]),
    ],
  ]);
  mark("cleared");
  chain.block([
    [call(book, ["authorisation_revoked", { did: DID, agent: ACTORS.agent, service_id: B, denom: "umec" }])],
    // A service that left no history is dropped; it was never in the list here, so the list stays as it was.
    [call(book, ["counterparty_removed", { did: DID, service_id: "tab.demo.gone", denom: "umec" }])],
    [call(book, ["agent_revoked", { did: DID, agent: ACTORS.agent }])],
  ]);
  mark("revoked");

  const lines = [...ACTORS.payees, ACTORS.payee3].map((payee, index) => ({
    index,
    address: payee,
    did: `did:me:payee${index}`,
    amount: String(1000 * (index + 1)),
    note_hash: hash(90 + index),
    state: "pending",
  }));
  chain.roundInfos.set(1, { id: 1, refund_to: ACTORS.refundTo, title: "Volunteer thank-you", purpose_hash: hash(5) });
  chain.roundInfos.set(2, { id: 2, refund_to: ACTORS.refundTo, title: "Cancelled round", purpose_hash: hash(6) });
  chain.roundLines.set(1, { round_id: 1, split_version: 1, lines });
  const created = (roundId: number): [TabEventName, Values] => [
    "round_created",
    {
      round_id: roundId,
      creator: ACTORS.creator,
      creator_did: "did:me:creator",
      region: "ken",
      min_kyc: 1,
      denom: "umec",
      pool: 5000,
      approvers: `${ACTORS.approver1},${ACTORS.approver2},${ACTORS.approver3}`,
      quorum: 2,
      approve_by: 1_900_000_000,
      pay_by: 1_900_100_000,
    },
  ];
  const line = (index: number) => ({ round_id: 1, index, address: lines[index]?.address as string, amount: lines[index]?.amount as string });
  chain.block([
    [call(rounds, created(1))],
    [call(rounds, ["round_funded", { round_id: 1, from: ACTORS.payer, amount: 5000, pool: 10000 }])],
    [call(rounds, ["split_proposed", { round_id: 1, split_version: 1, records_hash: hash(1), draft_hash: hash(2) }])],
    [call(rounds, ["lines_appended", { round_id: 1, split_version: 1, first_index: 0, count: 4, total: 10000 }])],
    [call(rounds, ["split_sealed", { round_id: 1, split_version: 1, split_hash: hash(3), line_count: 4, total: 10000 }])],
  ]);
  mark("round");
  chain.block([
    [call(rounds, ["split_approved", { round_id: 1, split_version: 1, approver: ACTORS.approver1, did: "did:me:ap1", approvals: 1, quorum_reached: false }])],
    [call(rounds, ["approval_revoked", { round_id: 1, split_version: 1, approver: ACTORS.approver1, did: "did:me:ap1", approvals: 0 }])],
    [call(rounds, ["split_approved", { round_id: 1, split_version: 1, approver: ACTORS.approver1, did: "did:me:ap1", approvals: 1, quorum_reached: false }])],
    // The approval that would reach quorum finds approver 1's ID inactive and drops it.
    [
      call(
        rounds,
        ["approval_dropped", { round_id: 1, split_version: 1, approver: ACTORS.approver1, did: "did:me:ap1", reason: "inactive", approvals: 0 }],
        ["split_approved", { round_id: 1, split_version: 1, approver: ACTORS.approver3, did: "did:me:ap3", approvals: 1, quorum_reached: false }],
      ),
    ],
    [call(rounds, ["split_approved", { round_id: 1, split_version: 1, approver: ACTORS.approver2, did: "did:me:ap2", approvals: 2, quorum_reached: true }])],
  ]);
  mark("approved");
  // pay: lines 0 and 2 paid, 1 and 3 skipped.
  chain.block([
    [
      call(
        rounds,
        ["line_paid", line(0)],
        ["line_skipped", { ...line(1), reason: "region" }],
        ["line_paid", line(2)],
        ["line_skipped", { ...line(3), reason: "no_id" }],
        ["round_paid", { round_id: 1, cursor: 4, paid_count: 2, skipped_count: 2, paid_amount: 4000, skipped_amount: 6000, done: true }],
      ),
    ],
  ]);
  mark("paid");
  // pay_lines [1, 3]: line 1 is skipped again (now kyc), line 3 is paid; the cursor stays.
  chain.block([
    [
      call(
        rounds,
        ["line_skipped", { ...line(1), reason: "kyc" }],
        ["line_paid", line(3)],
        ["round_paid", { round_id: 1, cursor: 4, paid_count: 1, skipped_count: 1, paid_amount: 4000, skipped_amount: 2000, done: true }],
      ),
    ],
  ]);
  mark("paidLines");
  chain.block([
    [call(rounds, ["round_closed", { round_id: 1, returned: 2000, skipped: 2000, refund_to: ACTORS.refundTo }])],
    // Round 2 is created by tab-rounds 0.3.0, which names its mode; round 1 predates it.
    [call(rounds, created(2), ["round_mode", { round_id: 2, mode: "lines" }])],
    [call(rounds, ["round_cancelled", { round_id: 2, returned: 5000, skipped: 0, refund_to: ACTORS.refundTo }])],
  ]);
  mark("closed");

  // tab-book 0.4.0: credit a settle surplus left before (on tab B) is paid back
  // by the service; then curation renounces upgrades for good.
  chain.changes.set(10, change(10, { config: {} }, { renounce_upgrades: {} }, ACTORS.curation));
  chain.block([
    [
      call(book, [
        "settled",
        { did: DID, service_id: B, denom: "umec", from_seq: 1, through_seq: 1, due: 0, to_service: 0, fee: 0, to_vault: 0, to_prepaid: 30, on_time: true, payer: ACTORS.owner },
      ]),
    ],
    [queued(10, "config", "renounce_upgrades", ACTORS.curation)],
  ]);
  mark("credit");
  chain.block([
    [call(book, ["credit_returned", { did: DID, service_id: B, denom: "umec", amount: 30, to: ACTORS.owner, by: ACTORS.operator }])],
    [
      call(
        registry,
        ["change_applied", { change_id: 10, target: "config", kind: "renounce_upgrades" }],
        ["upgrades_renounced", { cleared: `${CONTRACTS.book},${CONTRACTS.rounds},${registry}` }],
      ),
    ],
  ]);
  mark("renounced");

  // Tab Vault: parameters, a lender, an advance paid through tab-book, a held
  // hook delivered later, a redemption filled, a loss and its recovery, a
  // proposal dropped, and a replaced vault released by the bond.
  const vault = CONTRACTS.vault;
  const params = { advance_bps: 8000, discount_bps: 150, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 };
  const tabB = { did: DID, service_id: B };
  chain.block([
    [call(vault, ["vault_params_set", params])],
    [call(vault, ["vault_deposited", { lender: ACTORS.payer, amount: 100_000, shares: 99_000, total_assets: 100_000, total_shares: 100_000 }])],
    [
      call(vault, ["vault_advanced", { ...tabB, from_seq: 2, through_seq: 2, face: 1000, advance: 800, discount: 15, paid: 785, holdback: 200 }]),
      call(book, ["financed", { ...tabB, denom: "umec", through_seq: 2, face: 1000, paid: 785, to: ACTORS.collectionB }]),
    ],
  ]);
  mark("advanced");
  chain.block([
    [call(book, ["vault_hook_held", { id: 1, ...tabB, denom: "umec", source: "settlement", seq: 2, amount: 1000, vault }])],
    [
      call(book, ["vault_hook_delivered", { id: 1, vault, amount: 1000 }]),
      call(vault, ["vault_collected", { ...tabB, source: "settlement", seq: 2, amount: 1000, principal: 785, income: 14, fee: 1, holdback: 200, clawback: 0, to_lenders: 0, to_service: 200 }]),
    ],
    [
      call(
        vault,
        ["vault_redeem_requested", { lender: ACTORS.payer, shares: 50_000, batch: 1 }],
        ["vault_queue_filled", { batches: 1, shares: 50_000, cash: 50_007, queued: 0, idle: 50_007 }],
        ["vault_withdrawn", { lender: ACTORS.payer, amount: 50_007 }],
      ),
    ],
    [call(vault, ["vault_loss", { ...tabB, cause: "write_down", seq: 3, face: 500, loss: 392, from_holdback: 0, from_bond: 300, uncovered: 92, write_down_id: 1 }])],
    [call(vault, ["vault_recovery_claimed", { write_down_id: 1, lender: ACTORS.payer, amount: 40 }])],
    [call(vault, ["vault_service_paid", { service_id: B, amount: 200, to: ACTORS.collectionB }])],
    [call(vault, ["vault_params_proposed", { proposed_by: ACTORS.curation, accept_after: 1_900_000_000, ...params, discount_bps: 200 }])],
    [call(vault, ["vault_params_cancelled", { by: ACTORS.curation }])],
    [call(bond, ["vault_set", { vault: ACTORS.payer }])],
    [call(bond, ["vault_released", { vault: ACTORS.vault }])],
    [call(bond, ["vault_set", { vault: ACTORS.curation }])],
    [call(bond, ["vault_removal_proposed", { vault: ACTORS.payer, service_id: B, denom: "umec", witnessed: false, proposed_by: ACTORS.curation, remove_after: 1_900_000_000 }])],
    [call(bond, ["vault_removed", { vault: ACTORS.payer, by: ACTORS.curation }])],
  ]);
  mark("vault");

  // A Merkle-mode round (tab-rounds 0.3.0): two sealed split versions (the
  // second clears the first's root), quorum, then two claims. The contract
  // emits tab_round_claimed before the call's leaf events.
  const merkle = MERKLE_ROUND;
  const first = merkleStoryTree(1);
  const tree = merkleStoryTree(2);
  chain.roundInfos.set(merkle, { id: merkle, refund_to: ACTORS.refundTo, title: "Thousands of thank-yous", purpose_hash: hash(7) });
  const sealed = (t: MerkleTree): [TabEventName, Values] => [
    "tree_sealed",
    { round_id: merkle, split_version: Number(t.splitVersion), root: t.rootHex, split_hash: t.splitHashHex, line_count: t.lineCount, total: t.total.toString() },
  ];
  const leaf = (index: number) => ({ round_id: merkle, index, address: tree.lines[index]?.address as string, amount: tree.lines[index]?.amount as string });
  chain.block([
    [call(rounds, created(merkle), ["round_mode", { round_id: merkle, mode: "merkle" }])],
    [call(rounds, ["split_proposed", { round_id: merkle, split_version: 1, records_hash: hash(11), draft_hash: hash(12) }])],
    [call(rounds, sealed(first))],
  ]);
  mark("merkleSealedOnce");
  chain.block([
    [call(rounds, ["split_proposed", { round_id: merkle, split_version: 2, records_hash: hash(13), draft_hash: hash(14) }])],
  ]);
  mark("merkleReproposed");
  chain.block([
    [call(rounds, sealed(tree))],
    [call(rounds, ["split_approved", { round_id: merkle, split_version: 2, approver: ACTORS.approver1, did: "did:me:ap1", approvals: 1, quorum_reached: false }])],
    [call(rounds, ["split_approved", { round_id: merkle, split_version: 2, approver: ACTORS.approver2, did: "did:me:ap2", approvals: 2, quorum_reached: true }])],
  ]);
  mark("merkleApproved");
  chain.block([
    [
      call(
        rounds,
        ["round_claimed", { round_id: merkle, paid_count: 1, skipped_count: 1, paid_amount: 100, skipped_amount: 200, processed: 2, done: false }],
        ["line_paid", leaf(0)],
        ["line_skipped", { ...leaf(1), reason: "no_id" }],
      ),
    ],
    [
      call(
        rounds,
        ["round_claimed", { round_id: merkle, paid_count: 1, skipped_count: 1, paid_amount: 300, skipped_amount: 200, processed: 3, done: false }],
        ["line_skipped", { ...leaf(1), reason: "kyc" }],
        ["line_paid", leaf(2)],
      ),
    ],
  ]);
  mark("merkleClaimed");

  // A round created by tab-rounds 0.4.0: its pool is tracked per contributor
  // (the creator's 5000 and a funder's 3000), it seals a version 2 tree
  // (tab_tree_version follows tab_tree_sealed), pays all three leaves, and
  // its close returns the 1000 left pro rata: the funder floor(3000 * 1000 /
  // 8000) = 375, the creator's refund address the rest, 625.
  const v2 = MERKLE_V2_ROUND;
  const v2Tree = merkleV2StoryTree();
  chain.roundInfos.set(v2, { id: v2, refund_to: ACTORS.refundTo, title: "Sums in every node", purpose_hash: hash(8) });
  const v2Leaf = (index: number) => ({ round_id: v2, index, address: v2Tree.lines[index]?.address as string, amount: v2Tree.lines[index]?.amount as string });
  chain.block([
    [
      call(
        rounds,
        created(v2),
        ["round_mode", { round_id: v2, mode: "merkle" }],
        ["round_contribution", { round_id: v2, funder: ACTORS.creator, amount: 5000, contribution: 5000, funders: 1 }],
      ),
    ],
    [
      call(
        rounds,
        ["round_funded", { round_id: v2, from: ACTORS.payer, amount: 3000, pool: 8000 }],
        ["round_contribution", { round_id: v2, funder: ACTORS.payer, amount: 3000, contribution: 3000, funders: 2 }],
      ),
    ],
    [call(rounds, ["split_proposed", { round_id: v2, split_version: 1, records_hash: hash(15), draft_hash: hash(16) }])],
    [
      call(
        rounds,
        [
          "tree_sealed",
          { round_id: v2, split_version: 1, root: v2Tree.rootHex, split_hash: v2Tree.splitHashHex, line_count: v2Tree.lineCount, total: v2Tree.total.toString() },
        ],
        ["tree_version", { round_id: v2, split_version: 1, tree_version: 2, top_hash: v2Tree.topHex as string }],
      ),
    ],
    [call(rounds, ["split_approved", { round_id: v2, split_version: 1, approver: ACTORS.approver1, did: "did:me:ap1", approvals: 1, quorum_reached: false }])],
    [call(rounds, ["split_approved", { round_id: v2, split_version: 1, approver: ACTORS.approver2, did: "did:me:ap2", approvals: 2, quorum_reached: true }])],
  ]);
  mark("merkleV2Approved");
  chain.block([
    [
      call(
        rounds,
        ["round_claimed", { round_id: v2, paid_count: 3, skipped_count: 0, paid_amount: 7000, skipped_amount: 0, processed: 3, done: true }],
        ["line_paid", v2Leaf(0)],
        ["line_paid", v2Leaf(1)],
        ["line_paid", v2Leaf(2)],
      ),
    ],
    [
      call(
        rounds,
        ["round_closed", { round_id: v2, returned: 1000, skipped: 0, refund_to: ACTORS.refundTo }],
        ["contribution_returned", { round_id: v2, funder: ACTORS.creator, contribution: 5000, amount: 625, to: ACTORS.refundTo }],
        ["contribution_returned", { round_id: v2, funder: ACTORS.payer, contribution: 3000, amount: 375, to: ACTORS.payer }],
      ),
    ],
  ]);
  mark("merkleV2Closed");

  // tab-book 0.6.0: an escalated dispute curation never rules on ends split,
  // the payer's half coming off the agent's spending; curation's terms
  // change; the cover pool is funded, pays the service for tab A and is paid
  // back in part.
  chain.block([[call(book, delivery(6, A, 120, 0))]]);
  chain.block([[call(book, ["dispute_opened", { ...key(A, 6), amount: 120, reason_hash: hash(81), deadline: 1_900_001_000 }])]]);
  chain.block([[call(book, ["dispute_contested", { ...key(A, 6), reason_hash: hash(82), deadline: 1_900_002_000 }])]]);
  chain.block([[call(book, ["dispute_escalated", { ...key(A, 6), deadline: 1_900_003_000 }])]]);
  chain.block([
    [
      call(
        book,
        ["dispute_expired", { ...key(A, 6), outcome: "split", amount: 120, to: ACTORS.collection }],
        ["dispute_refunded", { ...key(A, 6), agent: ACTORS.agent, amount: 60 }],
      ),
    ],
  ]);
  mark("split");
  chain.block([
    [call(book, ["book_terms_set", { terms: "treasury,cover_share_bps" }])],
    [call(book, ["cover_funded", { denom: "umec", amount: 500, by: ACTORS.payer, pool: 500 }])],
    [call(book, ["cover_paid", { did: DID, service_id: A, denom: "umec", amount: 60, to: ACTORS.collection, covered: 60, pool: 440, by: ACTORS.operator }])],
    [call(book, ["cover_refilled", { did: DID, service_id: A, denom: "umec", amount: 40, covered: 20, pool: 480 }])],
  ]);
  mark("cover");
  return at;
}

/** The Merkle round of the story. */
export const MERKLE_ROUND = 3;
/** The story's round created by tab-rounds 0.4.0: a version 2 tree and pro rata returns. */
export const MERKLE_V2_ROUND = 4;

/** Round 4's version 2 tree: three payees, 1000, 2000 and 4000 umec. */
export function merkleV2StoryTree(): MerkleTree {
  // Payees of their own, so the receipts of the other rounds' payees stay as they are.
  const payees = [address(29), address(30), address(31)];
  const built = buildMerkleTree({
    version: 2,
    roundId: MERKLE_V2_ROUND,
    splitVersion: 1,
    lines: payees.map((payee, index) => ({ address: payee, did: `did:me:v2payee${index}`, amount: String(1000 * 2 ** index), note_hash: hash(90 + index) })),
  });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}

/** The story's Merkle tree for a split version: four payees, 100 to 400 umec. */
export function merkleStoryTree(splitVersion: number): MerkleTree {
  const payees = [...ACTORS.payees, ACTORS.payee3];
  const built = buildMerkleTree({
    roundId: MERKLE_ROUND,
    splitVersion,
    lines: payees.map((payee, index) => ({
      address: payee,
      did: `did:me:payee${index}`,
      amount: String(100 * (index + 1) + (splitVersion === 1 ? 1 : 0)),
      note_hash: hash(80 + index),
    })),
  });
  if (!built.ok) throw new Error(built.error.message);
  return built.value;
}
