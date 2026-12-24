/**
 * What a toast says about a transaction or a wallet's answer, in plain words.
 * Pure, so the tests read the exact sentences a person sees.
 */

import type { MeError, TxStatus } from "@trytabai/me";
import type { ToastInput } from "./store";

/** The explorer page of a transaction. */
export function txLink(explorerUrl: string, hash: string): string {
  return `${explorerUrl}/en-US/transactions/${hash}`;
}

/** The one toast a transaction has, whatever happens to it. */
export const txToastKey = (hash: string): string => `tx-${hash}`;

/** A toast for a transaction Tab sent, as it was last seen. One key per hash, so each step replaces the last. */
export function txToast(title: string, status: TxStatus, explorerUrl: string): ToastInput {
  const key = txToastKey(status.hash);
  const view = { label: "View on the explorer", href: txLink(explorerUrl, status.hash), external: true } as const;
  switch (status.phase) {
    case "final":
    case "included":
      return {
        key,
        tone: "success",
        title: `${title}: done`,
        body: status.height === undefined ? "ME Network confirmed it." : `ME Network confirmed it in block ${status.height.toLocaleString("en-US")}.`,
        action: view,
      };
    case "failed":
      return {
        key,
        tone: "error",
        title: `${title}: refused by ME Network`,
        body: status.reason === undefined || status.reason.trim() === "" ? "The chain refused it and nothing changed. Only the network fee was spent." : `${plainReason(status.reason)} Nothing changed; only the network fee was spent.`,
        action: view,
      };
    case "not_found":
      return {
        key,
        tone: "warning",
        title: `${title}: not seen on chain yet`,
        body: "ME Network has not shown it after a while. It may still land; check the explorer before you try again, so it is not sent twice.",
        action: view,
      };
    case "pending":
      return { key, tone: "info", title: `${title}: sent`, body: "Waiting for ME Network to include it." };
  }
}

/** The chain's refusal, trimmed of its codespace prefix and capped, ending in a full stop. */
export function plainReason(reason: string): string {
  const trimmed = reason
    .replace(/^failed to execute message; message index: \d+: /i, "")
    .replace(/: execute wasm contract failed$/i, "")
    .trim();
  const short = trimmed.length > 180 ? `${trimmed.slice(0, 177)}...` : trimmed;
  const sentence = short.charAt(0).toUpperCase() + short.slice(1);
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** A toast for a wallet that refused, failed or could not be found, with the hint it came with. */
export function signerErrorToast(error: Pick<MeError, "code" | "message" | "hint">, what: string): ToastInput {
  const body = error.hint.trim() === "" ? undefined : error.hint;
  switch (error.code) {
    case "rejected":
      return { key: `signer-${what}`, tone: "warning", title: `${what}: you declined in the wallet`, ...(body === undefined ? {} : { body }) };
    case "wrong_network":
      return { key: `signer-${what}`, tone: "warning", title: `Wrong network: ${error.message}`, ...(body === undefined ? {} : { body }) };
    case "timeout":
      return { key: `signer-${what}`, tone: "warning", title: `${what}: the wallet did not answer in time`, ...(body === undefined ? {} : { body }) };
    default:
      return { key: `signer-${what}`, tone: "error", title: error.message, ...(body === undefined ? {} : { body }) };
  }
}
