/**
 * One error for everything that can go wrong between a page and the chain: a
 * code to act on, a sentence to show, and what the person can do next.
 *
 * Nothing in this package throws at its caller. A call answers a
 * {@link Result}, and a failed one carries a {@link MeError}.
 */

/** What went wrong. */
export type MeErrorCode =
  /** The caller passed something that cannot be right: an address, an amount, a URL. */
  | "bad_input"
  /** The person declined. Nothing was sent. */
  | "rejected"
  /** The wallet did not answer in time. */
  | "timeout"
  /** The wallet is not here, is locked, or failed. */
  | "unavailable"
  /** The wallet's window could not open. */
  | "popup_blocked"
  /** This wallet cannot do what was asked (name a fee payer, carry a memo, sign another kind of message). */
  | "unsupported"
  /** The wallet's key style is not the one its address needs. */
  | "wrong_address_style"
  /** The wallet does not sign for this network. */
  | "wrong_network"
  /** The page needs a proxy to reach this network (`@trytabai/me/proxy`). */
  | "needs_proxy"
  /** The network's node did not answer. */
  | "node_unreachable"
  /** The address has never received coins, so the chain has no account for it. */
  | "account_not_found"
  | "insufficient_funds"
  /** The fee allowance is used up, expired or was never granted. */
  | "fee_grant_unavailable"
  /** The fee the node's figures come to is above what this call may pay. Nothing was signed. */
  | "fee_too_high"
  /** The network refused the transaction, or it failed in a block. */
  | "refused_by_chain"
  /** The wallet signed something other than the call it was asked to sign. It was not sent. */
  | "not_what_was_asked"
  /** The app's own `onHash` failed before the transaction was sent, so it was not sent. */
  | "not_recorded"
  /** This is the very transaction that was sent before, and it was not sent again. `txHash` is that one's. */
  | "already_sent"
  /** Sent, and not seen in a block yet. Look it up by its hash; do not send it again. */
  | "not_in_block"
  /** The wallet sent a transaction, and what is in the block is not the call it was asked for. */
  | "other_call_in_block"
  /** The wallet answered with something this package cannot read. */
  | "unknown_answer";

/** What else is known about a failure. */
export interface MeErrorDetails {
  /** The hash, when a transaction was sent before it failed. */
  readonly txHash?: string | undefined;
  /** The raw answer, for a details disclosure or a log. Secrets are masked. */
  readonly raw?: string | undefined;
}

export class MeError extends Error {
  readonly code: MeErrorCode;
  /** What the person can do next, in a sentence or two. */
  readonly hint: string;
  readonly txHash: string | undefined;
  readonly raw: string | undefined;

  constructor(code: MeErrorCode, message: string, hint: string, details: MeErrorDetails = {}) {
    super(message);
    this.name = "MeError";
    this.code = code;
    this.hint = hint;
    this.txHash = details.txHash;
    this.raw = details.raw;
  }

  /** What `JSON.stringify` writes. An error's message is left out of its JSON unless the error says otherwise. */
  toJSON(): { readonly name: string; readonly code: MeErrorCode; readonly message: string; readonly hint: string } & MeErrorDetails {
    const { name, code, message, hint, txHash, raw } = this;
    return { name, code, message, hint, ...(txHash === undefined ? {} : { txHash }), ...(raw === undefined ? {} : { raw }) };
  }
}

/** An answer, or the reason there is none. */
export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: MeError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export const fail = (code: MeErrorCode, message: string, hint: string, details?: MeErrorDetails): { readonly ok: false; readonly error: MeError } => ({
  ok: false,
  error: new MeError(code, message, hint, details),
});

/** The text of anything thrown. */
export const thrownText = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown));

/** A transaction that was sent before and is not sent, or not counted, a second time. */
export const alreadySent = (hash: string, memo: boolean): { readonly ok: false; readonly error: MeError } =>
  fail(
    "already_sent",
    "This is the very same transaction as one sent before, and the network takes it only once.",
    `Look that one up by its hash. To send a second one alike, wait until the first is in a block${memo ? ", or give the second a memo of its own" : ""}.`,
    { txHash: hash },
  );

/** The app could not keep the hash of a transaction that was about to be sent. */
export const notRecorded = (reason: string): { readonly ok: false; readonly error: MeError } =>
  fail("not_recorded", "This page could not record the transaction, so it was not sent.", "Nothing was sent. Try again; if it happens again, the page's makers have to look at it.", { raw: reason.slice(0, 1000) });

/** Whether a wallet's own words say that the person declined. */
export const saysDeclined = (text: string): boolean => /reject|denied|cancel/i.test(text);
