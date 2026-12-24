/**
 * Error constructors for the chain layer.
 *
 * Every fallible entry point of this package returns a `Result` from
 * `@tabai/shared` whose error is a `TabError`, so the SDK, the gateway, the
 * keeper and the app branch on one shape and one set of categories. The codes
 * below are stable and machine-readable; `retryable` says whether repeating the
 * same call may succeed, never whether repeating a broadcast is safe (it never
 * is without first looking the transaction up by hash).
 */

import { causeOf, err, type ErrorCategory, type Result, type TabError } from "@tabai/shared";

/** The stable codes this package reports. */
export const CHAIN_ERROR = {
  /** Caller input is malformed (an address, an amount, a claim field). */
  invalidInput: "INVALID_INPUT",
  /** An RPC or REST read failed after its retries. */
  readFailed: "READ_FAILED",
  /** The account has never received funds, so it cannot sign. */
  accountNotFound: "ACCOUNT_NOT_FOUND",
  /** The signer's sequence moved under the transaction (another transaction from the same key). */
  sequenceMismatch: "SEQUENCE_MISMATCH",
  /** The gas limit was too low for what the transaction did. */
  outOfGas: "OUT_OF_GAS",
  /** The fee was below what the node or the chain's fee floor accepts. */
  insufficientFee: "INSUFFICIENT_FEE",
  /** The fee worked out from the node's gas price is above the ceiling (`maxFee`), so nothing was signed. */
  feeTooHigh: "FEE_TOO_HIGH",
  /** The payer cannot cover the fee or the funds sent with the message. */
  insufficientFunds: "INSUFFICIENT_FUNDS",
  /** The fee granter's allowance has no room left for this fee. */
  feeGrantExhausted: "FEE_GRANT_EXHAUSTED",
  /** No usable allowance: none granted, expired, or not for this message type. */
  feeGrantUnavailable: "FEE_GRANT_UNAVAILABLE",
  /** A delegate's `MsgExec` found no authorization in force: never granted, revoked, or expired. */
  authzNotFound: "AUTHZ_NOT_FOUND",
  /** A delegate's `MsgExec` is outside its authorization: above the budget left, calls used up, or a message the filter does not let through. */
  authzRefused: "AUTHZ_REFUSED",
  /** The contract refused the message or query; `details.contractMessage` carries its text. */
  contractError: "CONTRACT_ERROR",
  /** No contract lives at the address queried. */
  contractNotFound: "CONTRACT_NOT_FOUND",
  /** The node answered a query with an error that is not the contract's own. */
  queryFailed: "QUERY_FAILED",
  /** The chain could not verify the signature or the public key type. */
  signatureRejected: "SIGNATURE_REJECTED",
  /** Refused for a reason not classified above; `details` carries the codespace, code and log. */
  txRefused: "TX_REFUSED",
  /** Broadcast once, but not found in a block before the poll gave up. Look it up again; never resend. */
  txTimeout: "TX_TIMEOUT",
  /** The very same transaction was sent before, so nothing was sent again; `details.txHash` names it. */
  alreadySent: "ALREADY_SENT",
  /** The signer refused or failed to sign (a wallet rejection, a missing account). */
  signerFailed: "SIGNER_FAILED",
  /** The caller's `onHash` failed, so the signed transaction was dropped and never broadcast. */
  hashNotRecorded: "HASH_NOT_RECORDED",
  /** A response from the chain did not have the shape this package reads. */
  malformedResponse: "MALFORMED_RESPONSE",
  /** The ME ID read answered with something other than a record or "not found". */
  meIdReadFailed: "ME_ID_READ_FAILED",
} as const;

export type ChainErrorCode = (typeof CHAIN_ERROR)[keyof typeof CHAIN_ERROR];

/** The optional half of a `TabError`. */
export type ChainErrorExtras = Partial<Pick<TabError, "retryable" | "retryAfterMs" | "details" | "cause">>;

/** Builds a `TabError`; `retryable` defaults to false. */
export function chainTabError(
  category: ErrorCategory,
  code: string,
  message: string,
  extras: ChainErrorExtras = {},
): TabError {
  return {
    category,
    code,
    message,
    retryable: extras.retryable ?? false,
    ...(extras.retryAfterMs === undefined ? {} : { retryAfterMs: extras.retryAfterMs }),
    ...(extras.details === undefined ? {} : { details: extras.details }),
    ...(extras.cause === undefined ? {} : { cause: extras.cause }),
  };
}

/** `chainTabError` as a failed `Result`. */
export const chainFail = (
  category: ErrorCategory,
  code: string,
  message: string,
  extras: ChainErrorExtras = {},
): Result<never> => err(chainTabError(category, code, message, extras));

/** Malformed caller input. */
export const invalidInput = (message: string, details?: TabError["details"]): Result<never> =>
  chainFail("VALIDATION", CHAIN_ERROR.invalidInput, message, details === undefined ? {} : { details });

/** A read that failed after its retries. */
export const readFailed = (what: string, error: unknown): Result<never> =>
  chainFail("UPSTREAM", CHAIN_ERROR.readFailed, `reading ${what} from ME Network failed: ${causeOf(error).message}`, {
    retryable: true,
    cause: causeOf(error),
  });

/**
 * Thrown only by the adapters that must throw (the generated contract clients'
 * `execute` and `queryContractSmart`), carrying the same `TabError` the
 * `Result` form returns.
 */
export class ChainError extends Error {
  readonly tabError: TabError;

  constructor(tabError: TabError) {
    super(tabError.message);
    this.name = "ChainError";
    this.tabError = tabError;
  }
}
