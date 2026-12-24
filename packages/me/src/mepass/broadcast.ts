/**
 * Sending a transaction ME Pass signed but did not send.
 *
 * The checked `TxRaw` goes to the RPC's `broadcast_tx_sync`, at most once per
 * page: ME Pass repeats its answer, and a wallet and a diagnostics page may both
 * hold it, so a second request for the same hash gets the first one's result
 * instead of a second send. A node that says it already has the transaction
 * counts as accepted. Only a definite refusal (nothing entered the mempool)
 * lets the same bytes be sent again, when the person signs again.
 */

import { toBase64 } from "@cosmjs/encoding";
import type { FetchLike } from "@tabai/chain/light";

import { thrownText } from "../error.js";
import type { NetworkName } from "../network.js";

export interface BroadcastTarget {
  readonly network: NetworkName;
  readonly rpcUrl: string;
}

export interface BroadcastResult {
  readonly network: NetworkName;
  /** The node took the transaction into its mempool, or already had it. */
  readonly accepted: boolean;
  /** True when the node did not answer, so whether it took the transaction is unknown. */
  readonly unanswered?: boolean;
  readonly code: number | undefined;
  readonly log: string;
  readonly hash: string | undefined;
  /** These very bytes were sent before: by this page, or by another one, as the node says. */
  readonly repeat?: boolean;
}

/** CheckTx's "already in the mempool" refusal (code 19), which means the bytes were sent before. */
const ALREADY_KNOWN = /already exists in cache|tx already in mempool/i;

/** A node that says nothing for this long is treated as silent: the transaction is then looked up, never sent again. */
const ANSWER_TIMEOUT_MS = 30_000;

/** Sends `bytes` to one network and reads the answer. */
export async function broadcastOne(bytes: Uint8Array, target: BroadcastTarget, fetchImpl: FetchLike): Promise<BroadcastResult> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "broadcast_tx_sync", params: { tx: toBase64(bytes) } });
  const network = target.network;
  let text = "";
  let status = 0;
  try {
    const response = await fetchImpl(target.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    return { network, accepted: false, unanswered: true, code: undefined, log: `the node did not answer: ${thrownText(error)}`, hash: undefined };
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
    const known = ALREADY_KNOWN.test(reason);
    return { network, accepted: known, ...(known ? { repeat: true } : {}), ...(unanswered ? { unanswered } : {}), code: undefined, log: reason, hash: undefined };
  }
  const code = typeof parsed.result.code === "number" ? parsed.result.code : Number(parsed.result.code);
  const log = typeof parsed.result.log === "string" ? parsed.result.log : "";
  const hash = typeof parsed.result.hash === "string" && parsed.result.hash !== "" ? parsed.result.hash.toUpperCase() : undefined;
  const known = code === 19 || ALREADY_KNOWN.test(log);
  return { network, accepted: code === 0 || known, ...(known ? { repeat: true } : {}), code: Number.isFinite(code) ? code : undefined, log, hash };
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
  fetchImpl: FetchLike,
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

/** Each network's answer, for a log and the error text. */
export function broadcastWords(results: readonly BroadcastResult[]): string {
  return results
    .map(
      (result) =>
        `${result.network === "mainnet" ? "Mainnet" : "Testnet"}: ${result.accepted ? "accepted" : result.unanswered === true ? "no answer" : "refused"}${result.code === undefined ? "" : ` (code ${result.code})`}${result.log === "" ? "" : ` ${result.log}`}`,
    )
    .join("; ");
}
