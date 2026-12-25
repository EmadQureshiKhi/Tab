/**
 * The owner's reads, typed by the generated tab-book and registry types.
 *
 * Each loader takes a `Query` (a smart query returning a `Result`), so the
 * screens read the real chain and the tests answer with fixtures. Each
 * returns one value or the first failure; nothing is defaulted to zero.
 */

import { APP_LABEL, readPlanLabel, settleBy, type TabBookContractTypes as Book } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

export type Query = <T>(contract: string, msg: unknown) => Promise<Result<T>>;

export interface DenomCredit {
  readonly denom: string;
  readonly limit: Book.CreditLimitResponse;
  readonly headroom: Book.HeadroomResponse;
}

/** The tab that blocks a delinquent person, with the amount that clears it. */
export interface DelinquentFix {
  readonly tab: Book.TabInfo;
  readonly seq: number;
  readonly due: Book.DueResponse;
}

export interface OwnerHome {
  readonly credit: readonly DenomCredit[];
  readonly tabs: readonly Book.TabInfo[];
  readonly agents: readonly Book.AgentInfo[];
  readonly delinquent: readonly DelinquentFix[];
  /** What is due now on each open tab, through its last delivery, and when the first of it has to be settled by. */
  readonly due: readonly { readonly tab: Book.TabInfo; readonly due: Book.DueResponse; readonly by?: number | undefined }[];
}

/** One `settle_batch` paying everything due, with exactly one coin per denom. */
export interface SettleAllPlan {
  readonly items: { did: string; service_id: string; denom: string; through_seq: number }[];
  readonly funds: { denom: string; amount: string }[];
}

/** The batch that settles every tab with something due, or `undefined` when nothing is. */
export function settleAllPlan(did: string, due: OwnerHome["due"]): SettleAllPlan | undefined {
  const items: SettleAllPlan["items"] = [];
  const totals = new Map<string, bigint>();
  for (const entry of due) {
    const amount = BigInt(entry.due.due);
    if (amount === 0n) continue;
    items.push({ did, service_id: entry.tab.service_id, denom: entry.tab.denom, through_seq: entry.due.through_seq });
    totals.set(entry.tab.denom, (totals.get(entry.tab.denom) ?? 0n) + amount);
  }
  if (items.length === 0) return undefined;
  const funds = [...totals].map(([denom, amount]) => ({ denom, amount: amount.toString() })).sort((a, b) => (a.denom < b.denom ? -1 : 1));
  return { items, funds };
}

/** Every page of a paginated list, up to `max` items. */
async function allPages<T, K>(read: (startAfter: K | undefined) => Promise<Result<readonly T[]>>, keyOf: (item: T) => K, max = 300): Promise<Result<T[]>> {
  const out: T[] = [];
  let after: K | undefined;
  for (;;) {
    const page = await read(after);
    if (!page.ok) return page;
    out.push(...page.value);
    const last = page.value.at(-1);
    if (page.value.length < 30 || last === undefined || out.length >= max) return ok(out);
    after = keyOf(last);
  }
}

export const listTabs = (query: Query, book: string, did: string) =>
  allPages<Book.TabInfo, Book.TabKey>(
    async (after) => {
      const r = await query<Book.TabsResponse>(book, { tabs: { did, limit: 30, ...(after === undefined ? {} : { start_after: after }) } });
      return r.ok ? ok(r.value.tabs) : r;
    },
    (tab) => ({ denom: tab.denom, service_id: tab.service_id }),
  );

export const listAgents = (query: Query, book: string, did: string) =>
  allPages<Book.AgentInfo, string>(
    async (after) => {
      const r = await query<Book.AgentsResponse>(book, { agents: { did, limit: 30, ...(after === undefined ? {} : { start_after: after }) } });
      return r.ok ? ok(r.value.agents) : r;
    },
    (agent) => agent.address,
  );

/** Everything the owner home shows, for the denoms this network settles in. */
export async function loadOwnerHome(query: Query, book: string, did: string, denoms: readonly string[]): Promise<Result<OwnerHome>> {
  const credit: DenomCredit[] = [];
  for (const denom of denoms) {
    const [limit, headroom] = await Promise.all([
      query<Book.CreditLimitResponse>(book, { credit_limit: { did, denom } }),
      query<Book.HeadroomResponse>(book, { headroom: { did, denom } }),
    ]);
    if (!limit.ok) return limit;
    if (!headroom.ok) return headroom;
    credit.push({ denom, limit: limit.value, headroom: headroom.value });
  }
  const [tabs, agents] = await Promise.all([listTabs(query, book, did), listAgents(query, book, did)]);
  if (!tabs.ok) return tabs;
  if (!agents.ok) return agents;
  const delinquent: DelinquentFix[] = [];
  for (const tab of tabs.value) {
    const seq = tab.delinquent_seq;
    if (seq === null || seq === undefined) continue;
    const due = await query<Book.DueResponse>(book, { due: { did, service_id: tab.service_id, denom: tab.denom, through_seq: seq } });
    if (!due.ok) return due;
    delinquent.push({ tab, seq, due: due.value });
  }
  const dueNow: OwnerHome["due"][number][] = [];
  for (const tab of openTabsOf(tabs.value)) {
    const key = { did, service_id: tab.service_id, denom: tab.denom };
    const [due, unsettled] = await Promise.all([
      query<Book.DueResponse>(book, { due: { ...key, through_seq: tab.last_seq } }),
      query<Book.DeliveriesResponse>(book, { deliveries: { ...key, start_after: tab.settled_seq, limit: 30 } }),
    ]);
    if (!due.ok) return due;
    // A date that could not be read hides nothing else.
    dueNow.push({ tab, due: due.value, by: unsettled.ok ? settleBy(unsettled.value.deliveries) : undefined });
  }
  return ok({ credit, tabs: tabs.value, agents: agents.value, delinquent, due: dueNow });
}

/**
 * Whether a tab still holds anything to pay. Deliveries past the last
 * settlement are not enough: one that was refunded or prepaid waits there
 * owing nothing until the next settlement passes over it.
 */
export const tabOwes = (tab: Pick<Book.TabInfo, "open" | "delinquent_seq">): boolean => BigInt(tab.open) > 0n || (tab.delinquent_seq ?? null) !== null;

/** The tabs that still hold anything to pay. */
export const openTabsOf = (tabs: readonly Book.TabInfo[]): Book.TabInfo[] => tabs.filter(tabOwes);

/** One delivery, said plainly. */
export function deliveryWords(delivery: Book.Delivery, serviceId: string, denom: string, agentLabel: string | undefined, amountText: (base: string, denom: string) => string): string {
  const who = agentLabel === undefined || agentLabel === "" ? `Agent ${delivery.agent.slice(0, 9)}…${delivery.agent.slice(-4)}` : agentLabel;
  const price = amountText(delivery.unit_price, denom);
  const times = delivery.units === 1 ? `once for ${price}` : `${delivery.units} times at ${price} each`;
  const at = new Date(delivery.at * 1000).toISOString();
  const when = `${at.slice(0, 10)} ${at.slice(11, 16)} UTC`;
  // A website charges through a key of its own that carries no name of the person's.
  if (agentLabel === APP_LABEL) return `${serviceId} charged \`${delivery.tool}\` ${times}, ${when}`;
  const plan = agentLabel === undefined ? undefined : readPlanLabel(agentLabel);
  if (plan !== undefined) return `${serviceId} charged your plan ${plan.id} ${times}, ${when}`;
  return `${who} called ${serviceId} \`${delivery.tool}\` ${times}, ${when}`;
}

export type DeliveryStanding = "open" | "settled" | "disputed" | "contested" | "escalated" | "refunded" | "upheld" | "split" | "prepaid";

export function deliveryStanding(delivery: Book.Delivery): DeliveryStanding {
  if (delivery.state !== "open") return delivery.state;
  if (delivery.settled) return "settled";
  if (delivery.from_prepaid !== "0" && delivery.from_prepaid === delivery.amount) return "prepaid";
  return "open";
}

/**
 * Whether the owner may still dispute a delivery at chain time `now`: open,
 * unsettled, inside its dispute window. A delivery partly or wholly paid from
 * prepaid credit can be disputed too (see `disputeEscrow`). The reason is
 * worded for the disabled button.
 */
export function disputeEligibility(delivery: Book.Delivery, now: number | undefined): { readonly allowed: boolean; readonly reason: string | undefined } {
  if (delivery.state !== "open") return { allowed: false, reason: "Already in a dispute or resolved." };
  if (delivery.settled) return { allowed: false, reason: "Already settled." };
  if (now === undefined) return { allowed: false, reason: "Waiting for the chain's time to check the dispute window." };
  if (now > delivery.dispute_by) return { allowed: false, reason: "The dispute window has closed." };
  return { allowed: true, reason: undefined };
}

/**
 * The coins `open_dispute` takes for a delivery: the part not paid from
 * prepaid credit, held in escrow, or none when credit paid all of it. A
 * refund gives the credit part back as credit on the tab.
 */
export function disputeEscrow(delivery: Book.Delivery, denom: string): { readonly denom: string; readonly amount: string }[] {
  const cash = BigInt(delivery.amount) - BigInt(delivery.from_prepaid);
  return cash > 0n ? [{ denom, amount: cash.toString() }] : [];
}

/** The settle plan for one tab through `through`: the deliveries it pays and the amount due. */
export async function loadSettlePlan(query: Query, book: string, did: string, serviceId: string, denom: string, through: number | undefined): Promise<Result<{ tab: Book.TabInfo; due: Book.DueResponse; deliveries: Book.Delivery[]; config: Book.ConfigResponse }>> {
  const tab = await query<Book.TabResponse>(book, { tab: { did, service_id: serviceId, denom } });
  if (!tab.ok) return tab;
  const throughSeq = through ?? tab.value.tab.last_seq;
  // A tab paid through `throughSeq` already owes nothing there; the book refuses a `due` query for it.
  const settled = tab.value.tab.settled_seq;
  const nothingDue: Book.DueResponse = { did, service_id: serviceId, denom, from_seq: settled + 1, through_seq: settled, total: "0", prepaid: "0", disputed: "0", financed: "0", due: "0" };
  const [due, config, deliveries] = await Promise.all([
    throughSeq <= settled ? Promise.resolve(ok(nothingDue)) : query<Book.DueResponse>(book, { due: { did, service_id: serviceId, denom, through_seq: throughSeq } }),
    query<Book.ConfigResponse>(book, { config: {} }),
    allPages<Book.Delivery, number>(
      async (after) => {
        const r = await query<Book.DeliveriesResponse>(book, {
          deliveries: { did, service_id: serviceId, denom, limit: 30, start_after: after ?? tab.value.tab.settled_seq },
        });
        return r.ok ? ok(r.value.deliveries) : r;
      },
      (delivery) => delivery.seq,
    ),
  ]);
  if (!due.ok) return due;
  if (!config.ok) return config;
  if (!deliveries.ok) return deliveries;
  return ok({ tab: tab.value.tab, due: due.value, config: config.value, deliveries: deliveries.value.filter((d) => d.seq <= throughSeq) });
}

/** How many of a tab's deliveries the charges screen reads. */
export const DELIVERIES_SHOWN = 300;

/**
 * The newest deliveries of one tab, at most `DELIVERIES_SHOWN`, newest first.
 * The book numbers a tab's deliveries 1, 2, 3 and so on and keeps every one,
 * but lists them only oldest first, so the read starts just below the newest
 * ones: on a long tab the charges still open or disputable are never cut off.
 */
export async function loadDeliveries(query: Query, book: string, tab: Pick<Book.TabInfo, "did" | "service_id" | "denom" | "last_seq">): Promise<Result<Book.Delivery[]>> {
  const from = Math.max(0, tab.last_seq - DELIVERIES_SHOWN);
  const all = await allPages<Book.Delivery, number>(
    async (after) => {
      const startAfter = after ?? (from === 0 ? undefined : from);
      const r = await query<Book.DeliveriesResponse>(book, { deliveries: { did: tab.did, service_id: tab.service_id, denom: tab.denom, limit: 30, ...(startAfter === undefined ? {} : { start_after: startAfter }) } });
      return r.ok ? ok(r.value.deliveries) : r;
    },
    (delivery) => delivery.seq,
    DELIVERIES_SHOWN,
  );
  return all.ok ? ok([...all.value].reverse()) : all;
}

/** Whether the disputed amount is still held in escrow. */
export const disputeActive = (dispute: Book.DisputeInfo): boolean => dispute.status === "open" || dispute.status === "contested" || dispute.status === "escalated";

/** One name per dispute status, the same on the owner's and the service's screens: a dispute ends refunded or paid to the service. */
export const DISPUTE_LABEL: Record<Book.DisputeStatus, string> = { open: "Open", contested: "Contested", escalated: "Escalated", refunded: "Refunded", upheld: "Paid to the service", split: "Split" };

/** How many finished charges (or disputes) a list shows before the rest fold away. */
export const RECENT_FINISHED = 3;

/** Keeps everything `finished` rejects and the first `RECENT_FINISHED` it accepts, in order; folds the rest. */
function foldFinished<T>(items: readonly T[], finished: (item: T) => boolean): { shown: T[]; folded: T[] } {
  const shown: T[] = [];
  const folded: T[] = [];
  let kept = 0;
  for (const item of items) {
    if (!finished(item) || kept++ < RECENT_FINISHED) shown.push(item);
    else folded.push(item);
  }
  return { shown, folded };
}

/** Newest first: every charge still in play stays, as do the latest few paid or resolved ones; older ones fold. */
export function foldSettled(deliveries: readonly Book.Delivery[]): { shown: Book.Delivery[]; folded: Book.Delivery[] } {
  return foldFinished(deliveries, (delivery) => ["settled", "prepaid", "refunded", "upheld", "split"].includes(deliveryStanding(delivery)));
}

/** Newest first: every dispute still open stays, as do the latest few resolved ones; older ones fold. */
export function foldResolved(disputes: readonly Book.DisputeInfo[]): { shown: Book.DisputeInfo[]; folded: Book.DisputeInfo[] } {
  const newest = [...disputes].sort((a, b) => b.opened_at - a.opened_at);
  return foldFinished(newest, (dispute) => !disputeActive(dispute));
}

/** The settle page for one tab. `did` names whose tab it is when it is not the connected owner's. */
export function settleHref(tab: { readonly service_id: string; readonly denom: string }, did?: string): string {
  return `/settle?service=${encodeURIComponent(tab.service_id)}&denom=${encodeURIComponent(tab.denom)}${did === undefined ? "" : `&did=${encodeURIComponent(did)}`}`;
}
