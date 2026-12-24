/**
 * What to send to settle a person's due tabs, read live, and the send: by the
 * person themselves (`planOwnSettlement`), or by a delegate under their
 * settlement grant (`planDelegatedSettlement`).
 *
 * A delegate's plan settles only the granter's own tabs (tab-book refuses
 * `settle_own` and `settle_batch_own` for anyone else's), only in one denom,
 * only what fits in the budget the grant has left, and only while the grant is
 * in force by the chain's clock. It picks `settle_own` for one tab and
 * `settle_batch_own` for several, each exactly the due amount, and falls back
 * to one `settle_own` when the grant lets only that through. A legacy grant
 * (plain `settle` or `settle_batch`) is not used. The CLI (`tab settle --as`,
 * `tab settle --key-file`) and the keeper use these.
 */

import { ok, type Result } from "@tabai/shared";

import { queryContractExecutionGrants, settleAllowance, type SettleAllowance, type SettleMessageKey } from "./authz.js";
import { isNotFound, type SettleOutcome, type TabBook } from "./book.js";
import type { MeChainClient } from "./client.js";
import { invalidInput } from "./errors.js";
import type { DueResponse, OwnerResponse, TabInfo, TabResponse, TabsResponse } from "./generated/TabBookContract.types.js";
import type { MeSigningClient, SendOptions } from "./tx/signing-client.js";

/** Most tabs one `settle_batch` takes (tab-book's own bound). */
const MAX_BATCH = 20;

export interface DelegatedSettleItem {
  readonly serviceId: string;
  readonly throughSeq: number;
  readonly due: bigint;
}

export interface DelegatedSettlePlan {
  readonly owner: string;
  readonly did: string | null;
  readonly denom: string;
  /** What the delegate will settle now; empty when nothing can be. */
  readonly items: readonly DelegatedSettleItem[];
  readonly total: bigint;
  readonly key: SettleMessageKey;
  readonly allowance: SettleAllowance;
  /** Tabs due that do not fit in the budget left (or in one batch), left for the owner. */
  readonly leftOut: readonly DelegatedSettleItem[];
  /** Why nothing will be sent, when nothing will. */
  readonly reason: string | null;
}

export interface DelegatedSettleReads {
  readonly chain: Pick<MeChainClient, "config" | "smartQuery">;
  readonly book: string;
}

/**
 * An owner's tabs with something due in `denom` (one service when `serviceId`
 * is given), the smallest due first, each through its last delivery with
 * exactly what the book takes for it. `reason` says why there is none.
 */
async function readDueTabs(
  reads: DelegatedSettleReads,
  owner: string,
  denom: string,
  serviceId: string | undefined,
): Promise<Result<{ readonly did: string | null; readonly due: DelegatedSettleItem[]; readonly reason: string }>> {
  const ownerRecord = await reads.chain.smartQuery<OwnerResponse>(reads.book, { owner_by_address: { address: owner } });
  if (!ownerRecord.ok) return isNotFound(ownerRecord.error) ? ok({ did: null, due: [], reason: `${owner} is not a registered owner on tab-book` }) : ownerRecord;
  const did = ownerRecord.value.owner.did;
  let tabs: readonly TabInfo[];
  if (serviceId === undefined) {
    const listed = await reads.chain.smartQuery<TabsResponse>(reads.book, { tabs: { did, limit: 100 } });
    if (!listed.ok) return listed;
    tabs = listed.value.tabs;
  } else {
    const one = await reads.chain.smartQuery<TabResponse>(reads.book, { tab: { did, service_id: serviceId, denom } });
    if (!one.ok && !isNotFound(one.error)) return one;
    tabs = one.ok ? [one.value.tab] : [];
  }
  const due: DelegatedSettleItem[] = [];
  for (const tab of tabs) {
    if (tab.denom !== denom || tab.last_seq <= tab.settled_seq) continue;
    const answer = await reads.chain.smartQuery<DueResponse>(reads.book, { due: { did, service_id: tab.service_id, denom, through_seq: tab.last_seq } });
    if (!answer.ok) return answer;
    const amount = BigInt(answer.value.due);
    if (amount > 0n) due.push({ serviceId: tab.service_id, throughSeq: tab.last_seq, due: amount });
  }
  // Oldest unsettled first is not visible here; the smallest first covers the most tabs with what there is.
  due.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : a.serviceId < b.serviceId ? -1 : 1));
  return ok({ did, due, reason: serviceId === undefined ? `nothing is due on ${did}'s tabs in ${denom}` : `nothing is due on ${did}'s tab with ${serviceId} in ${denom}` });
}

/** What an owner pays when they settle their own tabs themselves. */
export interface OwnSettlePlan {
  readonly owner: string;
  readonly did: string | null;
  readonly denom: string;
  /** Empty when nothing is due. */
  readonly items: readonly DelegatedSettleItem[];
  readonly total: bigint;
  /** Tabs due beyond what one transaction settles. */
  readonly leftOut: readonly DelegatedSettleItem[];
  /** Why nothing will be sent, when nothing will. */
  readonly reason: string | null;
}

/** Plans `owner`'s settlement of their own due tabs in `denom`, one service when `serviceId` is given. */
export async function planOwnSettlement(reads: DelegatedSettleReads, owner: string, denom: string, serviceId?: string): Promise<Result<OwnSettlePlan>> {
  const read = await readDueTabs(reads, owner, denom, serviceId);
  if (!read.ok) return read;
  const { did, due, reason } = read.value;
  const items = due.slice(0, MAX_BATCH);
  return ok({ owner, did, denom, items, total: items.reduce((sum, item) => sum + item.due, 0n), leftOut: due.slice(MAX_BATCH), reason: items.length === 0 ? reason : null });
}

/** Sends the plan from the owner's own signing client: `settle` for one tab, `settle_batch` for several, with exactly what is due. */
export async function sendOwnSettlement(signing: MeSigningClient, book: TabBook, plan: OwnSettlePlan, options: SendOptions = {}): Promise<Result<SettleOutcome>> {
  const { did, denom, items, total } = plan;
  const [first] = items;
  if (first === undefined || did === null) return invalidInput(plan.reason ?? "nothing to settle");
  if (signing.address !== plan.owner) return invalidInput(`the plan is for ${plan.owner} to pay, and this key is ${signing.address}`);
  if (items.length === 1) return book.settle(signing, { did, serviceId: first.serviceId, denom, throughSeq: first.throughSeq }, first.due, options);
  return book.settleBatch(
    signing,
    items.map((item) => ({ did, serviceId: item.serviceId, denom, throughSeq: item.throughSeq })),
    [{ denom, amount: total }],
    options,
  );
}

/**
 * Plans the delegate's settlement of `owner`'s due tabs in `denom` (one
 * service when `serviceId` is given). `nowSeconds` is the chain's time, for
 * the grant's expiry.
 */
export async function planDelegatedSettlement(
  reads: DelegatedSettleReads,
  owner: string,
  delegate: string,
  denom: string,
  options: { readonly serviceId?: string; readonly nowSeconds?: number } = {},
): Promise<Result<DelegatedSettlePlan>> {
  if (owner === delegate) return invalidInput("a delegate settles for someone else, and this is the owner's own key; the owner settles their own tabs with `tab settle --key-file <their key file>`");
  const grants = await queryContractExecutionGrants(reads.chain, { granter: owner, grantee: delegate });
  if (!grants.ok) return grants;
  const grant = grants.value[0];
  const empty = (allowance: SettleAllowance, did: string | null, reason: string, leftOut: DelegatedSettleItem[] = []): Result<DelegatedSettlePlan> =>
    ok({ owner, did, denom, items: [], total: 0n, key: "settle_own", allowance, leftOut, reason });

  const allowance = settleAllowance(grant, reads.book, denom, "settle_own");
  const batchAllowed = settleAllowance(grant, reads.book, denom, "settle_batch_own").covered;
  if (!allowance.covered && !batchAllowed) return empty(allowance, null, allowance.reason ?? "no grant");
  if (allowance.expiration !== null && options.nowSeconds !== undefined && allowance.expiration.getTime() <= options.nowSeconds * 1000) {
    return empty(allowance, null, `the grant expired at ${allowance.expiration.toISOString()}`);
  }

  const read = await readDueTabs(reads, owner, denom, options.serviceId);
  if (!read.ok) return read;
  const { did, due } = read.value;
  if (due.length === 0) return empty(allowance, did, read.value.reason);
  const room = allowance.remaining;
  const maxItems = batchAllowed ? MAX_BATCH : 1;
  const items: DelegatedSettleItem[] = [];
  const leftOut: DelegatedSettleItem[] = [];
  let total = 0n;
  for (const item of due) {
    if (items.length < maxItems && total + item.due <= room) {
      items.push(item);
      total += item.due;
    } else {
      leftOut.push(item);
    }
  }
  if (items.length === 0) {
    return empty(allowance, did, `the grant has ${room} ${denom} left, less than the smallest due (${due[0]?.due ?? 0n})`, leftOut);
  }
  const key = items.length === 1 && allowance.covered ? "settle_own" : "settle_batch_own";
  if (key === "settle_batch_own" && !batchAllowed) {
    leftOut.unshift(...items.slice(1));
    return ok({ owner, did, denom, items: items.slice(0, 1), total: items[0]!.due, key: "settle_own", allowance, leftOut, reason: null });
  }
  return ok({ owner, did, denom, items, total, key, allowance, leftOut, reason: null });
}

/** Sends the plan from the delegate's signing client, as `MsgExec` on the owner's behalf. */
export async function sendDelegatedSettlement(
  signing: MeSigningClient,
  book: TabBook,
  plan: DelegatedSettlePlan,
  options: SendOptions = {},
): Promise<Result<SettleOutcome>> {
  if (plan.items.length === 0 || plan.did === null) return invalidInput(plan.reason ?? "nothing to settle");
  const did = plan.did;
  if (plan.key === "settle_own") {
    const item = plan.items[0]!;
    return book.settle(signing, { did, serviceId: item.serviceId, denom: plan.denom, throughSeq: item.throughSeq }, item.due, { ...options, onBehalfOf: plan.owner });
  }
  return book.settleBatch(
    signing,
    plan.items.map((item) => ({ did, serviceId: item.serviceId, denom: plan.denom, throughSeq: item.throughSeq })),
    [{ denom: plan.denom, amount: plan.total }],
    { ...options, onBehalfOf: plan.owner },
  );
}
