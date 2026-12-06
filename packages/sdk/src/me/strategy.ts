/**
 * The ME Network payment strategy: one `PaymentStrategy` that settles any denom
 * the network accepts through tab-book's `settle`, signed by whichever key
 * stands behind the signing client (an agent key, the keeper, a test key; the
 * app uses its own wallet signer with the same pipeline).
 *
 * A charge names the agent; the strategy reads the agent's person (DID) from the
 * book, settles every delivery recorded so far (`through_seq` = the tab's
 * `last_seq`), and pays exactly the book's `due` for that range, as the book
 * requires: any other amount is refused before anything is signed. If another
 * settle lands first, the book refuses this one and nothing is charged.
 *
 * `settleBatch` sends one `settle_batch` for up to 20 tabs; the book takes each
 * denom's exact total due there, so every request in a batch must ask for
 * exactly its due.
 */

import type { MeSigningClient, TabBook } from "@tabai/chain";
import { assetFor, ok, type Result } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import {
  validateChargeRequest,
  type AssetRef,
  type ChargeQuote,
  type ChargeRequest,
  type PaymentStrategy,
  type SettlementReceipt,
  type SettleRequest,
} from "../payments/strategy.js";

/** The id the ME strategy registers under unless told otherwise. */
export const ME_STRATEGY_ID = "me-tab-book";

export interface MeStrategyOptions {
  readonly signing: MeSigningClient;
  readonly book: Pick<TabBook, "address" | "agent" | "tab" | "due" | "settle" | "settleBatch">;
  readonly id?: string;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

interface Resolved {
  readonly did: string;
  readonly throughSeq: number;
  readonly due: bigint;
}

export function createMeStrategy(options: MeStrategyOptions): PaymentStrategy {
  const { signing, book } = options;
  const network = signing.chain.config.network;
  const id = options.id ?? ME_STRATEGY_ID;
  const now = options.now ?? Date.now;

  const supports = (asset: AssetRef): boolean => asset.chainId === network.chainId && assetFor(network, asset.denom) !== undefined;

  /** The person, the last delivery and the amount due through it. */
  const resolve = async (request: ChargeRequest): Promise<Result<Resolved>> => {
    if (!supports(request.asset)) {
      return validationError("ASSET_NOT_SUPPORTED", `${id} settles ${network.assets.map((a) => a.denom).join(", ")} on ${network.chainId}`);
    }
    const agent = await book.agent(request.agent);
    if (!agent.ok) return agent;
    if (agent.value === null) return fail("NOT_FOUND", "AGENT_UNKNOWN", `${request.agent} is not an agent on this tab-book`);
    const tab = await book.tab(agent.value.did, request.serviceId, request.asset.denom);
    if (!tab.ok) return tab;
    if (tab.value === null || tab.value.last_seq <= tab.value.settled_seq) {
      return fail("CONFLICT", "NOTHING_DUE", `nothing is open on ${request.serviceId} in ${request.asset.denom} for this agent's person`);
    }
    const due = await book.due(agent.value.did, request.serviceId, request.asset.denom, tab.value.last_seq);
    if (!due.ok) return due;
    return ok({ did: agent.value.did, throughSeq: tab.value.last_seq, due: BigInt(due.value.due) });
  };

  const quote = async (request: ChargeRequest): Promise<Result<ChargeQuote>> => {
    const valid = validateChargeRequest(request);
    if (!valid.ok) return valid;
    const resolved = await resolve(request);
    if (!resolved.ok) return resolved;
    return ok({
      amount: resolved.value.due,
      asset: request.asset,
      feeNote: `settles deliveries through #${resolved.value.throughSeq}; the network fee is at least ${network.minFee} ${network.feeDenom}`,
    });
  };

  const receiptOf = (
    request: SettleRequest,
    txHash: string,
    throughSeq: bigint | null,
    batchIndex?: number,
  ): SettlementReceipt => ({
    strategyId: id,
    chainId: network.chainId,
    txHash,
    asset: request.asset,
    amount: request.amount,
    payer: signing.address,
    serviceId: request.serviceId,
    settledThroughSeq: throughSeq,
    submittedAt: now(),
    ...(batchIndex === undefined ? {} : { batchIndex }),
  });

  const settle = async (request: SettleRequest): Promise<Result<SettlementReceipt>> => {
    const valid = validateChargeRequest(request);
    if (!valid.ok) return valid;
    const resolved = await resolve(request);
    if (!resolved.ok) return resolved;
    if (request.amount !== resolved.value.due) {
      return validationError("AMOUNT_NOT_DUE", `the tab takes exactly ${resolved.value.due} base units to settle; ${request.amount} was offered`, {
        details: { due: resolved.value.due.toString(10) },
      });
    }
    const sent = await book.settle(
      signing,
      { did: resolved.value.did, serviceId: request.serviceId, denom: request.asset.denom, throughSeq: resolved.value.throughSeq },
      request.amount,
    );
    if (!sent.ok) return sent;
    const event = sent.value.settlements.find((s) => s.serviceId === request.serviceId && s.denom === request.asset.denom);
    return ok(receiptOf(request, sent.value.tx.hash, event?.throughSeq ?? null));
  };

  const settleBatch = async (requests: readonly SettleRequest[]): Promise<Result<readonly SettlementReceipt[]>> => {
    if (requests.length === 0 || requests.length > 20) return validationError("BATCH_INVALID", "a batch settles 1 to 20 tabs");
    const items: { did: string; serviceId: string; denom: string; throughSeq: number }[] = [];
    const totals = new Map<string, bigint>();
    for (const [index, request] of requests.entries()) {
      const valid = validateChargeRequest(request);
      if (!valid.ok) return valid;
      const resolved = await resolve(request);
      if (!resolved.ok) return resolved;
      if (request.amount !== resolved.value.due) {
        return validationError("BATCH_AMOUNT_NOT_DUE", `request ${index} offers ${request.amount}; a batch pays exactly the due ${resolved.value.due}`, {
          details: { index, due: resolved.value.due.toString(10) },
        });
      }
      items.push({ did: resolved.value.did, serviceId: request.serviceId, denom: request.asset.denom, throughSeq: resolved.value.throughSeq });
      totals.set(request.asset.denom, (totals.get(request.asset.denom) ?? 0n) + request.amount);
    }
    const funds = [...totals].map(([denom, amount]) => ({ denom, amount }));
    const sent = await book.settleBatch(signing, items, funds);
    if (!sent.ok) return sent;
    return ok(
      requests.map((request, index) => {
        const item = items[index];
        const event = sent.value.settlements.find((s) => s.did === item?.did && s.serviceId === request.serviceId && s.denom === request.asset.denom);
        return receiptOf(request, sent.value.tx.hash, event?.throughSeq ?? null, index);
      }),
    );
  };

  return { id, chainIds: [network.chainId], supports, quote, settle, settleBatch };
}
