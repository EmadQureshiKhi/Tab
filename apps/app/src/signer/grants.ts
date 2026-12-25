/**
 * The grants Tab asks a wallet to sign: a fee allowance (gas sponsorship), and
 * delegated settlement on tab-book. Neither is a contract call, so only a
 * wallet that signs any message takes them.
 */

import { grantAllowanceMessage, meRegistry, revokeAllowanceMessage, revokeSettleGrantMessage, settleGrantMessage } from "@tabai/chain";
import type { Result as ChainResult } from "@tabai/shared";
import { MeError, type AnyMessage, type Result, type SentTx, type SigningWallet } from "@trytabai/me";

/** A fee allowance the signer grants another address. */
export interface FeeGrantTerms {
  /** Most the grantee may spend on fees, in base units of `denom`. */
  readonly spendLimit: bigint;
  readonly denom: string;
  readonly expiration: Date;
}

/** Delegated settlement through authz: who may settle on tab-book from this signer's balance, and how far. */
export interface SettlementGrantTerms {
  readonly book: string;
  /** The budget in base units of `denom`: the most the delegate may spend in total. */
  readonly budget: bigint;
  readonly denom: string;
  readonly expiration: Date;
  /** A call count as well, or `null`. */
  readonly maxCalls: number | null;
  /** Only `settle_own` and `settle_batch_own`, which tab-book refuses for any tab but the granter's own. */
  readonly keys: readonly ("settle_own" | "settle_batch_own")[];
}

type OnHash = (hash: string) => void;

/** Signs one built message; one that could not be built never reaches the wallet. */
async function submit(wallet: SigningWallet, message: ChainResult<AnyMessage>, onHash: OnHash | undefined): Promise<Result<SentTx>> {
  if (!message.ok) return { ok: false, error: new MeError("bad_input", message.error.message, "Nothing was signed or sent. Fix the grant and try again.") };
  return wallet.submitMessages([message.value], { onHash });
}

/** Grants `grantee` a fee allowance limited to contract calls. */
export const grantFeeAllowance = (wallet: SigningWallet, grantee: string, terms: FeeGrantTerms, onHash?: OnHash): Promise<Result<SentTx>> =>
  submit(wallet, grantAllowanceMessage(meRegistry(), wallet.address, grantee, terms), onHash);

/** Ends the fee allowance `grantee` has from this wallet. */
export const revokeFeeAllowance = (wallet: SigningWallet, grantee: string, onHash?: OnHash): Promise<Result<SentTx>> =>
  submit(wallet, revokeAllowanceMessage(wallet.address, grantee), onHash);

/** `MsgGrant` of a contract execution authorization on tab-book. */
export const grantSettlement = (wallet: SigningWallet, grantee: string, terms: SettlementGrantTerms, onHash?: OnHash): Promise<Result<SentTx>> =>
  submit(
    wallet,
    settleGrantMessage(meRegistry(), wallet.address, grantee, {
      book: terms.book,
      maxFunds: [{ denom: terms.denom, amount: terms.budget }],
      expiration: terms.expiration,
      keys: terms.keys,
      ...(terms.maxCalls === null ? {} : { maxCalls: terms.maxCalls }),
    }),
    onHash,
  );

/** `MsgRevoke` of the settlement grant. */
export const revokeSettlement = (wallet: SigningWallet, grantee: string, onHash?: OnHash): Promise<Result<SentTx>> =>
  submit(wallet, revokeSettleGrantMessage(wallet.address, grantee), onHash);
