/**
 * The wallets whose transactions are built here: Keplr, and a key of your own.
 *
 * Everything a transaction needs (simulation, fee, sign bytes, the public key
 * type each address style must be signed under, one broadcast) is done by the
 * signing client. This module gives it the kit's shape and words. It is the
 * heavy half of the package, so nothing on the root entry imports it except
 * through `import()`.
 */

import { CHAIN_ERROR, type ChainErrorCode } from "@tabai/chain/light";
import { executeMessage, type MeSigningClient } from "@tabai/chain/signing";
import type { TabError as ChainFailure } from "@tabai/shared";

import { MeError, ok, saysDeclined, type Result } from "./error.js";
import { landTx, type LandOptions } from "./tx.js";
import { checkCall, WALLETS, type ExecuteOptions, type KeyStyle, type SentTx, type SigningWallet } from "./wallet.js";

/** Why a transaction was not sent, worded for a person. Nothing entered a block, so nothing was spent. */
export function pipelineError(failure: ChainFailure, wallet: string): MeError {
  const raw = failure.message.slice(0, 1000);
  switch (failure.code as ChainErrorCode) {
    case CHAIN_ERROR.signerFailed:
      if (saysDeclined(failure.message)) return new MeError("rejected", `You declined in ${wallet}.`, "Nothing was sent. You can sign again when ready.", { raw });
      return new MeError("unavailable", `${wallet} did not sign.`, `Unlock ${wallet} and try again.`, { raw });
    case CHAIN_ERROR.readFailed:
      return new MeError("node_unreachable", "ME Network did not answer.", "Nothing was sent. Check your connection and try again in a moment.", { raw });
    case CHAIN_ERROR.accountNotFound:
      return new MeError("account_not_found", "This address has no account on the network yet.", "Send it a little MEC first: an address exists on chain only once it has received funds.", { raw });
    case CHAIN_ERROR.insufficientFunds:
      return new MeError("insufficient_funds", "This address does not hold enough to pay for this.", "Add MEC to this address, or attach less, then try again.", { raw });
    case CHAIN_ERROR.feeGrantExhausted:
    case CHAIN_ERROR.feeGrantUnavailable:
      return new MeError("fee_grant_unavailable", "Gas sponsorship is used up or not in place for this address.", "Sign again paying the fee yourself, or ask the sponsor to top it up.", { raw });
    case CHAIN_ERROR.signatureRejected:
      return new MeError("wrong_address_style", "The network refused the signature or its key type.", `Check that ${wallet} uses the address style your ME Pass shows, then connect again.`, { raw });
    case CHAIN_ERROR.invalidInput:
      if (/address style|whose address is/.test(failure.message)) {
        return new MeError("wrong_address_style", failure.message, `Remove ME Network from ${wallet}'s chain list and connect again with the other address style.`, { raw });
      }
      return new MeError("bad_input", failure.message, "Nothing was sent. Check the details and try again.", { raw });
    default: {
      const contract = failure.details?.["contractMessage"];
      return new MeError(
        "refused_by_chain",
        `The network refused it: ${typeof contract === "string" ? contract : failure.message}`,
        "Nothing was sent, so nothing changed on chain. Read the reason, fix it, then try again.",
        { raw },
      );
    }
  }
}

/** A wallet over a signing client. */
export function signingWallet(kind: "keplr" | "key", signing: MeSigningClient, keyStyle: KeyStyle, options: LandOptions): SigningWallet {
  const supports = WALLETS[kind];
  const wallet = kind === "key" ? "the local key" : supports.name;

  const submitMessages = async (messages: Parameters<SigningWallet["submitMessages"]>[0], callOptions: ExecuteOptions = {}): Promise<Result<SentTx>> => {
    const sent = await signing.submit(messages, {
      ...(callOptions.memo === undefined ? {} : { memo: callOptions.memo }),
      feeGranter: callOptions.feeGranter ?? null,
      ...(callOptions.onHash === undefined ? {} : { onHash: callOptions.onHash }),
    });
    return sent.ok ? ok({ hash: sent.value.hash }) : { ok: false, error: pipelineError(sent.error, wallet) };
  };
  const submit: SigningWallet["submit"] = async (contract, msg, funds = [], callOptions = {}) => {
    const call = checkCall(supports, contract, msg, funds, callOptions);
    return call.ok ? submitMessages([executeMessage(signing.address, call.value.contract, call.value.msg, [...call.value.funds])], callOptions) : call;
  };
  return {
    kind,
    name: supports.name,
    address: signing.address,
    network: options.network,
    keyStyle,
    supports,
    submit,
    submitMessages,
    execute: async (...call) => landTx(await submit(...call), signing.address, call, options),
  };
}
