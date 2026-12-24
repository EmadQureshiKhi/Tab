/**
 * One interface over every way to sign on ME Network, and what each way can
 * and cannot do, as data.
 */

import { isMeAddress } from "@tabai/shared";
import { normaliseFunds } from "@tabai/chain/light";

import { fail, ok, type Result } from "./error.js";
import type { NetworkName } from "./network.js";
import type { TxInBlock } from "./tx.js";

/** A wallet a person signs with in a page. */
export type WalletKind = "mepass" | "mewallet" | "keplr";

/**
 * Which address a key has. The same key has two on ME: ME Pass since 4.6 shows
 * the EVM-style one, older wallets and Cosmos tools the standard one.
 */
export type KeyStyle = "standard" | "evm";

export interface Coin {
  /** `umec` (8 decimals) or `uusdt` (6 decimals). */
  readonly denom: string;
  /** A whole number of base units. */
  readonly amount: string | bigint;
}

/** What a wallet can do. What it cannot is refused with `unsupported`, never dropped in silence. */
export interface WalletSupport {
  readonly name: string;
  /** The networks it signs for. */
  readonly networks: readonly NetworkName[];
  /** The wallet decides the network by its own setting, and shares it with no page. */
  readonly choosesNetwork: boolean;
  /** Whether a page has a say in the network fee: who pays it, and the most it may be. */
  readonly feeGranter: boolean;
  readonly memo: boolean;
  /** Whether it signs messages other than a contract call. */
  readonly anyMessage: boolean;
}

export const WALLETS: Readonly<Record<WalletKind | "key", WalletSupport>> = {
  mepass: { name: "ME Pass", networks: ["mainnet"], choosesNetwork: true, feeGranter: false, memo: false, anyMessage: false },
  mewallet: { name: "Meta Earth Wallet extension", networks: ["mainnet", "testnet"], choosesNetwork: true, feeGranter: false, memo: true, anyMessage: false },
  keplr: { name: "Keplr", networks: ["mainnet", "testnet"], choosesNetwork: false, feeGranter: true, memo: true, anyMessage: true },
  key: { name: "Local key", networks: ["mainnet", "testnet"], choosesNetwork: false, feeGranter: true, memo: true, anyMessage: true },
};

export interface ExecuteOptions {
  readonly memo?: string | undefined;
  /** An address that pays the network fee, by a fee allowance it granted before. */
  readonly feeGranter?: string | undefined;
  /**
   * The most this call may pay as its network fee, in `umec`. Default 1,000,000
   * (0.01 MEC), about a hundred times what a contract call costs. The fee
   * follows from what the node says, so without a ceiling a node could take
   * everything the address holds.
   */
  readonly maxFee?: bigint | undefined;
  /**
   * Called with the hash as soon as it is known, so an app can keep it.
   *
   * With Keplr, a key, and a transaction ME Pass signed, that is before anything
   * is sent: it is waited for, and when it throws nothing is sent
   * (`not_recorded`). A key that has to sign again, because another transaction
   * of its own came first, calls it again, and the last hash is the one that was
   * sent. A wallet that sends by itself, as the extension does, gives the hash
   * afterwards, so there a throw changes nothing.
   */
  readonly onHash?: ((hash: string) => void | Promise<void>) | undefined;
}

/** A transaction the network was given. Whether it lands is a question for its hash. */
export interface SentTx {
  readonly hash: string;
}

export interface MeWallet {
  readonly kind: WalletKind | "key";
  /** The wallet's name, for a button or a sentence. */
  readonly name: string;
  readonly address: string;
  readonly network: NetworkName;
  /** The style of `address`, or `undefined` when the wallet does not say. */
  readonly keyStyle: KeyStyle | undefined;
  readonly supports: WalletSupport;
  /** Signs one contract call, sends it, and waits until it is in a block. */
  execute(contract: string, msg: object, funds?: readonly Coin[], options?: ExecuteOptions): Promise<Result<TxInBlock>>;
  /** Signs one contract call and sends it. Follow the hash with `waitForTx` or `followTx`. */
  submit(contract: string, msg: object, funds?: readonly Coin[], options?: ExecuteOptions): Promise<Result<SentTx>>;
}

/** A message as cosmjs writes it: a type URL and the value of that type. */
export interface AnyMessage {
  readonly typeUrl: string;
  readonly value: unknown;
}

/** A wallet that signs any message, not only contract calls: Keplr, or a key of your own. */
export interface SigningWallet extends MeWallet {
  /** Signs `messages` as one transaction and sends it. */
  submitMessages(messages: readonly AnyMessage[], options?: ExecuteOptions): Promise<Result<SentTx>>;
}

export const signsAnyMessage = (wallet: MeWallet): wallet is SigningWallet => wallet.supports.anyMessage;

/** One contract call, checked before any wallet is asked to sign it. */
export interface CheckedCall {
  readonly contract: string;
  readonly msg: object;
  /** Sorted by denom, each amount a plain whole number. */
  readonly funds: readonly { readonly denom: string; readonly amount: string }[];
}

/** Refuses a call that cannot be right, or that asks `supports` for something the wallet would drop. */
export function checkCall(supports: WalletSupport, contract: string, msg: object, funds: readonly Coin[], options: ExecuteOptions): Result<CheckedCall> {
  const bad = (message: string) => fail("bad_input", message, "Nothing was signed or sent. Fix the call and try again.");
  if (!isMeAddress(contract)) return bad(`${JSON.stringify(contract)} is not a contract address.`);
  try {
    if (msg === null || typeof msg !== "object" || JSON.stringify(msg) === undefined) return bad("The message is not a JSON object.");
  } catch (error) {
    return bad(`The message cannot be written as JSON: ${error instanceof Error ? error.message : String(error)}. Write whole numbers as strings.`);
  }
  const checked = normaliseFunds(funds);
  if (!checked.ok) return bad(`The funds are not right: ${checked.error.message}.`);
  if (options.feeGranter !== undefined && !supports.feeGranter) {
    return fail("unsupported", `${supports.name} chooses the fee itself and cannot name another payer.`, "Leave the fee payer out: the person pays the network fee.");
  }
  if (options.maxFee !== undefined && !supports.feeGranter) {
    return fail("unsupported", `${supports.name} chooses the fee itself and takes no ceiling for it.`, "Leave the ceiling out: the wallet shows the fee before the person approves.");
  }
  if (options.memo !== undefined && options.memo !== "" && !supports.memo) {
    return fail("unsupported", `${supports.name} takes no memo.`, "Leave the memo out.");
  }
  return ok({ contract, msg, funds: checked.value });
}
