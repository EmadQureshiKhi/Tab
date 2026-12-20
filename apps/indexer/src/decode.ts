/**
 * Tab's events as the indexer reads them: every `tab_*` event of
 * `contracts/EVENTS.md`, each attribute checked against the type it carries.
 *
 * `@tabai/chain` already refuses events from untrusted contracts and events
 * that lack a listed attribute. This module adds the value checks (a sequence
 * number is a whole number, a flag is `true` or `false`, an address is an
 * `me1` address), so a projection never writes a value it would misreport.
 * An event that fails is kept in the raw log with the reason and left out of
 * every projection, and the health endpoint counts it.
 */

import { TAB_EVENTS, type TabEventName } from "@tabai/chain";
import { isDenom, isMeAddress, isServiceId, isToolName } from "@tabai/shared";

/** How one attribute is read. Every kind except the `opt*` and `list` kinds refuses `none`. */
export type AttrKind =
  | "text"
  | "opt"
  | "u64"
  | "optu64"
  | "amount"
  | "bool"
  | "list"
  | "hex"
  | "opthex"
  | "addr"
  | "optaddr"
  | "denom"
  | "service"
  | "optservice"
  | "tool"
  | "did";

const service = "service" as const;
const denom = "denom" as const;
const did = "did" as const;
const u64 = "u64" as const;
const amount = "amount" as const;

/** Every event, every attribute, and how it is read. Checked against `TAB_EVENTS` by the tests. */
export const EVENT_SPEC = {
  service_registered: {
    service_id: service,
    owner: "addr",
    owner_did: did,
    operator: "addr",
    denoms: "list",
    prices: u64,
    settlement_window_secs: u64,
    dispute_window_secs: u64,
  },
  change_queued: { change_id: u64, target: "text", kind: "text", proposer: "addr", eta: u64 },
  change_applied: { change_id: u64, target: "text", kind: "text" },
  change_cancelled: { change_id: u64, target: "text", kind: "text", by: "addr" },
  service_tier: { service_id: service, tier: "text" },
  service_paused: { service_id: service, paused: "bool" },
  upgrades_renounced: { cleared: "list" },
  change_dropped: { change_id: u64, target: "text", kind: "text", reason: "text", superseded_by: "optu64" },
  bond_deposited: { service_id: service, denom, amount, from: "addr", free: amount },
  bond_withdraw_requested: { service_id: service, denom, amount, pending: amount, notice_ends: u64, free: amount },
  bond_withdraw_cancelled: { service_id: service, denom, amount, free: amount },
  bond_withdrawn: { service_id: service, denom, amount, to: "addr", free: amount },
  bond_taken: { service_id: service, denom, amount, to: "addr", free: amount, pending: amount },
  vault_set: { vault: "addr" },
  vault_proposed: { vault: "addr", proposed_by: "addr", accept_after: u64 },
  vault_proposal_cancelled: { vault: "addr", by: "addr" },
  owner_registered: { did, owner: "addr", guardian: "optaddr" },
  guardian_set: { did, guardian: "optaddr" },
  agent_added: { did, agent: "addr", label: "opt", expiry: u64, caps: "list" },
  agent_updated: { did, agent: "addr", label: "opt", expiry: u64, caps: "list" },
  agent_services: { did, agent: "addr", services: "list" },
  agent_revoked: { did, agent: "addr" },
  frozen: { did, by: "addr" },
  unfrozen: { did },
  authorised: { did, agent: "addr", service_id: service, denom, max: amount, expiry: u64 },
  authorisation_revoked: { did, agent: "addr", service_id: service, denom },
  counterparty_removed: { did, service_id: service, denom },
  delegate_set: { did, agent: "addr", delegate: "hex", expiry: u64 },
  delegate_revoked: { did, agent: "addr", delegate: "hex" },
  delivery_recorded: {
    index: u64,
    did,
    agent: "addr",
    service_id: service,
    denom,
    seq: u64,
    tool: "tool",
    units: u64,
    unit_price: amount,
    amount,
    from_prepaid: amount,
    nonce: u64,
    claim_hash: "hex",
  },
  delivery_request: { did, service_id: service, denom, seq: u64, request_hash: "hex" },
  delivery_rejected: { index: u64, code: u64, reason: "text", agent: "opt", service_id: "opt" },
  settled: {
    did,
    service_id: service,
    denom,
    from_seq: u64,
    through_seq: u64,
    due: amount,
    to_service: amount,
    fee: amount,
    to_vault: amount,
    to_prepaid: amount,
    on_time: "bool",
    payer: "addr",
  },
  history_recorded: { did, denom, index: u64, service_id: service, curated: "bool", bonded: "bool" },
  prepaid: { ref: "text", payer: "addr", service_id: service, denom, amount, fee: amount },
  delinquent_marked: { did, service_id: service, denom, seq: u64, by: "addr" },
  delinquent_cleared: { did, service_id: service, denom, seq: u64 },
  limit_refreshed: { did, denom, tier: "text", limit: amount },
  credit_returned: { did, service_id: service, denom, amount, to: "addr", by: "addr" },
  financed: { did, service_id: service, denom, through_seq: u64, face: amount, paid: amount, to: "addr" },
  vault_released: { vault: "addr" },
  vault_removal_proposed: { vault: "addr", service_id: service, denom, witnessed: "bool", proposed_by: "addr", remove_after: u64 },
  vault_removed: { vault: "addr", by: "addr" },
  vault_hook_held: { id: u64, did, service_id: service, denom, source: "text", seq: u64, amount, vault: "addr" },
  vault_hook_delivered: { id: u64, vault: "addr", amount },
  book_terms_set: { terms: "list" },
  cover_funded: { denom, amount, by: "addr", pool: amount },
  cover_paid: { did, service_id: service, denom, amount, to: "addr", covered: amount, pool: amount, by: "addr" },
  cover_refilled: { did, service_id: service, denom, amount, covered: amount, pool: amount },
  dispute_opened: { did, service_id: service, denom, seq: u64, amount, reason_hash: "hex", deadline: u64 },
  dispute_accepted: { did, service_id: service, denom, seq: u64, amount },
  dispute_contested: { did, service_id: service, denom, seq: u64, reason_hash: "hex", deadline: u64 },
  dispute_escalated: { did, service_id: service, denom, seq: u64, deadline: u64 },
  dispute_ruled: { did, service_id: service, denom, seq: u64, for_owner: "bool", amount, to: "addr" },
  dispute_expired: { did, service_id: service, denom, seq: u64, outcome: "text", amount, to: "addr" },
  dispute_refunded: { did, service_id: service, denom, seq: u64, agent: "addr", amount },
  round_created: {
    round_id: u64,
    creator: "addr",
    creator_did: did,
    region: "text",
    min_kyc: u64,
    denom,
    pool: amount,
    approvers: "list",
    quorum: u64,
    approve_by: u64,
    pay_by: u64,
  },
  round_mode: { round_id: u64, mode: "text" },
  round_funded: { round_id: u64, from: "addr", amount, pool: amount },
  round_contribution: { round_id: u64, funder: "addr", amount, contribution: amount, funders: u64 },
  split_proposed: { round_id: u64, split_version: u64, records_hash: "hex", draft_hash: "hex" },
  lines_appended: { round_id: u64, split_version: u64, first_index: u64, count: u64, total: amount },
  split_sealed: { round_id: u64, split_version: u64, split_hash: "hex", line_count: u64, total: amount },
  tree_sealed: { round_id: u64, split_version: u64, root: "hex", split_hash: "hex", line_count: u64, total: amount },
  tree_version: { round_id: u64, split_version: u64, tree_version: u64, top_hash: "opthex" },
  split_approved: { round_id: u64, split_version: u64, approver: "addr", did, approvals: u64, quorum_reached: "bool" },
  approval_revoked: { round_id: u64, split_version: u64, approver: "addr", did, approvals: u64 },
  approval_dropped: { round_id: u64, split_version: u64, approver: "addr", did, reason: "text", approvals: u64 },
  round_paid: { round_id: u64, cursor: u64, paid_count: u64, skipped_count: u64, paid_amount: amount, skipped_amount: amount, done: "bool" },
  round_claimed: {
    round_id: u64,
    paid_count: u64,
    skipped_count: u64,
    paid_amount: amount,
    skipped_amount: amount,
    processed: u64,
    done: "bool",
  },
  line_paid: { round_id: u64, index: u64, address: "addr", amount },
  line_skipped: { round_id: u64, index: u64, address: "addr", amount, reason: "text" },
  round_closed: { round_id: u64, returned: amount, skipped: amount, refund_to: "addr" },
  round_cancelled: { round_id: u64, returned: amount, skipped: amount, refund_to: "addr" },
  contribution_returned: { round_id: u64, funder: "addr", contribution: amount, amount, to: "addr" },
  vault_deposited: { lender: "addr", amount, shares: amount, total_assets: amount, total_shares: amount },
  vault_redeem_requested: { lender: "addr", shares: amount, batch: u64 },
  vault_queue_filled: { batches: u64, shares: amount, cash: amount, queued: amount, idle: amount },
  vault_withdrawn: { lender: "addr", amount },
  vault_recovery_claimed: { write_down_id: u64, lender: "addr", amount },
  vault_advanced: {
    did,
    service_id: service,
    from_seq: u64,
    through_seq: u64,
    face: amount,
    advance: amount,
    discount: amount,
    paid: amount,
    holdback: amount,
  },
  vault_collected: {
    did,
    service_id: service,
    source: "text",
    seq: u64,
    amount,
    principal: amount,
    income: amount,
    fee: amount,
    holdback: amount,
    clawback: amount,
    to_lenders: amount,
    to_service: amount,
  },
  vault_loss: {
    did,
    service_id: service,
    cause: "text",
    seq: u64,
    face: amount,
    loss: amount,
    from_holdback: amount,
    from_bond: amount,
    uncovered: amount,
    write_down_id: "optu64",
  },
  vault_service_paid: { service_id: service, amount, to: "addr" },
  vault_params_proposed: {
    proposed_by: "addr",
    accept_after: u64,
    advance_bps: u64,
    discount_bps: u64,
    bond_cover_bps: u64,
    did_cap_bps: u64,
    treasury_share_bps: u64,
    write_down_windows: u64,
    min_hold_secs: u64,
  },
  vault_params_set: {
    advance_bps: u64,
    discount_bps: u64,
    bond_cover_bps: u64,
    did_cap_bps: u64,
    treasury_share_bps: u64,
    write_down_windows: u64,
    min_hold_secs: u64,
  },
  vault_params_cancelled: { by: "addr" },
} as const satisfies Record<TabEventName, Record<string, AttrKind>>;

export type EventName = keyof typeof EVENT_SPEC;

/** A checked attribute value. */
export type AttrValue = string | number | boolean | null | readonly string[];

const UINT = /^(0|[1-9][0-9]*)$/;
const HEX = /^[0-9a-f]+$/;

/** Reads one attribute, or names why it is malformed. */
function readAttr(kind: AttrKind, raw: string | null): { value: AttrValue } | { problem: string } {
  const required = (check: (value: string) => boolean, what: string): { value: AttrValue } | { problem: string } =>
    raw !== null && check(raw) ? { value: raw } : { problem: `is not ${what}: ${String(raw).slice(0, 80)}` };
  switch (kind) {
    case "text":
      return required((value) => value.length > 0 && value.length <= 512, "text");
    case "opt":
      return { value: raw };
    case "u64":
    case "optu64": {
      if (raw === null && kind === "optu64") return { value: null };
      if (raw === null || !UINT.test(raw)) return { problem: `is not a whole number: ${String(raw).slice(0, 80)}` };
      const value = Number(raw);
      return Number.isSafeInteger(value) ? { value } : { problem: `is above 2^53 - 1: ${raw}` };
    }
    case "amount":
      return required((value) => UINT.test(value) && value.length <= 39, "an amount");
    case "bool":
      return raw === "true" || raw === "false" ? { value: raw === "true" } : { problem: `is not true or false: ${String(raw)}` };
    case "list":
      return { value: raw === null ? [] : raw.split(",").filter((item) => item.length > 0) };
    case "hex":
      return required((value) => HEX.test(value) && value.length % 2 === 0, "lowercase hex");
    case "opthex":
      return raw === null ? { value: null } : required((value) => HEX.test(value), "lowercase hex");
    case "addr":
      return required((value) => isMeAddress(value), "an me1 address");
    case "optaddr":
      return raw === null ? { value: null } : required((value) => isMeAddress(value), "an me1 address");
    case "denom":
      return required(isDenom, "a denom");
    case "service":
      return required(isServiceId, "a service id");
    case "optservice":
      return raw === null ? { value: null } : required(isServiceId, "a service id");
    case "tool":
      return required(isToolName, "a tool name");
    case "did":
      return required((value) => value.trim().length > 0 && value.length <= 256, "a DID");
  }
}

/** A checked event. */
export interface DecodedEvent {
  readonly name: EventName;
  readonly values: Readonly<Record<string, AttrValue>>;
}

export const isEventName = (name: string): name is EventName => Object.hasOwn(EVENT_SPEC, name);

/** Checks every attribute of a Tab event. */
export function decodeEvent(name: string, attributes: Readonly<Record<string, string | null>>): { event: DecodedEvent } | { problem: string } {
  if (!isEventName(name)) return { problem: `tab_${name} is not an event this indexer knows` };
  const values: Record<string, AttrValue> = {};
  for (const [key, kind] of Object.entries(EVENT_SPEC[name]) as [string, AttrKind][]) {
    if (!Object.hasOwn(attributes, key)) return { problem: `${key} is missing` };
    const read = readAttr(kind, attributes[key] ?? null);
    if ("problem" in read) return { problem: `${key} ${read.problem}` };
    values[key] = read.value;
  }
  return { event: { name, values } };
}

/** Typed reads of a checked event's values, for the projections. */
export class Values {
  readonly #values: Readonly<Record<string, AttrValue>>;

  constructor(values: Readonly<Record<string, AttrValue>>) {
    this.#values = values;
  }

  #get(key: string): AttrValue {
    if (!Object.hasOwn(this.#values, key)) throw new Error(`event value ${key} is absent`);
    return this.#values[key] as AttrValue;
  }

  text(key: string): string {
    const value = this.#get(key);
    if (typeof value !== "string") throw new Error(`event value ${key} is not text`);
    return value;
  }

  opt(key: string): string | null {
    const value = this.#get(key);
    if (value !== null && typeof value !== "string") throw new Error(`event value ${key} is not text`);
    return value;
  }

  optNum(key: string): number | null {
    const value = this.#get(key);
    if (value !== null && typeof value !== "number") throw new Error(`event value ${key} is not a number`);
    return value;
  }

  num(key: string): number {
    const value = this.#get(key);
    if (typeof value !== "number") throw new Error(`event value ${key} is not a number`);
    return value;
  }

  bool(key: string): boolean {
    const value = this.#get(key);
    if (typeof value !== "boolean") throw new Error(`event value ${key} is not a flag`);
    return value;
  }

  /** Every value, for a projection that keeps the whole event. */
  all(): Readonly<Record<string, AttrValue>> {
    return this.#values;
  }

  list(key: string): readonly string[] {
    const value = this.#get(key);
    if (!Array.isArray(value)) throw new Error(`event value ${key} is not a list`);
    return value as readonly string[];
  }
}

/** Every event name the projections apply. */
export const EVENT_NAMES = Object.keys(EVENT_SPEC) as EventName[];

/** The event's spec matches the generated table: the same attributes, in order. Used by the tests. */
export const specMatchesTable = (name: EventName): boolean => {
  const listed = (TAB_EVENTS as Record<string, { attributes: readonly string[] }>)[name]?.attributes ?? [];
  const spec = Object.keys(EVENT_SPEC[name]);
  return listed.length === spec.length && listed.every((key, index) => spec[index] === key);
};
