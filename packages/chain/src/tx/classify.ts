/**
 * Turning a refused or failed transaction into a `TabError`.
 *
 * The chain reports a failure as `(codespace, code, log)`, at CheckTx (the
 * transaction never entered the mempool) or in a block (it was included and
 * reverted, and its fee was spent). The codes are the Cosmos SDK 0.47 and
 * wasmd 0.43 registrations ME Hub runs on; the fixtures in
 * `test/fixtures/tx-failures.json` are real answers captured from testnet.
 */

import type { TabError } from "@tabai/shared";

import { CHAIN_ERROR, chainTabError } from "../errors.js";

/** A failure as the chain reports it. */
export interface TxFailure {
  readonly code: number;
  readonly codespace?: string | undefined;
  readonly log?: string | undefined;
  /**
   * Where it failed: in simulation (nothing was sent), at CheckTx (refused at
   * broadcast, nothing was included) or in a block (included, reverted, fee spent).
   */
  readonly stage: "simulate" | "check" | "deliver";
  readonly hash?: string | undefined;
}

const CONTRACT_ERROR = /message index: \d+: ([\s\S]*?): execute wasm contract failed/;

/** The contract's own error text from a wasm failure log, when there is one. */
export function contractMessageOf(log: string): string | undefined {
  const match = CONTRACT_ERROR.exec(log);
  return match?.[1]?.trim() || undefined;
}

/** Classifies a failure; `retryable` means a fresh attempt (re-simulated, re-signed) may succeed. */
export function classifyTxFailure(failure: TxFailure): TabError {
  const log = failure.log ?? "";
  const codespace = failure.codespace ?? "";
  const details = {
    code: failure.code,
    codespace: codespace || "none",
    stage: failure.stage,
    log: log.slice(0, 600),
    ...(failure.hash === undefined ? {} : { txHash: failure.hash }),
  };
  const where =
    failure.stage === "simulate" ? "failed in simulation" : failure.stage === "check" ? "refused at broadcast" : "failed in a block";
  const make = (code: string, message: string, retryable: boolean, extra: Record<string, string | number | boolean> = {}) =>
    chainTabError("CHAIN", code, `the transaction ${where}: ${message}`, { retryable, details: { ...details, ...extra } });

  // ME words every fee allowance refusal "<granter> not allowed to pay fees from <grantee>: <reason>";
  // a missing allowance comes back in the sdk codespace (code 38), the rest in feegrant.
  if (codespace === "feegrant" || /not allowed to pay fees|fee-grant not found|fee limit exceeded/i.test(log)) {
    if (/fee limit exceeded/i.test(log)) {
      return make(CHAIN_ERROR.feeGrantExhausted, "the fee allowance has no room left for this fee; pay the fee yourself or ask for a top-up", true);
    }
    return make(CHAIN_ERROR.feeGrantUnavailable, "no usable fee allowance (none granted, expired, or not for this message); pay the fee yourself", true);
  }
  // A delegate's MsgExec (delegated settlement). Both answers are inside message execution,
  // so they never look like the ante handler's signature refusal (also sdk code 4).
  if ((codespace === "authz" && (failure.code === 2 || failure.code === 6)) || /authorization not found|authorization expired/.test(log)) {
    return make(CHAIN_ERROR.authzNotFound, "no delegated permission is in force for this address (never granted, revoked, or expired)", false);
  }
  if (/message index: \d+: unauthorized\b/.test(log) && failure.stage !== "check") {
    return make(
      CHAIN_ERROR.authzRefused,
      "the delegated permission does not allow this (more than its budget left, its calls used up, or a message it does not let through)",
      false,
    );
  }
  if (codespace === "sdk" || codespace === "") {
    switch (failure.code) {
      case 32:
        return make(CHAIN_ERROR.sequenceMismatch, "the account sequence moved; re-read it and sign again", true);
      case 11:
        return make(CHAIN_ERROR.outOfGas, "it ran out of gas; simulate again and allow more", true);
      case 13:
        return make(CHAIN_ERROR.insufficientFee, "the fee was below what the chain accepts", true);
      case 5:
        return make(CHAIN_ERROR.insufficientFunds, "the payer cannot cover the fee and the funds sent", false);
      case 4:
      case 8:
        return make(CHAIN_ERROR.signatureRejected, "the signature or public key was refused", false);
      case 9:
        return make(CHAIN_ERROR.accountNotFound, "the signing account does not exist on chain yet; fund it first", false);
      default:
        break;
    }
  }
  if (/account sequence mismatch|incorrect account sequence/i.test(log)) {
    return make(CHAIN_ERROR.sequenceMismatch, "the account sequence moved; re-read it and sign again", true);
  }
  if (/out of gas/i.test(log)) return make(CHAIN_ERROR.outOfGas, "it ran out of gas; simulate again and allow more", true);
  if (/insufficient fee|fee is too low|min(imum)? ?fee/i.test(log)) {
    return make(CHAIN_ERROR.insufficientFee, "the fee was below what the chain accepts", true);
  }
  if (/insufficient funds|spendable balance .* is smaller than/i.test(log)) {
    return make(CHAIN_ERROR.insufficientFunds, "the payer cannot cover the fee and the funds sent", false);
  }
  if (/unable to resolve type URL|signature verification failed|pubKey does not match signer|unauthorized/i.test(log)) {
    return make(CHAIN_ERROR.signatureRejected, "the signature or public key was refused", false);
  }
  if (codespace === "wasm" || /execute wasm contract failed/.test(log)) {
    const contractMessage = contractMessageOf(log);
    return make(
      CHAIN_ERROR.contractError,
      contractMessage === undefined ? "the contract refused the message" : `the contract refused the message: ${contractMessage}`,
      false,
      contractMessage === undefined ? {} : { contractMessage: contractMessage.slice(0, 400) },
    );
  }
  return make(CHAIN_ERROR.txRefused, `code ${failure.code}${codespace ? ` in ${codespace}` : ""}`, false);
}
