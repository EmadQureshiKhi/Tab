/**
 * What a transaction did for each person on the sign sheet, read from its
 * status: following the transaction itself is `followTx` in `@trytabai/me`.
 */

import type { TxEvent, TxPhase, TxStatus } from "@trytabai/me";

/** One recipient line of the sign sheet, as it moves after signing. */
export interface RecipientProgress {
  readonly address: string;
  /** `paid` and `skipped` come from a payout round's own events; `untouched` is a payee this call did not reach. */
  readonly state: "waiting" | TxPhase | "paid" | "skipped" | "untouched";
  readonly note: string | undefined;
}

const SKIP_WORDS: Readonly<Record<string, string>> = {
  no_id: "skipped: no ME ID at payout",
  inactive: "skipped: ME ID inactive at payout",
  region: "skipped: outside the round's region",
  kyc: "skipped: KYC level too low",
};

const attr = (event: TxEvent, key: string): string | undefined => event.attributes.find((a) => a.key === key)?.value;

/**
 * Each recipient follows the transaction. In a payout round's `pay` or
 * `pay_lines`, the round names each line it paid (`tab_line_paid`) or skipped
 * (`tab_line_skipped`), so those lines say so once the transaction is in a
 * block, and a payee the call did not reach says that instead of "final".
 */
export function recipientProgress(addresses: readonly string[], status: TxStatus | undefined): RecipientProgress[] {
  const paid = new Set<string>();
  const skipped = new Map<string, string>();
  let payout = false;
  for (const event of status?.events ?? []) {
    if (event.type === "wasm-tab_round_paid") payout = true;
    if (event.type === "wasm-tab_line_paid") {
      payout = true;
      const address = attr(event, "address");
      if (address !== undefined) paid.add(address);
    }
    if (event.type === "wasm-tab_line_skipped") {
      payout = true;
      const address = attr(event, "address");
      const reason = attr(event, "reason") ?? "";
      if (address !== undefined) skipped.set(address, SKIP_WORDS[reason] ?? `skipped: ${reason}`);
    }
  }
  return addresses.map((address) => {
    if (status === undefined) return { address, state: "waiting", note: undefined };
    const landed = status.phase === "included" || status.phase === "final";
    if (landed && paid.has(address)) return { address, state: "paid", note: undefined };
    const skip = skipped.get(address);
    if (landed && skip !== undefined) return { address, state: "skipped", note: skip };
    if (landed && payout) return { address, state: "untouched", note: "not reached in this call" };
    return { address, state: status.phase, note: undefined };
  });
}
