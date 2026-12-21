// The plan of the contract version 2 run on testnet (scripts/v2-testnet.mjs):
// every message the run sends, in the order it sends them, each built by one
// function here from a context of values. The live run fills the context
// from the chain as it goes (addresses, DIDs, signatures, sequence numbers,
// dues, the round's tree); `--dry` fills it with stand-in values. Either way
// every wasm message is checked against its contract's version 2 JSON schema
// in contracts/schema before it is used, so `--dry` checks the very builders
// the live run signs with.
//
// Dependency-free (node built-ins and deploy/lib/json-schema.mjs), so `--dry`
// and its test run on a fresh clone with nothing installed or built.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { schemaErrors } from "../../deploy/lib/json-schema.mjs";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const RECORD_FILE = "testnet-v2.json";
export const DENOM = "umec";
export const MEC = 100_000_000n;

export const sha256Hex = (text) => createHash("sha256").update(text).digest("hex");

/** The Tab contracts the run checks before it sends anything, with the artifact each must run. */
export const V2_CONTRACTS = {
  "tab-book": "tab_book.wasm",
  "tab-registry": "tab_registry.wasm",
  "tab-bond": "tab_bond.wasm",
  "tab-rounds": "tab_rounds.wasm",
  "tab-vault": "tab_vault.wasm",
};

/** Contract keys the steps use, and the schema of each. */
export const SCHEMAS = { book: "tab-book", registry: "tab-registry", bond: "tab-bond", rounds: "tab-rounds" };

// ---------------------------------------------------------------- what the run uses

/**
 * Tab's own curated testnet services the run bills (all owned by the services
 * key's ME ID), one tool each. The live run reads each price from the
 * registry; these are what the run expects there.
 */
export const SERVICES = {
  watch: { id: "tab.watch", tool: "watch.tx", price: 500_000n },
  idcheck: { id: "tab.demo.c", tool: "meid.lookup", price: 2_000_000n },
  explain: { id: "tab.explain", tool: "explain.tx", price: 1_000_000n },
  grants: { id: "tab.grants", tool: "grants.review", price: 1_000_000n },
};

/**
 * Three services the growth phase registers, each owned by another roster
 * person, so the book sees three service owners besides the services key:
 * one belongs to the person whose credit grows (it must not count), two to
 * other people (they must). Operated by the services key, so one
 * `record_deliveries` bills them all; curated through curation; bonded with
 * 0.03 MEC each (enough that 95 percent of the Bonds never caps the limits
 * compared), which stays their owners' and can be withdrawn after the notice.
 */
export const GROWTH_SERVICES = [
  { key: "own", id: "v2proof.own", owner: "approver-1" },
  { key: "peer-two", id: "v2proof.peer-two", owner: "approver-2" },
  { key: "peer-three", id: "v2proof.peer-three", owner: "approver-3" },
];
export const GROWTH_TOOL = "proof.unit";
export const GROWTH_PRICE = 1_000_000n;
export const GROWTH_BOND = 3_000_000n;
/**
 * Units each counterparty is billed in the growth phase. The two services of
 * the services key's owner get 4,000,000 umec each (8,000,000 together, over
 * the 2,000,000 weighted minimum at the 25 percent weight of a fresh
 * settlement), each other owner 8,000,000: counted by owner, three qualify
 * and the person's own service is left out; counted by service, neither of
 * the services key's two would qualify on its own for the first ten minutes.
 */
export const GROWTH_UNITS = { "tab.demo.c": 2, "tab.watch": 8, "v2proof.own": 8, "v2proof.peer-two": 8, "v2proof.peer-three": 8 };
export const GROWTH_BATCHES = [
  ["tab.demo.c", "tab.watch", "v2proof.peer-two"],
  ["v2proof.peer-three", "v2proof.own"],
];

/** The agent keys the run creates (keys/testnet/v2/agent-<name>.mnemonic), whose owner and what for. */
export const AGENTS = {
  "v2-a": { owner: "owner-a", label: "v2 run: owner-a", for: "allow-list, request-bound claim, refund, split, lost dispute and cooldown" },
  "v2-r": { owner: "owner-a", label: "v2 run: revoked", for: "a call served before its revocation is still recorded" },
  "v2-b": { owner: "owner-b", label: "v2 run: owner-b", for: "cover pool, Bond credit grace, freeze" },
  "v2-g": { owner: "approver-1", label: "v2 run: growth", for: "credit growth counted by service owner" },
};
export const AGENT_CAP = MEC;
export const AGENT_GAS = 1_000_000n;

/** v2-a's services once narrowed: tab.explain falls outside. */
export const NARROWED = [SERVICES.watch.id, SERVICES.idcheck.id, SERVICES.grants.id];

export const COVER_FUND = 400_000n;
export const COVER_UNITS = 2;
export const ROUND = {
  region: "me_earth",
  min_kyc: 1,
  creator: "owner-a",
  approvers: ["approver-1", "approver-2"],
  funder: "approver-3",
  pool: 300_000n,
  contribution: 200_000n,
  leaf: 100_000n,
  payees: ["owner-b", "payee-1", "services"],
  approveWindowSecs: 900,
  payWindowSecs: 60,
};
/** A timelock below testnet's 60 s floor, which curation must not be able to set. */
export const BELOW_FLOOR_SECS = 30;
/** A protocol fee above the 500 bps cap. */
export const OVER_FEE_CAP_BPS = 600;

// ---------------------------------------------------------------- schemas

const schemas = new Map();
/** contracts/schema/<name>/<name>.json, read once. */
export function contractSchema(contract, repo = REPO) {
  const name = SCHEMAS[contract] ?? contract;
  if (!schemas.has(name)) {
    const file = join(repo, "contracts", "schema", name, `${name}.json`);
    if (!existsSync(file)) throw new Error(`no schema for ${name} at ${file}`);
    schemas.set(name, JSON.parse(readFileSync(file, "utf8")));
  }
  return schemas.get(name);
}

/** Every way `msg` breaks the contract's `execute` (or `query`) schema; none when it fits. */
export function messageErrors(contract, msg, kind = "execute") {
  const schema = contractSchema(contract)[kind];
  if (!schema) return [`${contract} has no ${kind} schema`];
  return schemaErrors(msg, schema);
}

/** `msg`, or a throw naming each schema error: nothing is signed that the contract's schema refuses. */
export function checked(contract, msg, kind = "execute") {
  const errors = messageErrors(contract, msg, kind);
  if (errors.length > 0) throw new Error(`${SCHEMAS[contract] ?? contract} ${kind} ${JSON.stringify(msg).slice(0, 200)} breaks the schema: ${errors.join("; ")}`);
  return msg;
}

// ---------------------------------------------------------------- message builders

const did = (c, role) => c.roles[role].did;
const target = (c, role, serviceId, seq) => ({ did: did(c, role), service_id: serviceId, denom: DENOM, seq });
const coin = (amount) => [{ denom: DENOM, amount: String(amount) }];

export const msgs = {
  registerOwner: () => ({ register_owner: { guardian: null } }),
  addAgent: (a, services) => ({
    add_agent: {
      agent: a.address,
      pubkey: a.pubkey,
      caps: [{ denom: DENOM, max_spend: String(AGENT_CAP) }],
      expiry: a.expiry,
      label: a.label,
      signature: a.consent,
      ...(services === undefined ? {} : { services }),
    },
  }),
  narrow: (a, services) => ({ update_agent: { agent: a.address, services } }),
  authorise: (serviceId, max, expiry) => ({ authorise: { service_id: serviceId, denom: DENOM, max: String(max), expiry } }),
  record: (items) => ({ record_deliveries: { items } }),
  settle: (s) => ({ settle: { did: s.did, service_id: s.service_id, denom: DENOM, through_seq: s.through_seq } }),
  settleBatch: (items) => ({ settle_batch: { items: items.map((s) => ({ did: s.did, service_id: s.service_id, denom: DENOM, through_seq: s.through_seq })) } }),
  openDispute: (t, reason) => ({ open_dispute: { ...t, reason_hash: sha256Hex(reason) } }),
  acceptDispute: (t) => ({ accept_dispute: t }),
  contestDispute: (t, reason) => ({ contest_dispute: { ...t, reason_hash: sha256Hex(reason) } }),
  escalateDispute: (t) => ({ escalate_dispute: t }),
  resolveExpired: (t) => ({ resolve_expired: t }),
  markDelinquent: (t) => ({ mark_delinquent: t }),
  fundCover: () => ({ fund_cover: {} }),
  claimCover: (didValue, serviceId) => ({ claim_cover: { did: didValue, service_id: serviceId, denom: DENOM } }),
  revokeAgent: (a) => ({ revoke_agent: { agent: a.address } }),
  freeze: () => ({ freeze: { did: null } }),
  unfreeze: () => ({ unfreeze: {} }),
  refreshLimit: (didValue) => ({ refresh_limit: { did: didValue, denom: DENOM } }),
  registerService: (service, operator, collection, windows) => ({
    register_service: {
      service_id: service.id,
      operator,
      collections: [{ denom: DENOM, address: collection }],
      prices: [{ tool: GROWTH_TOOL, denom: DENOM, unit_price: String(GROWTH_PRICE) }],
      settlement_window_secs: windows.settlement,
      dispute_window_secs: windows.dispute,
    },
  }),
  setTier: (serviceId, ownerDid) => ({ queue_change: { target: { service: { service_id: serviceId } }, change: { set_tier: { owner_did: ownerDid, tier: "curated" } } } }),
  setTimelock: (secs) => ({ queue_change: { target: { config: {} }, change: { set_timelock: { timelock_secs: secs } } } }),
  setBookTerms: (book, terms) => ({ queue_change: { target: { config: {} }, change: { set_book_terms: { book, terms } } } }),
  applyChange: (id) => ({ apply_change: { change_id: id } }),
  deposit: (serviceId) => ({ deposit: { service_id: serviceId } }),
  requestWithdraw: (serviceId, amount) => ({ request_withdraw: { service_id: serviceId, denom: DENOM, amount: String(amount) } }),
  cancelWithdraw: (serviceId) => ({ cancel_withdraw: { service_id: serviceId, denom: DENOM } }),
  createRound: (r) => ({
    create_round: {
      region: ROUND.region,
      min_kyc: ROUND.min_kyc,
      mode: "merkle",
      denom: DENOM,
      approvers: r.approvers,
      quorum: 2,
      approve_by: r.approveBy,
      pay_by: r.payBy,
      refund_to: r.refundTo,
      title: "Contract version 2 round on testnet",
      purpose_hash: sha256Hex("Tab contract version 2 on testnet: a version 2 tree, a second funder and a pro rata return"),
    },
  }),
  fundRound: (id) => ({ fund: { round_id: id } }),
  proposeSplit: (id) => ({ propose_split: { round_id: id, records_hash: sha256Hex(`v2 run records of round ${id}`), draft_hash: sha256Hex(`v2 run draft of round ${id}`) } }),
  approveSplit: (id, splitHash) => ({ approve_split: { round_id: id, split_hash: splitHash } }),
  claim: (id, claims) => ({ claim: { round_id: id, claims } }),
  closeRound: (id) => ({ close_round: { round_id: id } }),
};

/** One `record_deliveries` item as the book's JSON takes it (the gateway's own wire shape). */
export function deliveryItem({ agent, serviceId, tool, units, unitPrice, issuedAt, nonce, signature, requestHash }) {
  return {
    agent,
    service_id: serviceId,
    denom: DENOM,
    tool,
    units,
    expected_unit_price: String(unitPrice),
    issued_at: issuedAt,
    nonce: Number(nonce),
    delegate_pubkey: null,
    signature,
    ...(requestHash === undefined ? {} : { request_hash: requestHash }),
  };
}

// ---------------------------------------------------------------- the steps

/**
 * The run's steps in order. Each has `id` (the record label), `phase`,
 * `signer` (a roster role, an agent name, `curation` for a message the 2 of 3
 * multisig sends, or `gateway`), `contract`, `kind` (`tx`; `refused`: sent on
 * chain and meant to fail with `refusal`; `anyone`: the hosted keeper may send
 * it first; `inner`: carried by a curation proposal; `gateway`: sent by the
 * gateway's own code; `simulated`: read only), `proves`, and `build()`, which
 * reads the context `c` when it is called and returns `{ msg, funds }`.
 * Dynamic steps (applying queued changes, the final sweep) are named by `template`.
 */
export function steps(c) {
  const out = [];
  const add = (id, phase, signer, contract, kind, proves, build, extra = {}) => out.push({ id, phase, signer, contract, kind, proves, build, ...extra });
  const W = SERVICES.watch.id;
  const G = SERVICES.grants.id;
  const C = SERVICES.idcheck.id;
  const X = SERVICES.explain.id;

  // Setup.
  add("register_owner approver-1", "setup", "approver-1", "book", "tx", "approver-1 becomes an owner, for the growth phase", () => ({ msg: msgs.registerOwner() }), { optional: true });
  for (const [name, a] of Object.entries(AGENTS)) {
    add(`add_agent ${name}`, "setup", a.owner, "book", "tx", `${name} is added for ${a.owner} with its own consent (${a.for})`, () => ({ msg: msgs.addAgent(c.agents[name]) }));
  }
  const auths = [
    ["v2-a", X],
    ["v2-a", W],
    ["v2-a", C],
    ["v2-a", G],
    ["v2-r", X],
    ["v2-b", W],
    ["v2-b", G],
  ];
  for (const [name, serviceId] of auths) {
    add(`authorise ${name} ${serviceId}`, "setup", name, "book", "tx", `${name} authorises ${serviceId}`, () => ({ msg: msgs.authorise(serviceId, AGENT_CAP, c.authExpiry) }));
  }

  // Governance: the timelock floor, the fee cap and a book terms change.
  add("queue set_timelock below the floor", "governance", "curation", "registry", "refused", `curation cannot queue a ${BELOW_FLOOR_SECS} s timelock under the registry's floor`, () => ({ msg: msgs.setTimelock(BELOW_FLOOR_SECS) }), {
    refusal: "the timelock cannot go below its floor",
  });
  add("queue set_book_terms above the fee cap", "governance", "curation", "registry", "simulated", `a protocol fee of ${OVER_FEE_CAP_BPS} bps is refused when queued (cap 500 bps)`, () => ({ msg: msgs.setBookTerms(c.contracts.book, { protocol_fee_bps: OVER_FEE_CAP_BPS }) }), {
    refusal: "protocol_fee_bps must be at most 500",
  });
  add("queue set_book_terms unchanged", "governance", "curation", "registry", "inner", "set_book_terms applies through the timelock and the book reports it (tab_book_terms_set)", () => ({ msg: msgs.setBookTerms(c.contracts.book, { cover_share_bps: c.coverShareBps }) }));

  // Growth: three more owners' services.
  for (const s of GROWTH_SERVICES) {
    add(`register_service ${s.id}`, "growth", s.owner, "registry", "tx", `${s.owner} registers ${s.id}, operated by the services key`, () => ({ msg: msgs.registerService(s, c.roles.services.address, c.roles[s.owner].address, c.windows) }));
    add(`bond ${s.id}`, "growth", s.owner, "bond", "tx", `${s.owner} bonds ${s.id}`, () => ({ msg: msgs.deposit(s.id), funds: coin(GROWTH_BOND) }));
    add(`queue set_tier ${s.id}`, "growth", "curation", "registry", "inner", `curation curates ${s.id}`, () => ({ msg: msgs.setTier(s.id, did(c, s.owner)) }));
  }
  add("apply change", "governance", "steward-1", "registry", "tx", "a queued change applies after the timelock", () => ({ msg: msgs.applyChange(c.changeId) }), { template: true });

  // Allow-list, a request hash it was not signed over.
  add("update_agent v2-a services", "allow-list", "owner-a", "book", "tx", `owner-a narrows v2-a to ${NARROWED.join(", ")} (tab_agent_services)`, () => ({ msg: msgs.narrow(c.agents["v2-a"], NARROWED) }));
  add(`authorise v2-a ${X} after narrowing`, "allow-list", "v2-a", "book", "refused", `v2-a may not authorise ${X} once its owner listed its services`, () => ({ msg: msgs.authorise(X, AGENT_CAP, c.authExpiry) }), { refusal: "its owner listed the services it may" });
  add("record v2-a allow-list batch", "allow-list", "services", "book", "tx", `${X} refused (authorisation_missing, 17), three ${W} deliveries recorded, a claim carrying a request hash it was not signed over refused (signature_invalid, 15)`, () => ({ msg: msgs.record(c.items.allowList) }));

  // Claim version 2 with a request hash, through the gateway's own code.
  add("record_deliveries by the gateway", "request-hash", "gateway", "book", "gateway", `a call to ${C} through the gateway (in process) with a claim bound to its request: tab_delivery_request, the hash stored on the delivery`, () => ({ msg: msgs.record(c.items.gateway) }));
  add("settle owner-a after the gateway call", "request-hash", "owner-a", "book", "tx", "owner-a settles the gateway's delivery", () => ({ msg: msgs.settle(c.settles.gateway), funds: coin(c.settles.gateway.amount) }));

  // Refund, split and loss, in that order (only a loss starts the cooldown).
  add("open_dispute refund", "disputes", "owner-a", "book", "tx", "owner-a disputes a delivery", () => ({ msg: msgs.openDispute(target(c, "owner-a", W, c.seqs.refund), "v2 run: refund"), funds: coin(c.amounts.refund) }));
  add("accept_dispute refund", "disputes", "services", "book", "tx", "the service accepts: tab_dispute_refunded, and v2-a's spent falls by the refund", () => ({ msg: msgs.acceptDispute(target(c, "owner-a", W, c.seqs.refund)) }));
  add("open_dispute split", "disputes", "owner-a", "book", "tx", "owner-a disputes a second delivery", () => ({ msg: msgs.openDispute(target(c, "owner-a", W, c.seqs.split), "v2 run: split"), funds: coin(c.amounts.split) }));
  add("contest_dispute split", "disputes", "services", "book", "tx", "the service contests", () => ({ msg: msgs.contestDispute(target(c, "owner-a", W, c.seqs.split), "v2 run: contest split") }));
  add("escalate_dispute split", "disputes", "owner-a", "book", "tx", "owner-a escalates to curation", () => ({ msg: msgs.escalateDispute(target(c, "owner-a", W, c.seqs.split)) }));
  // A second dispute on a tab whose dispute is still open has no exemption from the cap (20 percent
  // of what the person has unsettled), so the third delivery is settled and the loss goes on another tab.
  add("settle owner-a past the escalated dispute", "disputes", "owner-a", "book", "tx", `a tab with an open dispute still settles: the third ${W} delivery is paid, the disputed ones stay out of the due`, () => ({ msg: msgs.settle(c.settles.spare), funds: coin(c.settles.spare.amount) }));
  add("record v2-a for the loss", "disputes", "services", "book", "tx", `one ${G} delivery, on a tab with no open dispute, for the dispute owner-a will lose`, () => ({ msg: msgs.record(c.items.loss) }));
  add("open_dispute loss", "disputes", "owner-a", "book", "tx", "owner-a disputes it (exempt from the cap: its tab has no open dispute)", () => ({ msg: msgs.openDispute(target(c, "owner-a", G, c.seqs.loss), "v2 run: loss"), funds: coin(c.amounts.loss) }));
  add("contest_dispute loss", "disputes", "services", "book", "tx", "the service contests and owner-a stays silent", () => ({ msg: msgs.contestDispute(target(c, "owner-a", G, c.seqs.loss), "v2 run: contest loss") }));
  add("resolve_expired loss", "disputes", "deployer", "book", "anyone", "the escalation window passes: upheld for the service, owner-a lost a dispute (lost_dispute_at)", () => ({ msg: msgs.resolveExpired(target(c, "owner-a", G, c.seqs.loss)) }));

  // Cooldown.
  add("settle owner-a before the cooldown check", "cooldown", "owner-a", "book", "tx", "owner-a's other open tabs are settled, so the dispute cap is exact", () => ({ msg: msgs.settleBatch(c.batches.beforeCooldown), funds: coin(c.batches.beforeCooldownTotal) }), { optional: true });
  add("record v2-a for the cooldown", "cooldown", "services", "book", "tx", `one ${G} delivery on a tab with no open dispute`, () => ({ msg: msgs.record(c.items.cooldown) }));
  add("open_dispute refused in the cooldown", "cooldown", "owner-a", "book", "refused", "a dispute the exemption would allow is refused within the cooldown after a loss", () => ({ msg: msgs.openDispute(target(c, "owner-a", G, c.seqs.cooldown), "v2 run: in the cooldown"), funds: coin(c.amounts.cooldown) }), {
    refusal: "disputes would reach",
  });
  add("settle owner-a after the refused dispute", "cooldown", "owner-a", "book", "tx", "owner-a settles that delivery", () => ({ msg: msgs.settle(c.settles.cooldown), funds: coin(c.settles.cooldown.amount) }));

  // Cover pool.
  add("fund_cover", "cover", "deployer", "book", "tx", "anyone adds to the cover pool (tab_cover_funded)", () => ({ msg: msgs.fundCover(), funds: coin(c.coverFund) }));
  add("record v2-b for cover", "cover", "services", "book", "tx", `one ${W} delivery for owner-b, left unpaid`, () => ({ msg: msgs.record(c.items.cover) }));
  add("mark_delinquent owner-b", "cover", "deployer", "book", "anyone", "the delivery passes its settle_by: owner-b is delinquent", () => ({ msg: msgs.markDelinquent(target(c, "owner-b", W, c.seqs.cover)) }));
  add("claim_cover owner-b", "cover", "services", "book", "tx", "the curated service's operator claims cover (tab_cover_paid)", () => ({ msg: msgs.claimCover(did(c, "owner-b"), W) }));
  add("settle owner-b covered tab", "cover", "owner-b", "book", "tx", "owner-b settles: the pool is paid back first (tab_cover_refilled), the fee on the rest splits between the pool and the curation multisig", () => ({ msg: msgs.settle(c.settles.cover), funds: coin(c.settles.cover.amount) }));

  // Growth by owner.
  for (const serviceId of Object.keys(GROWTH_UNITS)) {
    add(`authorise v2-g ${serviceId}`, "growth", "v2-g", "book", "tx", `v2-g authorises ${serviceId}`, () => ({ msg: msgs.authorise(serviceId, AGENT_CAP, c.authExpiry) }));
  }
  GROWTH_BATCHES.forEach((batch, i) => {
    add(`record v2-g growth batch ${i + 1}`, "growth", "services", "book", "tx", `${batch.join(", ")} bill approver-1`, () => ({ msg: msgs.record(c.items[`growth${i + 1}`]) }));
    add(`settle_batch approver-1 growth batch ${i + 1}`, "growth", "approver-1", "book", "tx", "approver-1 settles on time", () => ({ msg: msgs.settleBatch(c.batches[`growth${i + 1}`]), funds: coin(c.batches[`growth${i + 1}Total`]) }));
  });
  add("refresh_limit approver-1", "growth", "deployer", "book", "anyone", "approver-1's limit, counted by service owner, the own service left out", () => ({ msg: msgs.refreshLimit(did(c, "approver-1")) }));

  // Split ends.
  add("resolve_expired split", "disputes", "deployer", "book", "anyone", "curation stays silent: the escrow splits 50/50 (outcome split, tab_dispute_refunded)", () => ({ msg: msgs.resolveExpired(target(c, "owner-a", W, c.seqs.split)) }));

  // Revocation.
  add("revoke_agent v2-r", "revocation", "owner-a", "book", "tx", "owner-a revokes v2-r (revoked_at)", () => ({ msg: msgs.revokeAgent(c.agents["v2-r"]) }));
  add("record v2-r around its revocation", "revocation", "services", "book", "tx", "the claim signed before the revocation is recorded, the one after refused (agent_revoked, 2)", () => ({ msg: msgs.record(c.items.revocation) }));
  add("settle owner-a after the revocation", "revocation", "owner-a", "book", "tx", "owner-a settles it", () => ({ msg: msgs.settle(c.settles.revocation), funds: coin(c.settles.revocation.amount) }));

  // Bond credit grace.
  add("record v2-b before the withdrawal request", "grace", "services", "book", "tx", `one ${G} delivery for owner-b`, () => ({ msg: msgs.record(c.items.graceBefore) }));
  add(`request_withdraw ${G}`, "grace", "services", "bond", "tx", `the services key requests all of ${G}'s free Bond`, () => ({ msg: msgs.requestWithdraw(G, c.graceAmount) }));
  add("settle owner-b during the grace", "grace", "owner-b", "book", "tx", "settled during the grace: the record is bonded", () => ({ msg: msgs.settle(c.settles.graceBefore), funds: coin(c.settles.graceBefore.amount) }));
  add("record v2-b after the grace", "grace", "services", "book", "tx", `another ${G} delivery once the grace has ended`, () => ({ msg: msgs.record(c.items.graceAfter) }));
  add("settle owner-b after the grace", "grace", "owner-b", "book", "tx", "settled after the grace: the record is not bonded", () => ({ msg: msgs.settle(c.settles.graceAfter), funds: coin(c.settles.graceAfter.amount) }));
  add(`cancel_withdraw ${G}`, "grace", "services", "bond", "tx", `the Bond of ${G} is free again`, () => ({ msg: msgs.cancelWithdraw(G) }), { restores: true });

  // Freeze.
  add("freeze owner-b", "freeze", "owner-b", "book", "tx", "owner-b freezes (frozen_at)", () => ({ msg: msgs.freeze() }));
  add("record v2-b around the freeze", "freeze", "services", "book", "tx", "the claim signed before the freeze is recorded, the one after refused (owner_frozen, 4)", () => ({ msg: msgs.record(c.items.freeze) }));
  add("unfreeze owner-b", "freeze", "owner-b", "book", "tx", "owner-b unfreezes", () => ({ msg: msgs.unfreeze() }), { restores: true });
  add("settle owner-b after the freeze", "freeze", "owner-b", "book", "tx", "owner-b settles it", () => ({ msg: msgs.settle(c.settles.freeze), funds: coin(c.settles.freeze.amount) }));

  // Round.
  add("create_round", "round", ROUND.creator, "rounds", "tx", "owner-a creates a Merkle round (pro rata return rule, tab_round_contribution)", () => ({ msg: msgs.createRound(c.round), funds: coin(ROUND.pool) }));
  add("fund the round", "round", ROUND.funder, "rounds", "tx", `${ROUND.funder} adds to the pool (tab_round_funded, tab_round_contribution, 2 funders)`, () => ({ msg: msgs.fundRound(c.round.id), funds: coin(ROUND.contribution) }));
  add("propose_split", "round", ROUND.creator, "rounds", "tx", "owner-a proposes a split", () => ({ msg: msgs.proposeSplit(c.round.id) }));
  add("seal_tree version 2", "round", ROUND.creator, "rounds", "tx", "owner-a seals a version 2 tree (tab_tree_version 2)", () => ({ msg: c.round.seal }));
  add("approve_split approver-1", "round", "approver-1", "rounds", "tx", "approver-1 approves", () => ({ msg: msgs.approveSplit(c.round.id, c.round.splitHash) }));
  add("approve_split approver-2 and claim every leaf", "round", "approver-2", "rounds", "tx", "approver-2 reaches quorum and claims every leaf with its version 2 proof", () => ({
    msgs: [msgs.approveSplit(c.round.id, c.round.splitHash), msgs.claim(c.round.id, c.round.claims)],
  }));
  add("close_round", "round", "deployer", "rounds", "anyone", "the close returns the unpaid pool pro rata to both funders (tab_contribution_returned)", () => ({ msg: msgs.closeRound(c.round.id) }));

  // The cooldown ends.
  add("record v2-a after the cooldown", "cooldown", "services", "book", "tx", `one ${G} delivery once the cooldown has passed`, () => ({ msg: msgs.record(c.items.afterCooldown) }));
  add("open_dispute after the cooldown", "cooldown", "owner-a", "book", "tx", "the same kind of dispute opens once the cooldown has passed", () => ({ msg: msgs.openDispute(target(c, "owner-a", G, c.seqs.afterCooldown), "v2 run: after the cooldown"), funds: coin(c.amounts.afterCooldown) }));
  add("accept_dispute after the cooldown", "cooldown", "services", "book", "tx", "the service accepts it", () => ({ msg: msgs.acceptDispute(target(c, "owner-a", G, c.seqs.afterCooldown)) }));

  add("sweep", "sweep", "owner-a", "book", "tx", "anything this run left open is settled, so no one is marked delinquent", () => ({ msg: msgs.settleBatch(c.batches.sweep), funds: coin(c.batches.sweepTotal) }), { template: true });
  return out;
}

/** The step called `id`; throws on an unknown id, so nothing outside the plan is sent. */
export function stepOf(list, id) {
  const step = list.find((s) => s.id === id);
  if (!step) throw new Error(`no step ${JSON.stringify(id)} in the v2 plan`);
  return step;
}

/** The wasm messages of a built step: `[{ contract, msg }]`. */
export function builtMessages(step) {
  const built = step.build();
  const list = built.msgs ?? [built.msg];
  return { list, funds: built.funds ?? [] };
}

// ---------------------------------------------------------------- the dry run

/** Stand-in values for every field a step reads: hashes of names, so the output is stable. */
export function standInContext({ contracts } = {}) {
  const bytes = (seed, length) => {
    let out = Buffer.alloc(0);
    for (let i = 0; out.length < length; i += 1) out = Buffer.concat([out, createHash("sha256").update(`${seed}/${i}`).digest()]);
    return out.subarray(0, length);
  };
  const address = (name) => `me1${bytes(name, 19).toString("hex").slice(0, 38)}`;
  const roles = {};
  const ROLE_NAMES = ["owner-a", "owner-b", "approver-1", "approver-2", "approver-3", "services", "payee-1", "steward-1", "steward-2", "deployer"];
  ROLE_NAMES.forEach((role, i) => {
    roles[role] = { address: address(role), did: String(2612130000000 + i) };
  });
  const now = 1_797_900_000;
  const agents = Object.fromEntries(
    Object.entries(AGENTS).map(([name, a]) => [
      name,
      { address: address(name), pubkey: Buffer.concat([Buffer.from([2]), bytes(`${name}/key`, 32)]).toString("base64"), consent: bytes(`${name}/consent`, 64).toString("base64"), expiry: now + 30 * 86_400, label: a.label },
    ]),
  );
  const sig = (seed) => bytes(seed, 64).toString("base64");
  let nonce = 1_797_900_000_000;
  const item = (agent, service, units, extra = {}) =>
    deliveryItem({ agent: agents[agent].address, serviceId: service.id, tool: service.tool, units, unitPrice: service.price, issuedAt: now, nonce: (nonce += 1), signature: sig(`${agent}/${nonce}`), ...extra });
  const W = SERVICES.watch;
  const G = SERVICES.grants;
  const growthService = (id) => Object.values(SERVICES).find((s) => s.id === id) ?? { id, tool: GROWTH_TOOL, price: GROWTH_PRICE };
  const settle = (role, service, seq, amount) => ({ did: roles[role].did, service_id: service.id, through_seq: seq, amount });
  const growthBatch = (batch) => batch.map((id) => settle("approver-1", growthService(id), 1, BigInt(GROWTH_UNITS[id]) * growthService(id).price));
  const total = (list) => list.reduce((sum, s) => sum + BigInt(s.amount), 0n);
  const leaves = ROUND.payees.map((role, index) => ({
    index,
    address: roles[role].address,
    did: roles[role].did,
    amount: String(ROUND.leaf),
    note_hash: sha256Hex(`leaf ${index}`),
    proof: [0, 1].map((k) => bytes(`proof ${index} ${k}`, 48).toString("hex")),
  }));
  const c = {
    chainId: "mechain_400-1",
    contracts: contracts ?? { book: address("tab-book"), registry: address("tab-registry"), bond: address("tab-bond"), rounds: address("tab-rounds"), curation: address("curation") },
    roles,
    agents,
    now,
    authExpiry: now + 30 * 86_400,
    windows: { settlement: 300, dispute: 240 },
    coverShareBps: 5000,
    coverFund: COVER_FUND,
    graceAmount: 5_000_000n,
    changeId: 1,
    seqs: { refund: 7, split: 8, spare: 9, loss: 4, cooldown: 5, afterCooldown: 6, cover: 1 },
    amounts: { refund: W.price, split: W.price, loss: G.price, cooldown: G.price, afterCooldown: G.price },
    items: {
      allowList: [item("v2-a", SERVICES.explain, 1), item("v2-a", W, 1), item("v2-a", W, 1), item("v2-a", W, 1), item("v2-a", W, 1, { requestHash: sha256Hex("a request it was not signed over") })],
      gateway: [item("v2-a", SERVICES.idcheck, 1, { requestHash: sha256Hex("POST /tab.demo.c/meter/meid.lookup") })],
      loss: [item("v2-a", G, 1)],
      cooldown: [item("v2-a", G, 1)],
      afterCooldown: [item("v2-a", G, 1)],
      cover: [item("v2-b", W, COVER_UNITS)],
      revocation: [item("v2-r", SERVICES.explain, 1), item("v2-r", SERVICES.explain, 1)],
      graceBefore: [item("v2-b", G, 1)],
      graceAfter: [item("v2-b", G, 1)],
      freeze: [item("v2-b", G, 1), item("v2-b", G, 1)],
      growth1: GROWTH_BATCHES[0].map((id) => item("v2-g", growthService(id), GROWTH_UNITS[id])),
      growth2: GROWTH_BATCHES[1].map((id) => item("v2-g", growthService(id), GROWTH_UNITS[id])),
    },
    settles: {
      gateway: settle("owner-a", SERVICES.idcheck, 13, SERVICES.idcheck.price),
      spare: settle("owner-a", W, 9, W.price),
      cooldown: settle("owner-a", G, 5, G.price),
      cover: settle("owner-b", W, 1, BigInt(COVER_UNITS) * W.price),
      revocation: settle("owner-a", SERVICES.explain, 6, SERVICES.explain.price),
      graceBefore: settle("owner-b", G, 1, G.price),
      graceAfter: settle("owner-b", G, 2, G.price),
      freeze: settle("owner-b", G, 3, G.price),
    },
    batches: {},
    round: {
      id: 9,
      approvers: ROUND.approvers.map((r) => roles[r].address),
      approveBy: now + ROUND.approveWindowSecs,
      payBy: now + ROUND.approveWindowSecs + ROUND.payWindowSecs,
      refundTo: roles[ROUND.creator].address,
      seal: { seal_tree: { round_id: 9, root: bytes("root", 32).toString("hex"), line_count: ROUND.payees.length, total: String(BigInt(ROUND.payees.length) * ROUND.leaf), tree_version: 2, top_hash: bytes("top", 32).toString("hex") } },
      splitHash: bytes("split", 32).toString("hex"),
      claims: leaves,
    },
  };
  c.batches.beforeCooldown = [settle("owner-a", SERVICES.explain, 5, SERVICES.explain.price)];
  c.batches.beforeCooldownTotal = total(c.batches.beforeCooldown);
  GROWTH_BATCHES.forEach((batch, i) => {
    c.batches[`growth${i + 1}`] = growthBatch(batch);
    c.batches[`growth${i + 1}Total`] = total(c.batches[`growth${i + 1}`]);
  });
  c.batches.sweep = [settle("owner-a", G, 6, G.price)];
  c.batches.sweepTotal = total(c.batches.sweep);
  return c;
}

/**
 * Builds every step of the plan with stand-in values and checks each wasm
 * message against its contract's schema. Returns `{ rows, failures }`: one
 * row per message, `ok` false with the schema's errors for any that breaks it.
 */
export function checkPlan(c = standInContext()) {
  const rows = [];
  for (const step of steps(c)) {
    let built;
    try {
      built = builtMessages(step);
    } catch (error) {
      rows.push({ step, contract: step.contract, ok: false, errors: [`build failed: ${error.message}`] });
      continue;
    }
    for (const msg of built.list) {
      const errors = messageErrors(step.contract, msg);
      rows.push({ step, contract: step.contract, msg, funds: built.funds, ok: errors.length === 0, errors });
    }
  }
  return { rows, failures: rows.filter((r) => !r.ok) };
}
