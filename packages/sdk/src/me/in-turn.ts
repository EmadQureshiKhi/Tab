/**
 * One transaction at a time for each key: the chain takes one per account
 * sequence, so two sent at once would have one of them refused.
 *
 * The line belongs to the key on its chain. Everything in this process that
 * signs with it takes turns, whichever object it signs through.
 */

import type { MeSigningClient } from "@tabai/chain";

const lanes = new Map<string, Promise<unknown>>();

export function inTurn<T>(signing: Pick<MeSigningClient, "address" | "chain">, work: () => Promise<T>): Promise<T> {
  const lane = `${signing.chain?.config?.network?.chainId} ${signing.address}`;
  const mine = (lanes.get(lane) ?? Promise.resolve()).then(work, work);
  lanes.set(lane, mine.catch(() => undefined));
  return mine;
}
