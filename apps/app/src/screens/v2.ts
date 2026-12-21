/**
 * Reading what contract version 2 added, from contracts of either version.
 *
 * The generated types follow the newest contracts, so they name fields such
 * as a tab's `covered` or a Bond's `credit` as always present. An older
 * contract answers without them. Every read of such a field goes through one
 * of these helpers, which treat an absent field as what the older contract
 * means by its absence, and never as zero by accident.
 */

import type { TabBondContractTypes as Bond, TabBookContractTypes as Book, TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { isServiceId } from "@tabai/shared";

export { durationWords } from "./service-rules";

/* ------------------------------------------------------------------ agents */

/** Most service ids an agent's list may name (tab-book 0.6.0). */
export const MAX_AGENT_SERVICES = 32;

/** The services an agent may authorise, or `undefined` for any (no list, as before tab-book 0.6.0, or `["*"]`). */
export function agentServicesOf(agent: { readonly services?: readonly string[] | null }): readonly string[] | undefined {
  const list = agent.services;
  if (list === null || list === undefined || (list.length === 1 && list[0] === "*")) return undefined;
  return list;
}

/** The ids typed into the services field: split on commas, spaces and new lines, empty parts dropped. */
export function typedServices(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** Why a typed service list cannot be sent, or `undefined` when it can: 1 to 32 distinct service ids, never `*`. */
export function servicesError(ids: readonly string[]): string | undefined {
  if (ids.length === 0) return "Name at least one service, or let it use any service.";
  if (ids.length > MAX_AGENT_SERVICES) return `At most ${MAX_AGENT_SERVICES} services.`;
  const bad = ids.find((id) => !isServiceId(id));
  if (bad !== undefined) return `${bad} is not a service id: 3 to 64 lower-case letters, digits, dots, underscores or dashes.`;
  if (new Set(ids).size !== ids.length) return "A service is named twice.";
  return undefined;
}

/**
 * What `update_agent` should carry as `services`, or `undefined` to leave the
 * agent's list as it is: the book reads a missing field as "keep", and
 * `["*"]` as "any service again", and refuses an empty list.
 */
export function servicesUpdate(existing: readonly string[] | undefined, wanted: readonly string[] | undefined): string[] | undefined {
  const same = existing === undefined ? wanted === undefined : wanted !== undefined && wanted.length === existing.length && wanted.every((id, i) => id === existing[i]);
  if (same) return undefined;
  return wanted === undefined ? ["*"] : [...wanted];
}

/* ------------------------------------------------------------------ tabs and the cover pool */

/** What the cover pool paid on a tab and has not had back; a tab of tab-book 0.5.0 has no such field and no cover. */
export const coveredOf = (tab: { readonly covered?: string | null }): bigint => (tab.covered === null || tab.covered === undefined ? 0n : BigInt(tab.covered));

/** A service's split disputes, or `undefined` from a book before 0.6.0, which has no such outcome. */
export const splitCountOf = (stats: { readonly split_disputes?: number | null }): number | undefined => (typeof stats.split_disputes === "number" ? stats.split_disputes : undefined);

/** Most deliveries one `claim_cover` reads, oldest first after the last settled or financed one (tab-book's `MAX_COVER_READS`). */
export const MAX_COVER_READS = 1_000;

/**
 * What `claim_cover` would pay a service now, or why it would pay nothing.
 * `windowed` says the tab has more deliveries than one claim reads, so
 * `overdue` counts only the oldest {@link MAX_COVER_READS} of them.
 */
export type CoverClaim =
  | { readonly kind: "claimable"; readonly amount: bigint; readonly overdue: bigint; readonly windowed: boolean }
  | { readonly kind: "none"; readonly reason: string };

/**
 * `claim_cover` as tab-book 0.6.0 computes it. A service whose registry owner
 * is the tab's person (`ownerDid`, when known) is refused. Otherwise, of the
 * oldest {@link MAX_COVER_READS} deliveries after both the last settlement and
 * the last financed one, whatever their state, the open ones past their
 * settlement and dispute windows; at most the denom's tier-two baseline per
 * tab, less what was covered already, and at most the pool. The book stops
 * reading sooner once it has found the most it can pay, which never changes
 * the amount.
 */
export function coverClaim(
  tab: Pick<Book.TabInfo, "did" | "last_seq" | "settled_seq" | "financed_seq" | "delinquent_seq"> & { readonly covered?: string | null },
  deliveries: readonly Pick<Book.Delivery, "seq" | "state" | "amount" | "settle_by" | "dispute_by">[],
  baseline: bigint,
  pool: bigint,
  now: number,
  ownerDid?: string,
): CoverClaim {
  if (tab.delinquent_seq === null || tab.delinquent_seq === undefined) return { kind: "none", reason: "This tab is not marked overdue." };
  // An empty owner ME ID is unknown, and the book does not refuse it.
  if (ownerDid !== undefined && ownerDid !== "" && ownerDid === tab.did) {
    return { kind: "none", reason: "This tab belongs to the person who owns this service, and a person's own service never draws cover for their tab." };
  }
  const after = Math.max(tab.settled_seq, tab.financed_seq ?? 0);
  const read = deliveries
    .filter((d) => d.seq > after)
    .sort((a, b) => a.seq - b.seq)
    .slice(0, MAX_COVER_READS);
  const windowed = read.length === MAX_COVER_READS && (read[read.length - 1]?.seq ?? tab.last_seq) < tab.last_seq;
  const overdue = read.filter((d) => d.state === "open" && now > Math.max(d.settle_by, d.dispute_by)).reduce((sum, d) => sum + BigInt(d.amount), 0n);
  if (overdue === 0n) {
    return {
      kind: "none",
      reason: windowed
        ? `None of the ${MAX_COVER_READS.toLocaleString("en-US")} oldest deliveries one claim reads is both unpaid and past its windows. Later ones count once a settlement moves that window on.`
        : "No delivery on it is both unpaid and past its windows.",
    };
  }
  const left = (overdue < baseline ? overdue : baseline) - coveredOf(tab);
  if (left <= 0n) return { kind: "none", reason: "The pool already paid this tab as much as one tab can draw." };
  if (pool === 0n) return { kind: "none", reason: "The cover pool is empty in this currency." };
  return { kind: "claimable", amount: left < pool ? left : pool, overdue, windowed };
}

/* ------------------------------------------------------------------ disputes */

/**
 * Until when a person's lost dispute limits their next ones, or `undefined`
 * when it does not: tab-book 0.6.0 keeps the moment of the loss on the
 * owner, and for `lost_dispute_cooldown_secs` after it a tab with no open
 * dispute no longer always may open one.
 */
export function cooldownUntil(owner: { readonly lost_dispute_at?: number | null } | null | undefined, cooldownSecs: number | null | undefined, now: number | undefined): number | undefined {
  const at = owner?.lost_dispute_at;
  if (at === null || at === undefined || cooldownSecs === null || cooldownSecs === undefined) return undefined;
  const until = at + cooldownSecs;
  return now !== undefined && now >= until ? undefined : until;
}

/* ------------------------------------------------------------------ the Bond's credit grace */

/**
 * Until when a requested withdrawal still counts toward credit (tab-bond
 * 0.4.0's `credit_ends`), or `undefined` when it does not: a bond before 0.4.0
 * answers no `credit_ends`, and its pending amount stopped counting at the
 * request.
 */
export function creditCountsUntil(position: Pick<Bond.BondPosition, "pending"> & { readonly credit_ends?: number | null }, now: number | undefined): number | undefined {
  const ends = position.credit_ends;
  if (ends === null || ends === undefined || BigInt(position.pending) === 0n) return undefined;
  return now !== undefined && now >= ends ? undefined : ends;
}

/* ------------------------------------------------------------------ rounds */

/** A round's contribution as tab-rounds 0.4.0 lists it. */
export type Contribution = Rounds.Contribution;

/** Whether a round returns what it does not pay pro rata (tab-rounds 0.4.0); a round created before has no rule and returns to `refund_to`. */
export const returnsProRata = (round: { readonly return_rule?: string | null }): boolean => round.return_rule === "pro_rata";

/**
 * What each contributor of a pro rata round gets back of `returned`, as
 * tab-rounds 0.4.0 pays it: a funder other than the creator
 * `floor(contribution * returned / pool)` at its own address, the creator the
 * rest (its own share and every rounding remainder) at `refund_to`.
 */
export function proRataShares(round: Pick<Rounds.RoundInfo, "creator" | "pool" | "refund_to">, contributions: readonly Pick<Contribution, "funder" | "amount">[], returned: bigint): { funder: string; to: string; amount: bigint }[] {
  const pool = BigInt(round.pool);
  const others = contributions.filter((c) => c.funder !== round.creator).map((c) => ({ funder: c.funder, to: c.funder, amount: pool === 0n ? 0n : (BigInt(c.amount) * returned) / pool }));
  const rest = returned - others.reduce((sum, share) => sum + share.amount, 0n);
  return [{ funder: round.creator, to: round.refund_to, amount: rest }, ...others];
}
