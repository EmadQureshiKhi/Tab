/**
 * The registry, book and bond rules the service page states before anyone signs.
 *
 * A queued change applies only from its `eta` until its `expires_at` (seven
 * days later); before that it is in the timelock, after that it has expired
 * and anyone may prune it.
 *
 * An owner may remove a service from their credit counterparties in a denom
 * only when nothing ties them to it there: no unsettled delivery or open
 * dispute, no live agent's unexpired authorisation, and no settlement record
 * (which could count toward the limit).
 *
 * A service's owner takes its Bond back in two steps: a withdrawal request,
 * which leaves the free Bond at once, then the withdrawal itself once the
 * notice has run (`bondExit`).
 */

import type { TabBondContractTypes as Bond, TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";
import { ok, parseDisplayAmount, type Result } from "@tabai/shared";

import { isNotFoundError } from "../chain/reads";
import { listAgents, type Query } from "./owner";

export type ChangeWindow = "timelock" | "open" | "expired";

export function changeWindow(change: Pick<Registry.PendingChange, "eta" | "expires_at">, now: number): ChangeWindow {
  if (now < change.eta) return "timelock";
  return now < change.expires_at ? "open" : "expired";
}

export interface CounterpartyFacts {
  readonly tab: Book.TabInfo | null;
  readonly openDisputes: number;
  readonly liveAuthorisations: number;
  readonly historyRecords: number;
}

/** Why the owner may not remove this counterparty now, or `undefined` when they may. */
export function counterpartyBlocked(facts: CounterpartyFacts): string | undefined {
  if (facts.tab !== null && facts.tab.last_seq > facts.tab.settled_seq) return "You have unsettled deliveries with this service; settle them first.";
  if (facts.openDisputes > 0) return "A dispute with this service is still open.";
  if (facts.liveAuthorisations > 0) return "One of your agents still holds an unexpired authorisation for it; revoke it first.";
  if (facts.historyRecords > 0) return "You have settled with this service, and that history can count toward your limit, so it stays.";
  return undefined;
}

/** Reads the facts `counterpartyBlocked` decides on, for one service and denom. */
export async function loadCounterpartyFacts(query: Query, book: string, did: string, serviceId: string, denom: string, now: number): Promise<Result<CounterpartyFacts>> {
  const [tab, disputes, agents, history] = await Promise.all([
    query<Book.TabResponse>(book, { tab: { did, service_id: serviceId, denom } }),
    query<Book.DisputesResponse>(book, { disputes: { did, limit: 100 } }),
    listAgents(query, book, did),
    query<Book.HistoryResponse>(book, { history: { did, denom, limit: 100 } }),
  ]);
  const tabValue = tab.ok ? tab.value.tab : isNotFoundError(tab.error) ? null : undefined;
  if (tabValue === undefined && !tab.ok) return tab;
  if (!disputes.ok) return disputes;
  if (!agents.ok) return agents;
  if (!history.ok) return history;
  let liveAuthorisations = 0;
  for (const agent of agents.value.filter((a) => !a.revoked && a.expiry > now)) {
    const auths = await query<Book.AuthorisationsResponse>(book, { authorisations: { agent: agent.address, limit: 100 } });
    if (!auths.ok) return auths;
    liveAuthorisations += auths.value.authorisations.filter((auth) => auth.service_id === serviceId && auth.denom === denom && auth.expiry > now).length;
  }
  return ok({
    tab: tabValue ?? null,
    openDisputes: disputes.value.disputes.filter((d) => d.service_id === serviceId && d.denom === denom && (d.status === "open" || d.status === "contested" || d.status === "escalated")).length,
    liveAuthorisations,
    historyRecords: history.value.records.filter((entry) => entry.record.service_id === serviceId).length,
  });
}

/* ---- taking a Bond back */

/**
 * Where one denom's Bond stands on the way out. A request moves an amount
 * from free to pending at once (so the credit it backed is gone from then
 * on) and starts the notice; the owner withdraws it once the notice ends.
 * `exited` is a Bond its owner has taken back in full.
 */
export type BondExit =
  | { readonly kind: "held" }
  | { readonly kind: "notice"; readonly pending: bigint; readonly endsAt: number; readonly leftSecs: number | undefined }
  | { readonly kind: "withdrawable"; readonly pending: bigint; readonly endsAt: number }
  | { readonly kind: "exited"; readonly withdrawn: bigint };

export function bondExit(position: Pick<Bond.BondPosition, "free" | "pending" | "withdrawn" | "notice_ends">, now: number | undefined): BondExit {
  const pending = BigInt(position.pending);
  const endsAt = position.notice_ends ?? undefined;
  if (pending > 0n && endsAt !== undefined) {
    if (now !== undefined && now >= endsAt) return { kind: "withdrawable", pending, endsAt };
    return { kind: "notice", pending, endsAt, leftSecs: now === undefined ? undefined : endsAt - now };
  }
  const withdrawn = BigInt(position.withdrawn);
  if (pending === 0n && BigInt(position.free) === 0n && withdrawn > 0n) return { kind: "exited", withdrawn };
  return { kind: "held" };
}

const UNITS: readonly (readonly [number, string])[] = [
  [86_400, "day"],
  [3_600, "hour"],
  [60, "minute"],
  [1, "second"],
];

/** A span in its two largest units, as a countdown reads it: "11 days 12 hours", "13 minutes 20 seconds", "1 hour". */
export function durationWords(seconds: number): string {
  let rest = Math.max(0, Math.floor(seconds));
  const counts = UNITS.map(([size]) => {
    const n = Math.floor(rest / size);
    rest -= n * size;
    return n;
  });
  const first = counts.findIndex((n) => n > 0);
  if (first === -1) return "0 seconds";
  const words = (i: number) => `${counts[i]} ${UNITS[i]?.[1]}${counts[i] === 1 ? "" : "s"}`;
  return first + 1 < UNITS.length && (counts[first + 1] ?? 0) > 0 ? `${words(first)} ${words(first + 1)}` : words(first);
}

/**
 * The `request_withdraw` an owner's typed amount makes, or why it cannot be
 * sent: above zero, at most the free Bond, and no more decimals than the denom has.
 */
export function checkWithdrawRequest(
  serviceId: string,
  denom: string,
  typed: string,
  decimals: number,
  free: bigint,
): { readonly msg: { request_withdraw: { service_id: string; denom: string; amount: string } } } | { readonly error: string } {
  if (typed.trim() === "") return { error: "Type an amount." };
  const base = parseDisplayAmount(typed, decimals);
  if (base === undefined) return { error: `Type an amount with at most ${decimals} decimals.` };
  if (base === 0n) return { error: "The amount must be above zero." };
  if (base > free) return { error: "That is more than the free Bond." };
  return { msg: { request_withdraw: { service_id: serviceId, denom, amount: base.toString() } } };
}
