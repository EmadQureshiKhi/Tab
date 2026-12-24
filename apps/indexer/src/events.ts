/**
 * The public event catalogue: what each of Tab's chain events is called and
 * what its body holds in `/v1/events` and in a webhook.
 *
 * `decode.ts` says what the contracts emit; this module says what outsiders
 * are promised. A type is a dotted name (`dispute.opened`), so a filter can
 * name a family (`dispute.*`). A body is the event's own attributes in
 * camelCase, with the few changes listed in {@link SHAPES}: an amount needs
 * its denom beside it, caps are objects, and a sealed split is one type for
 * both kinds of round.
 *
 * A type and the fields of its body never change once published. New events
 * get new types; a filter by family picks them up.
 */

import type { AttrKind, AttrValue, EventName } from "./decode.js";
import { EVENT_SPEC } from "./decode.js";
import { parseCaps } from "./projections/book.js";

interface PublicEvent {
  readonly type: string;
  /** One sentence for the reference; what a stranger needs to know, not how the contract does it. */
  readonly summary: string;
}

export const PUBLIC_EVENTS = {
  service_registered: { type: "service.registered", summary: "A service was registered." },
  service_tier: { type: "service.tier_set", summary: "A service's tier changed." },
  service_paused: { type: "service.pause_set", summary: "Curation paused or resumed a service." },
  change_queued: { type: "change.queued", summary: "A change to a service, or to the registry's own config, was queued behind the timelock." },
  change_applied: { type: "change.applied", summary: "A queued change took effect; read the service again." },
  change_cancelled: { type: "change.cancelled", summary: "A queued change was cancelled." },
  change_dropped: { type: "change.dropped", summary: "A queued change was superseded by a later one, or expired." },
  upgrades_renounced: { type: "registry.upgrades_renounced", summary: "Curation gave up contract upgrades for good." },
  bond_deposited: { type: "bond.deposited", summary: "Funds were added to a service's Bond." },
  bond_withdraw_requested: { type: "bond.withdrawal_requested", summary: "A service's owner asked to withdraw from its Bond; the notice period started." },
  bond_withdraw_cancelled: { type: "bond.withdrawal_cancelled", summary: "A pending Bond withdrawal went back to the free Bond." },
  bond_withdrawn: { type: "bond.withdrawn", summary: "A Bond withdrawal was paid out after its notice." },
  bond_taken: { type: "bond.taken", summary: "The vault took part of a Bond for a loss on a financed tab." },
  owner_registered: { type: "owner.registered", summary: "A person registered as an owner." },
  guardian_set: { type: "owner.guardian_set", summary: "An owner set or cleared their guardian." },
  frozen: { type: "owner.frozen", summary: "Every agent of a person was stopped." },
  unfrozen: { type: "owner.unfrozen", summary: "The owner lifted a freeze." },
  counterparty_removed: { type: "owner.counterparty_removed", summary: "An owner removed a service from the ones they deal with in a denom." },
  agent_added: { type: "agent.added", summary: "An owner registered an agent key." },
  agent_updated: { type: "agent.updated", summary: "An owner changed an agent's caps, expiry or label." },
  agent_services: { type: "agent.services_set", summary: "An owner set which services an agent may use; `*` is any service." },
  agent_revoked: { type: "agent.revoked", summary: "An owner revoked an agent for good." },
  authorised: { type: "agent.authorised", summary: "An agent authorised a service to bill it in a denom, up to a maximum." },
  authorisation_revoked: { type: "agent.authorisation_revoked", summary: "An agent ended an authorisation." },
  delegate_set: { type: "agent.delegate_set", summary: "An agent let another key sign metering claims for it." },
  delegate_revoked: { type: "agent.delegate_revoked", summary: "An agent ended a delegate." },
  delivery_recorded: { type: "delivery.recorded", summary: "A service recorded one delivery on a person's tab." },
  delivery_request: { type: "delivery.request_bound", summary: "The delivery just recorded was bound to the request it answered." },
  delivery_rejected: { type: "delivery.rejected", summary: "The book refused one delivery of a batch; the rest of the batch still applied." },
  settled: { type: "settlement.recorded", summary: "A tab was paid through a delivery." },
  history_recorded: { type: "settlement.history_recorded", summary: "A settlement was written to the person's history, which the credit limit is computed from." },
  prepaid: { type: "prepayment.recorded", summary: "A call was paid for up front, outside credit." },
  delinquent_marked: { type: "tab.delinquent", summary: "A tab was marked overdue; every agent of the person is blocked until it is settled." },
  delinquent_cleared: { type: "tab.delinquency_cleared", summary: "A settlement paid past the delivery an overdue mark was set on." },
  credit_returned: { type: "tab.credit_returned", summary: "A service paid a tab's prepaid credit back to the person." },
  financed: { type: "tab.financed", summary: "The vault financed a tab's deliveries and paid the service for them." },
  limit_refreshed: { type: "credit.limit_set", summary: "The book computed a person's credit limit in a denom. A webhook is sent only when the limit or the tier differs from the last one." },
  dispute_opened: { type: "dispute.opened", summary: "An owner disputed a delivery and put its amount in escrow." },
  dispute_accepted: { type: "dispute.accepted", summary: "The service accepted a dispute, which closes it; the escrow went back to the owner." },
  dispute_contested: { type: "dispute.contested", summary: "The service contested a dispute." },
  dispute_escalated: { type: "dispute.escalated", summary: "The owner escalated a contested dispute to curation." },
  dispute_ruled: { type: "dispute.ruled", summary: "Curation ruled on an escalated dispute, which closes it." },
  dispute_expired: { type: "dispute.expired", summary: "A dispute's deadline passed and its default outcome applied, which closes it." },
  dispute_refunded: { type: "dispute.refunded", summary: "Part of a closed dispute's escrow went back to the payer, and the agent may spend it again." },
  book_terms_set: { type: "book.terms_set", summary: "The book's terms changed; `terms` names the ones that did." },
  cover_funded: { type: "cover.funded", summary: "Someone added to the cover pool of a denom." },
  cover_paid: { type: "cover.paid", summary: "The cover pool paid a service for an overdue tab; the person still owes it." },
  cover_refilled: { type: "cover.refilled", summary: "A settlement of a covered tab paid the cover pool back." },
  round_created: { type: "round.created", summary: "A payout round was created and funded." },
  round_mode: { type: "round.mode_set", summary: "How a new round holds its payout list: `lines` or `merkle`." },
  round_funded: { type: "round.funded", summary: "Someone added to a round's pool." },
  round_contribution: { type: "round.contribution_recorded", summary: "A contribution to a round that returns its unspent pool to its funders." },
  split_proposed: { type: "round.split_proposed", summary: "A new version of a round's payout list was opened; earlier approvals are gone." },
  lines_appended: { type: "round.lines_appended", summary: "Lines were added to a round's payout list." },
  split_sealed: { type: "round.sealed", summary: "A round's payout list was fixed and is ready to approve. `root` is the Merkle root, or null for a round in `lines` mode." },
  tree_sealed: { type: "round.sealed", summary: "A round's payout list was fixed and is ready to approve. `root` is the Merkle root, or null for a round in `lines` mode." },
  tree_version: { type: "round.tree_version_set", summary: "The version of the Merkle tree just sealed." },
  split_approved: { type: "round.approval_added", summary: "An approver approved a round's sealed list; `quorumReached` says whether the round can now pay." },
  approval_revoked: { type: "round.approval_revoked", summary: "An approver withdrew their approval before the quorum was reached." },
  approval_dropped: { type: "round.approval_dropped", summary: "An earlier approval no longer counts, because the approver's ME ID changed." },
  round_paid: { type: "round.batch_paid", summary: "One call processed lines of a round; each line has its own event." },
  round_claimed: { type: "round.batch_claimed", summary: "One claim processed leaves of a Merkle round; each leaf has its own event." },
  line_paid: { type: "round.line_paid", summary: "A round paid one line (or Merkle leaf), which is final." },
  line_skipped: { type: "round.line_skipped", summary: "A round skipped one line (or Merkle leaf) because the payee's ME ID did not pass; a later call may still pay it." },
  round_closed: { type: "round.closed", summary: "A round closed and what it did not pay went back." },
  round_cancelled: { type: "round.cancelled", summary: "A round was cancelled before its quorum and its pool went back." },
  contribution_returned: { type: "round.contribution_returned", summary: "One funder's share of a round's unspent pool went back." },
  vault_set: { type: "vault.set", summary: "A contract's vault was set." },
  vault_proposed: { type: "vault.proposed", summary: "Curation proposed a vault for a contract." },
  vault_proposal_cancelled: { type: "vault.proposal_cancelled", summary: "Curation dropped a vault proposal." },
  vault_released: { type: "vault.released", summary: "A replaced vault has nothing advanced any more." },
  vault_removal_proposed: { type: "vault.removal_proposed", summary: "Curation proposed to remove a retiring vault that does not answer." },
  vault_removed: { type: "vault.removed", summary: "A retiring vault was removed." },
  vault_hook_held: { type: "vault.hook_held", summary: "The book holds money for the vault after a call to it failed." },
  vault_hook_delivered: { type: "vault.hook_delivered", summary: "Money held for the vault was delivered." },
  vault_deposited: { type: "vault.deposited", summary: "A lender deposited into the vault." },
  vault_redeem_requested: { type: "vault.redemption_requested", summary: "A lender asked to redeem vault shares." },
  vault_queue_filled: { type: "vault.queue_filled", summary: "The vault's idle cash filled queued redemptions." },
  vault_withdrawn: { type: "vault.withdrawn", summary: "A lender withdrew from the vault." },
  vault_recovery_claimed: { type: "vault.recovery_claimed", summary: "A lender claimed their part of a recovered loss." },
  vault_advanced: { type: "vault.advanced", summary: "The vault advanced money for a person's deliveries with a service." },
  vault_collected: { type: "vault.collected", summary: "Money for financed deliveries came in." },
  vault_loss: { type: "vault.loss", summary: "A financed delivery was lost to a dispute, or a financed tab was written down." },
  vault_service_paid: { type: "vault.service_paid", summary: "The vault paid a service what it owed it." },
  vault_params_proposed: { type: "vault.params_proposed", summary: "Curation proposed new vault parameters." },
  vault_params_set: { type: "vault.params_set", summary: "The vault's parameters took effect." },
  vault_params_cancelled: { type: "vault.params_cancelled", summary: "Curation dropped proposed vault parameters." },
} as const satisfies Record<EventName, PublicEvent>;

export type PublicType = (typeof PUBLIC_EVENTS)[EventName]["type"];

/** Every published type, sorted. */
export const PUBLIC_TYPES: readonly PublicType[] = [...new Set(Object.values(PUBLIC_EVENTS).map((event) => event.type))].sort();

const camel = (key: string): string => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/**
 * How a body differs from the event's own attributes.
 *
 * `rename`: a clearer name. `absent`: a field another chain event of the same
 * public type carries. `denom`: the event names amounts but no denom, so the
 * round's own is added (null while the round is unknown to the index).
 */
export interface Shape {
  readonly rename?: Readonly<Record<string, string>>;
  readonly absent?: readonly string[];
  readonly denom?: "round";
}

export const SHAPES: Partial<Record<EventName, Shape>> = {
  service_registered: { rename: { prices: "priceCount" } },
  split_sealed: { absent: ["root"], denom: "round" },
  tree_sealed: { denom: "round" },
  lines_appended: { denom: "round" },
  round_funded: { denom: "round" },
  round_contribution: { denom: "round" },
  round_paid: { rename: { cursor: "nextLine" }, denom: "round" },
  round_claimed: { denom: "round" },
  line_paid: { denom: "round" },
  line_skipped: { denom: "round" },
  round_closed: { denom: "round" },
  round_cancelled: { denom: "round" },
  contribution_returned: { denom: "round" },
};

/** One field of a public body: its name, where it comes from, and how it reads. */
export interface BodyField {
  readonly name: string;
  readonly kind: AttrKind | "caps" | "null-hex" | "opt-denom";
}

/** A public body's fields, in order: what the OpenAPI document and the generated client types are built from. */
export function bodyFields(name: EventName): readonly BodyField[] {
  const shape = SHAPES[name] ?? {};
  const fields: BodyField[] = Object.entries(EVENT_SPEC[name] as Record<string, AttrKind>).map(([key, kind]) => ({
    name: shape.rename?.[key] ?? camel(key),
    kind: key === "caps" ? "caps" : name === "tree_sealed" && key === "root" ? "null-hex" : kind,
  }));
  for (const key of shape.absent ?? []) fields.push({ name: key, kind: "null-hex" });
  if (shape.denom === "round") fields.push({ name: "denom", kind: "opt-denom" });
  return fields;
}

/** Turns a checked event's values into its public body. */
export function publicBody(name: EventName, values: Readonly<Record<string, AttrValue>>, roundDenom: string | null): Record<string, unknown> {
  const shape = SHAPES[name] ?? {};
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    body[shape.rename?.[key] ?? camel(key)] = key === "caps" ? parseCaps(value as readonly string[]) : value;
  }
  for (const key of shape.absent ?? []) body[key] = null;
  if (shape.denom === "round") body["denom"] = roundDenom;
  return body;
}

/** Which attribute names the service, the person and the round an event is about: what the feed is filtered by. */
export interface EventKeys {
  readonly service: string | null;
  readonly did: string | null;
  readonly round: string | null;
}

const SERVICE_KEYS = ["service_id", "target"] as const;
const DID_KEYS = ["did", "owner_did", "creator_did"] as const;

export function eventKeys(name: EventName): EventKeys {
  const spec = EVENT_SPEC[name] as Record<string, AttrKind>;
  const first = (keys: readonly string[]): string | null => keys.find((key) => Object.hasOwn(spec, key)) ?? null;
  return { service: first(SERVICE_KEYS), did: first(DID_KEYS), round: first(["round_id"]) };
}

// ------------------------------------------------------------------ filters

/** Any type at all. */
export const ANY_TYPE = "*";
/** The most entries one type filter may hold. */
export const MAX_FILTER_TYPES = 20;

const FAMILIES: ReadonlySet<string> = new Set(PUBLIC_TYPES.map((type) => type.slice(0, type.indexOf("."))));

/** Whether `text` is a type, a family (`round.*`) or `*`. */
export const isTypeFilter = (text: string): boolean =>
  text === ANY_TYPE || (PUBLIC_TYPES as readonly string[]).includes(text) || (text.endsWith(".*") && FAMILIES.has(text.slice(0, -2)));

/** The types a filter covers today, or `null` for every type. */
export function expandTypes(filters: readonly string[]): readonly string[] | null {
  if (filters.length === 0 || filters.includes(ANY_TYPE)) return null;
  return PUBLIC_TYPES.filter((type) => filters.some((filter) => filter === type || (filter.endsWith(".*") && type.startsWith(filter.slice(0, -1)))));
}
