/**
 * What the transaction pipeline signs with: one address, its key style and
 * public key, and a direct signer.
 *
 * Two sources fill it. A {@link MeKey} (agents, the operator, the keeper, the
 * ops wallet, tests) signs in process. Any cosmjs `OfflineDirectSigner` (Keplr)
 * signs in the wallet; for an EVM-style account that is Keplr's
 * `eth-key-sign` signer, which reports `algo` `ethsecp256k1` and signs
 * Keccak-256 of the sign bytes. Either way the pipeline writes the auth info
 * itself, so the transaction carries the public key type ME accepts, which
 * cosmjs would get wrong for the EVM style.
 */

import { fromBase64 } from "@cosmjs/encoding";
import type { OfflineDirectSigner } from "@cosmjs/proto-signing";
import { causeOf, ok, type Result } from "@tabai/shared";
import type { SignDoc } from "cosmjs-types/cosmos/tx/v1beta1/tx";

import { addressOf, keyKindOfAccount, type MeKeyKind } from "../address.js";
import { CHAIN_ERROR, chainFail, invalidInput } from "../errors.js";
import type { MeKey } from "../keys.js";

/** A direct signature over a sign doc, and the doc as finally signed (a wallet may change the fee). */
export interface SignedDoc {
  readonly signed: SignDoc;
  readonly signature: Uint8Array;
}

/** One account the pipeline can sign for. */
export interface MeTxSigner {
  readonly address: string;
  readonly kind: MeKeyKind;
  /** 33-byte compressed public key. */
  readonly pubkey: Uint8Array;
  /** True when every signature asks a person (a wallet prompt); the pipeline then never re-signs on its own. */
  readonly interactive?: boolean;
  signDirect(signDoc: SignDoc): Promise<Result<SignedDoc>>;
}

/** A signer over an in-process key. */
export function keySigner(key: MeKey): MeTxSigner {
  const offline = key.offlineSigner();
  return {
    address: key.address,
    kind: key.kind,
    pubkey: key.pubkey,
    signDirect: async (signDoc) => {
      const response = await offline.signDirect(key.address, signDoc);
      return ok({ signed: response.signed, signature: fromBase64(response.signature.signature) });
    },
  };
}

/**
 * A signer over a wallet's `OfflineDirectSigner`, for `address` (default: the
 * first account). The key style is read from the account's `algo`, and the
 * address is checked against the public key, so a wallet configured for the
 * wrong address style is caught before anything is signed.
 */
export async function walletSigner(wallet: OfflineDirectSigner, address?: string): Promise<Result<MeTxSigner>> {
  let accounts;
  try {
    accounts = await wallet.getAccounts();
  } catch (error) {
    return chainFail("UNAVAILABLE", CHAIN_ERROR.signerFailed, `the wallet did not list its accounts: ${causeOf(error).message}`, {
      cause: causeOf(error),
    });
  }
  const account = address === undefined ? accounts[0] : accounts.find((candidate) => candidate.address === address);
  if (account === undefined) {
    return invalidInput(address === undefined ? "the wallet holds no account" : `the wallet holds no account ${address}`);
  }
  const kind = keyKindOfAccount(account);
  if (kind === undefined) return invalidInput(`the wallet's key type ${String(account.algo)} is not one ME uses`);
  const derived = addressOf(kind, account.pubkey);
  if (!derived.ok) return derived;
  if (derived.value !== account.address) {
    return invalidInput(
      `the wallet reports ${account.address} for a ${kind} key whose address is ${derived.value}; check the wallet's address style`,
    );
  }
  return ok({
    address: account.address,
    kind,
    pubkey: account.pubkey,
    interactive: true,
    signDirect: async (signDoc) => {
      try {
        const response = await wallet.signDirect(account.address, signDoc);
        return ok({ signed: response.signed, signature: fromBase64(response.signature.signature) });
      } catch (error) {
        return chainFail("UNAVAILABLE", CHAIN_ERROR.signerFailed, `the wallet did not sign: ${causeOf(error).message}`, {
          cause: causeOf(error),
        });
      }
    },
  });
}
