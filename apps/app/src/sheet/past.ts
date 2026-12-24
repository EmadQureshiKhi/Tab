/**
 * A bill the example account has already paid, read as it stood before it was.
 *
 * The example account owes nothing most of the time, so there is nothing for
 * a visitor without a wallet to settle or dispute, and those are the two
 * things a person signs most. This takes one real delivery of that account and
 * answers the sheet's few questions about its tab as the chain did at that
 * moment: the delivery open, nothing after it, its windows still running.
 * Everything else (the service, its collection address, the fee, the people
 * and their ME IDs) is read live, as on any sheet.
 *
 * The sheet says it is a past bill, and a preview can never be signed.
 */

import type { TabBookContractTypes as Book } from "@tabai/chain";
import type { ChainReader } from "@trytabai/explain";
import { ok, type Result } from "@tabai/shared";

import type { Query } from "../screens/owner";

export interface PastBill {
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly delivery: Book.Delivery;
}

/** The account's latest paid delivery that was never disputed or financed, over its tabs; `undefined` when it has none. */
export async function findPastBill(query: Query, book: string, did: string): Promise<Result<PastBill | undefined>> {
  const tabs = await query<Book.TabsResponse>(book, { tabs: { did, limit: 30 } });
  if (!tabs.ok) return tabs;
  let latest: PastBill | undefined;
  const lists = await Promise.all(
    tabs.value.tabs.map(async (tab) => ({
      tab,
      answer: await query<Book.DeliveriesResponse>(book, {
        deliveries: { did, service_id: tab.service_id, denom: tab.denom, start_after: Math.max(0, tab.settled_seq - 10), limit: 10 },
      }),
    })),
  );
  for (const { tab, answer } of lists) {
    if (!answer.ok) return answer;
    for (const delivery of answer.value.deliveries) {
      const plain = delivery.settled && delivery.state === "open" && delivery.from_prepaid === "0" && delivery.seq > (tab.financed_seq ?? 0);
      if (plain && (latest === undefined || delivery.at > latest.delivery.at)) latest = { did, serviceId: tab.service_id, denom: tab.denom, delivery };
    }
  }
  return ok(latest);
}

/** A moment inside the bill's windows: a minute after it was recorded, in seconds. */
export const pastNow = (bill: PastBill): number => bill.delivery.at + 60;

/** `chain`, with the bill's own tab answered as it stood just after that delivery was recorded. */
export function readerAsOf(chain: ChainReader, book: string, bill: PastBill): ChainReader {
  const { did, serviceId, denom, delivery } = bill;
  const unpaid: Book.Delivery = { ...delivery, settled: false };
  const ours = (args: Record<string, unknown> | undefined): boolean => args?.["did"] === did && args["service_id"] === serviceId && args["denom"] === denom;
  return {
    ...(chain.contractVersion === undefined ? {} : { contractVersion: (contract: string) => chain.contractVersion?.(contract) ?? Promise.resolve(ok(null)) }),
    async smart(contract, query) {
      if (contract !== book) return chain.smart(contract, query);
      const due = query["due"] as Record<string, unknown> | undefined;
      if (ours(due)) {
        return ok({ did, service_id: serviceId, denom, from_seq: delivery.seq, through_seq: delivery.seq, total: delivery.amount, prepaid: "0", disputed: "0", financed: "0", due: delivery.amount } satisfies Book.DueResponse);
      }
      if (ours(query["deliveries"] as Record<string, unknown> | undefined)) return ok({ deliveries: [unpaid] } satisfies Book.DeliveriesResponse);
      if (ours(query["tab"] as Record<string, unknown> | undefined)) {
        const now = await chain.smart(contract, query);
        if (!now.ok) return now;
        const { tab } = now.value as Book.TabResponse;
        return ok({ tab: { ...tab, last_seq: delivery.seq, settled_seq: delivery.seq - 1, open: delivery.amount, delinquent_seq: null, ...("covered" in tab ? { covered: "0" } : {}) } } satisfies Book.TabResponse);
      }
      if ((query["disputes"] as Record<string, unknown> | undefined)?.["did"] === did) return ok({ disputes: [] } satisfies Book.DisputesResponse);
      return chain.smart(contract, query);
    },
  };
}
