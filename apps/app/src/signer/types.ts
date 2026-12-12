/**
 * The signer adapter: one interface over every way a person or a key signs on
 * ME Network.
 *
 * - `mepass`: inside the ME Pass app, through its JSBridge (`sendAuthSign`).
 * - `mewallet`: the Meta Earth Wallet browser extension (`window.meWallet`).
 * - `keplr`: the Keplr browser wallet, set up for ME Network with the address
 *   style the person's ME Pass uses.
 * - `cosmjs`: an in-process key (agents, the keeper, tests); never offered in
 *   the browser.
 *
 * `supportsFeeGranter` says whether the signer lets Tab name a fee granter. The
 * extension drops every field but six before signing, and ME Pass chooses the
 * fee itself with no granter, so both say no; Keplr and cosmjs keys say yes.
 */

export type SignerKind = "mepass" | "mewallet" | "keplr" | "cosmjs";

export interface Coin {
  readonly denom: string;
  readonly amount: string;
}

export interface ExecuteOptions {
  readonly feeGranter?: string;
  readonly memo?: string;
  /**
   * Called as soon as the transaction hash is known, before the chain answers,
   * for signers that know it early (Keplr, cosmjs). The tracker starts
   * from it.
   */
  readonly onHash?: (hash: string) => void;
}

/** A fee allowance the signer grants another address (gas sponsorship). */
export interface FeeGrantTerms {
  /** Most the grantee may spend on fees, in base units of `denom`. */
  readonly spendLimit: bigint;
  readonly denom: string;
  readonly expiration: Date;
}

/** A settlement grant (delegated settlement through authz): who may settle on tab-book from this signer's balance, and how far. */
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

export interface TabSigner {
  readonly kind: SignerKind;
  address(): Promise<string>;
  /**
   * Signs and sends one `MsgExecuteContract`. Resolves with the hash once the
   * signer has one; rejects with a {@link SignerError}.
   */
  execute(contract: string, msg: object, funds: Coin[], opts?: ExecuteOptions): Promise<{ txHash: string }>;
  readonly supportsFeeGranter: boolean;
  /**
   * Grants `grantee` a fee allowance from this signer's address, limited to
   * contract calls. Present only where `supportsFeeGranter` is true, because
   * only those signers can send a message that is not a contract call.
   */
  grantFeeAllowance?(grantee: string, terms: FeeGrantTerms, opts?: Pick<ExecuteOptions, "onHash">): Promise<{ txHash: string }>;
  /**
   * Delegated settlement: `MsgGrant` of a contract execution authorization on
   * tab-book, and `MsgRevoke` of it. Present only on signers that can sign a
   * message that is not a contract call (Keplr, a local key). ME Pass and the
   * Meta Earth Wallet extension sign contract calls only.
   */
  grantSettlement?(grantee: string, terms: SettlementGrantTerms, opts?: Pick<ExecuteOptions, "onHash">): Promise<{ txHash: string }>;
  revokeSettlement?(grantee: string, opts?: Pick<ExecuteOptions, "onHash">): Promise<{ txHash: string }>;
  /** The address style the signer uses, when it can say. */
  readonly keyStyle?: "standard" | "evm" | undefined;
}

/** Why signing did not happen or did not succeed, in a form the screens can word. */
export type SignerErrorCode =
  | "rejected"
  | "timeout"
  | "unavailable"
  | "popup_blocked"
  | "wrong_address_style"
  | "wrong_network"
  | "account_not_found"
  | "insufficient_funds"
  | "fee_grant_unavailable"
  | "refused_by_chain"
  /** The wallet signed something other than the call Tab asked for; Tab did not send it. */
  | "not_what_was_asked"
  | "not_in_block"
  | "unknown_answer";

export class SignerError extends Error {
  readonly code: SignerErrorCode;
  /** What the person can do next, in one sentence. */
  readonly hint: string;
  /** The hash, when the transaction was sent before it failed. */
  readonly txHash: string | undefined;
  /** The raw answer, kept for the details disclosure. */
  readonly raw: string | undefined;

  constructor(code: SignerErrorCode, message: string, hint: string, extra: { txHash?: string | undefined; raw?: string | undefined } = {}) {
    super(message);
    this.name = "SignerError";
    this.code = code;
    this.hint = hint;
    this.txHash = extra.txHash;
    this.raw = extra.raw;
  }
}

export const isSignerError = (value: unknown): value is SignerError => value instanceof SignerError;

/** Words for a signer kind. */
export const SIGNER_NAMES: Readonly<Record<SignerKind, string>> = {
  mepass: "ME Pass",
  mewallet: "Meta Earth Wallet extension",
  keplr: "Keplr",
  cosmjs: "Local key",
};
