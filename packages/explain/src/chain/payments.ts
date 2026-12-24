/**
 * What a transaction in a block moved, read from the chain's own events:
 * every bank transfer with its sender, and who shared the network fee.
 */

import { attributesOf, type ChainEvent } from "@tabai/shared";

import { amountOf } from "../amounts.js";
import type { Coin } from "../canonical.js";
import { coinsText } from "./draft.js";

export interface Transfer {
  /** Who paid. Left out when the chain's events do not say. */
  readonly from?: string;
  readonly to: string;
  readonly amount: string;
}

export interface FeeShare {
  readonly to: string;
  readonly role: string;
  readonly amount: string;
}

/** The coins of an amount as the chain's events write it, such as `100umec,5uusdt`; what is not one is left out. */
const coinsIn = (raw: string): Coin[] =>
  raw.split(",").flatMap((part) => {
    const match = /^(\d+)([a-zA-Z][a-zA-Z0-9/:._-]*)$/.exec(part.trim());
    return match === null ? [] : [{ amount: match[1] ?? "0", denom: match[2] ?? "" }];
  });

/** Amounts as the chain's events write them, such as `100umec,5uusdt`, in readable form. */
export function amountsText(raw: string): string {
  const coins = coinsIn(raw);
  return coins.length === 0 ? raw : coinsText(coins);
}

/** The total of `coins` in each currency. */
function totalOf(coins: readonly Coin[]): Map<string, bigint> {
  const total = new Map<string, bigint>();
  for (const { denom, amount } of coins) total.set(denom, (total.get(denom) ?? 0n) + BigInt(amount));
  return total;
}

function sameTotal(a: readonly Coin[], b: readonly Coin[]): boolean {
  const [left, right] = [totalOf(a), totalOf(b)];
  return [...new Set([...left.keys(), ...right.keys()])].every((denom) => (left.get(denom) ?? 0n) === (right.get(denom) ?? 0n));
}

/**
 * Every bank transfer in `events`. A payment to several people at once names
 * no sender in its transfers: the chain writes one `coin_spent` for the whole
 * and the transfers after it. When those add up to what was spent, the
 * spender is their sender; when they do not, nobody is named.
 */
export function transfersOf(events: readonly ChainEvent[]): Transfer[] {
  const found: { from: string | undefined; to: string; amount: string }[] = [];
  let spent: { readonly by: string; readonly coins: readonly Coin[] } | undefined;
  let unnamed: typeof found = [];
  const settle = (): void => {
    const paid = unnamed.flatMap((transfer) => coinsIn(transfer.amount));
    if (spent !== undefined && paid.length > 0 && sameTotal(spent.coins, paid)) for (const transfer of unnamed) transfer.from = spent.by;
    unnamed = [];
  };
  for (const event of events) {
    const a = attributesOf(event);
    if (event.type === "coin_spent") {
      settle();
      spent = a["spender"] ? { by: a["spender"], coins: coinsIn(a["amount"] ?? "") } : undefined;
    } else if (event.type === "transfer" && a["recipient"] !== undefined && a["amount"] !== undefined) {
      const transfer = { from: a["sender"] || undefined, to: a["recipient"], amount: a["amount"] };
      found.push(transfer);
      if (transfer.from === undefined) unnamed.push(transfer);
    }
  }
  settle();
  return found.map(({ from, to, amount }) => ({ ...(from === undefined ? {} : { from }), to, amount: amountsText(amount) }));
}

/** Who ME Network shares a fee among. A role it adds later goes by the chain's own name for it. */
const FEE_ROLES: Readonly<Record<string, string>> = {
  dev_operator: "the chain developers' share",
  kyc_region_owner: "the region's share",
  block_proposer_owner: "the block proposer's share",
  contract_creator: "the contract creator's share",
  global_dao_fee_pool: "the global DAO fee pool",
};

export interface FeePaid {
  /** Who paid the fee; `null` when the chain's events name nobody. */
  readonly payer: string | null;
  /** Who ME Network gave it to. */
  readonly split: readonly FeeShare[];
  /** What `split` does not account for, in words; `null` when it adds up to the whole fee. */
  readonly unaccounted: string | null;
}

/** How the `offered` fee was shared: the chain names each receiver under its role, with the amount beside it as `<role>_amount`. */
export function feePaid(offered: string, events: readonly ChainEvent[]): FeePaid {
  const taken = events.filter((event) => event.type === "fee_to_receivers").map(attributesOf);
  const shares = taken.flatMap((a) => Object.keys(a).flatMap((role) => (a[`${role}_amount`] === undefined ? [] : [{ role, to: a[role] ?? "", raw: a[`${role}_amount`] ?? "" }])));
  const shared = shares.flatMap((share) => coinsIn(share.raw));
  const split = shares.map(({ role, to, raw }) => ({ to, role: FEE_ROLES[role] ?? `${role.replaceAll("_", " ")} (the chain's name for this share)`, amount: amountsText(raw) }));
  const unaccounted = sameTotal(coinsIn(offered), shared)
    ? null
    : split.length === 0
      ? `The chain's events show nobody receiving this fee of ${amountsText(offered)}. ME Network takes no fee from the accounts it lets run free of charge, nor for joining a group.`
      : `The shares add up to ${coinsText([...totalOf(shared)].map(([denom, amount]) => ({ denom, amount: amount.toString() })))}, not to the fee of ${amountsText(offered)}, and the chain's events do not say more.`;
  return { payer: taken[0]?.["sender"] || null, split, unaccounted };
}
