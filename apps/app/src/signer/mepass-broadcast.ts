/**
 * Sending a transaction ME Pass signed but did not send.
 *
 * ME Pass answers `sendAuthSign` with the signed transaction and sends
 * nothing; once Tab has checked it (see `checkSignedExecute` in
 * `@tabai/chain`), it sends the assembled `TxRaw` itself through the RPC
 * `broadcast_tx_sync` of the network ME Pass signs for (Mainnet, through this
 * app's own proxy).
 *
 * Each transaction is sent at most once per page: ME Pass repeats its answer,
 * and the signer and the ME Pass check share this module, so a second request
 * for the same hash gets the first one's result instead of a second send. A
 * node that says it already has the transaction counts as accepted. Only a
 * definite refusal (nothing entered the mempool) lets the same bytes be sent
 * again, when the person signs again.
 */

import { toBase64 } from "@trytabai/explain";

import type { NetworkKey } from "../config/contracts";

export interface BroadcastTarget {
  readonly network: NetworkKey;
  readonly rpcUrl: string;
}

export interface BroadcastResult {
  readonly network: NetworkKey;
  /** The node took the transaction into its mempool, or already had it. */
  readonly accepted: boolean;
  /** True when the node did not answer, so whether it took the transaction is unknown. */
  readonly unanswered?: boolean;
  readonly code: number | undefined;
  readonly log: string;
  readonly hash: string | undefined;
}

export type BroadcastFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ readonly status: number; text(): Promise<string> }>;

/** CheckTx's "already in the mempool" refusal (code 19), which means the bytes were sent before. */
const ALREADY_KNOWN = /already exists in cache|tx already in mempool/i;

/** Sends `bytes` to one network and reads the answer. */
export async function broadcastOne(bytes: Uint8Array, target: BroadcastTarget, fetchImpl: BroadcastFetch): Promise<BroadcastResult> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: toBase64(bytes) } });
  let text = "";
  let status = 0;
  try {
    const response = await fetchImpl(target.rpcUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body });
    status = response.status;
    text = await response.text();
  } catch (error) {
    return { network: target.network, accepted: false, unanswered: true, code: undefined, log: `the node did not answer: ${error instanceof Error ? error.message : String(error)}`, hash: undefined };
  }
  let parsed: { result?: { code?: unknown; log?: unknown; hash?: unknown }; error?: { message?: unknown; data?: unknown } } | undefined;
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    parsed = undefined;
  }
  if (parsed?.result === undefined) {
    const reason = parsed?.error === undefined ? `HTTP ${status}: ${text.slice(0, 300)}` : `${String(parsed.error.message ?? "error")} ${String(parsed.error.data ?? "")}`.trim();
    // A gateway error (5xx) or an unreadable answer may come after the node took it: unknown, never "refused".
    const unanswered = parsed?.error === undefined && (status === 0 || status >= 500);
    return { network: target.network, accepted: ALREADY_KNOWN.test(reason), ...(unanswered ? { unanswered } : {}), code: undefined, log: reason, hash: undefined };
  }
  const code = typeof parsed.result.code === "number" ? parsed.result.code : Number(parsed.result.code);
  const log = typeof parsed.result.log === "string" ? parsed.result.log : "";
  const hash = typeof parsed.result.hash === "string" && parsed.result.hash !== "" ? parsed.result.hash.toUpperCase() : undefined;
  return { network: target.network, accepted: code === 0 || code === 19 || ALREADY_KNOWN.test(log), code: Number.isFinite(code) ? code : undefined, log, hash };
}

const SENT = new Map<string, Promise<BroadcastResult>>();

/**
 * Sends `bytes` (whose hash is `hash`) to `target` once: a later call for the
 * same hash on the same network returns the first call's result and sends
 * nothing. `sent` is the page's own record by default; tests pass their own.
 */
export function broadcastOnce(
  hash: string,
  bytes: Uint8Array,
  target: BroadcastTarget,
  fetchImpl: BroadcastFetch,
  sent: Map<string, Promise<BroadcastResult>> = SENT,
): { readonly result: Promise<BroadcastResult>; readonly repeat: boolean } {
  const key = `${target.network}:${hash.toUpperCase()}`;
  const earlier = sent.get(key);
  if (earlier !== undefined) return { result: earlier, repeat: true };
  const result = broadcastOne(bytes, target, fetchImpl);
  sent.set(key, result);
  // A definite refusal sent nothing, so the same bytes may be sent again when the person signs again.
  void result.then((answer) => {
    if (!answer.accepted && answer.unanswered !== true && sent.get(key) === result) sent.delete(key);
  });
  return { result, repeat: false };
}

/** One network's answer, for the log and the error text. */
export function broadcastWords(results: readonly BroadcastResult[]): string {
  return results
    .map(
      (result) =>
        `${result.network === "mainnet" ? "Mainnet" : "Testnet"}: ${result.accepted ? "accepted" : result.unanswered === true ? "no answer" : "refused"}${result.code === undefined ? "" : ` (code ${result.code})`}${result.log === "" ? "" : ` ${result.log}`}`,
    )
    .join("; ");
}
