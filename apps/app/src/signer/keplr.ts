/**
 * Keplr, set up for ME Network.
 *
 * Every ME wallet derives its key at m/44'/118'/0'/0/i. Older ME Pass wallets
 * show the standard address of that key; newer ones (since ME Pass 4.6) show
 * the EVM-style address of the same key. Keplr keeps one setup per chain id,
 * and `eth-address-gen` switches the address of every account in the
 * wallet, so the person picks once which style their ME Pass uses and the app
 * suggests the chain with or without `eth-address-gen` and `eth-key-sign`.
 *
 * A wallet that already holds a setup for the chain id keeps it and ignores a
 * new suggestion, so the style actually in use is read back from
 * `getKey().algo` and a mismatch is reported to the person rather than hidden.
 *
 * Signing goes through `@tabai/chain`'s `MeSigningClient` over `walletSigner`,
 * which writes the public key type ME accepts for both styles (cosmjs's own
 * signing client writes a type ME refuses for EVM-style keys). The wallet is
 * told to keep the fee Tab sets, so a fee granter survives signing.
 *
 * Keplr has signed Tab transactions on testnet with this code
 * (deploy/records/testnet-keplr.json).
 */

import {
  CHAIN_ERROR,
  chainConfig,
  grantAllowanceMessage,
  revokeSettleGrantMessage,
  settleGrantMessage,
  keyKindOfAccount,
  MeChainClient,
  MeSigningClient,
  walletSigner,
  type MeTxSigner,
} from "@tabai/chain";
import { MEC, type TabError } from "@tabai/shared";

import type { BrowserEndpoints } from "../config/endpoints";
import { SignerError, type Coin, type ExecuteOptions, type FeeGrantTerms, type SettlementGrantTerms, type TabSigner } from "./types";

export type AddressStyle = "standard" | "evm";

export interface WalletKey {
  readonly name?: string;
  readonly algo: string;
  readonly bech32Address: string;
  readonly pubKey: Uint8Array;
  readonly isNanoLedger?: boolean;
}

/** The part of the Keplr API Tab uses. */
export interface KeplrLike {
  experimentalSuggestChain(info: unknown): Promise<unknown>;
  enable(chainId: string): Promise<unknown>;
  getKey(chainId: string): Promise<WalletKey>;
  getOfflineSigner(chainId: string): unknown;
  defaultOptions?: unknown;
}

/** The chain setup Tab suggests for one network and address style. */
export function suggestChainInfo(endpoints: BrowserEndpoints, style: AddressStyle) {
  const mec = { coinDenom: MEC.symbol, coinMinimalDenom: MEC.denom, coinDecimals: MEC.decimals };
  return {
    chainId: endpoints.network.chainId,
    chainName: endpoints.network.name,
    rpc: endpoints.rpcUrl,
    rest: endpoints.restUrl,
    bip44: { coinType: 118 },
    bech32Config: {
      bech32PrefixAccAddr: "me",
      bech32PrefixAccPub: "mepub",
      bech32PrefixValAddr: "mevaloper",
      bech32PrefixValPub: "mevaloperpub",
      bech32PrefixConsAddr: "mevalcons",
      bech32PrefixConsPub: "mevalconspub",
    },
    currencies: [mec],
    feeCurrencies: [{ ...mec, gasPriceStep: { low: 0.02, average: 0.025, high: 0.03 } }],
    stakeCurrency: mec,
    features: style === "evm" ? ["cosmwasm", "eth-address-gen", "eth-key-sign"] : ["cosmwasm"],
  };
}

/** The address style a wallet key reports, or `undefined` for a key type ME does not use. */
export function styleOfKey(key: Pick<WalletKey, "algo">): AddressStyle | undefined {
  const kind = keyKindOfAccount({ algo: key.algo as "secp256k1" });
  return kind === undefined ? undefined : kind === "ethsecp256k1" ? "evm" : "standard";
}

/** A signer error for a failed pipeline step, worded for a person. */
export function signerErrorOf(error: TabError, walletName: string): SignerError {
  const hash = typeof error.details?.["txHash"] === "string" ? error.details["txHash"] : undefined;
  const raw = error.message.slice(0, 1000);
  switch (error.code) {
    case CHAIN_ERROR.signerFailed:
      if (/reject|denied|cancel/i.test(error.message)) {
        return new SignerError("rejected", `You declined in ${walletName}.`, "Nothing was sent. You can sign again when ready.", { raw });
      }
      return new SignerError("unavailable", `${walletName} did not sign.`, `Unlock ${walletName} and try again.`, { raw });
    case CHAIN_ERROR.accountNotFound:
      return new SignerError("account_not_found", "This address has no account on the network yet.", "Send it a little MEC first: an address exists on chain only once it has received funds.", { raw });
    case CHAIN_ERROR.insufficientFunds:
      return new SignerError("insufficient_funds", "This address does not hold enough to pay for this.", "Add MEC to this address, or attach less, then try again.", { raw, txHash: hash });
    case CHAIN_ERROR.feeGrantExhausted:
    case CHAIN_ERROR.feeGrantUnavailable:
      return new SignerError("fee_grant_unavailable", "Gas sponsorship is used up or not in place for this address.", "Sign again paying the fee yourself, or ask the sponsor to top it up.", { raw, txHash: hash });
    case CHAIN_ERROR.txTimeout:
      return new SignerError("not_in_block", "The transaction was sent but has not appeared in a block yet.", "Keep this page open: Tab keeps looking it up by its hash. Do not send it again.", { raw, txHash: hash });
    case CHAIN_ERROR.signatureRejected:
      return new SignerError("wrong_address_style", "The network refused the signature or its key type.", `Check that ${walletName} uses the address style your ME Pass shows, then connect again.`, { raw, txHash: hash });
    case CHAIN_ERROR.invalidInput:
      if (/address style|whose address is/.test(error.message)) {
        return new SignerError("wrong_address_style", error.message, `Remove ME Network from ${walletName}'s chain list and connect again with the other address style.`, { raw });
      }
      return new SignerError("refused_by_chain", error.message, "Check the details and try again.", { raw });
    default: {
      const contract = error.details?.["contractMessage"];
      const reason = typeof contract === "string" ? contract : error.message;
      const cost = hash === undefined ? "Nothing was sent, so nothing changed on chain." : "Nothing changed on chain except the fee.";
      return new SignerError("refused_by_chain", `The network refused it: ${reason}`, `${cost} Read the reason, fix it, then try again.`, { raw, txHash: hash });
    }
  }
}

export interface WalletConnection {
  readonly signer: TabSigner;
  readonly address: string;
  readonly requestedStyle: AddressStyle;
  /** The style the wallet actually uses for this chain id. */
  readonly actualStyle: AddressStyle;
  readonly walletKeyName: string | undefined;
}

export interface ConnectDeps {
  /** Connects the read client; replaced in tests. */
  readonly connectChain?: (endpoints: BrowserEndpoints) => Promise<MeChainClient>;
}

async function defaultConnectChain(endpoints: BrowserEndpoints): Promise<MeChainClient> {
  const config = chainConfig(endpoints.network, { rpcUrl: endpoints.rpcUrl, restUrl: endpoints.restUrl });
  if (!config.ok) throw new SignerError("unavailable", config.error.message, "Reload the page and try again.");
  const client = await MeChainClient.connect(config.value);
  if (!client.ok) throw new SignerError("unavailable", `The network could not be reached: ${client.error.message}`, "Check your connection and try again in a moment.");
  return client.value;
}

/** A `TabSigner` over a signing client (Keplr or an in-process key). */
export function pipelineSigner(kind: "keplr" | "cosmjs", signing: MeSigningClient, walletName: string, style: AddressStyle | undefined): TabSigner {
  const address = signing.address;
  return {
    kind,
    supportsFeeGranter: true,
    keyStyle: style,
    address: async () => address,
    async execute(contract: string, msg: object, funds: Coin[], opts?: ExecuteOptions) {
      const outcome = await signing.executeContract(contract, msg, funds, {
        ...(opts?.memo === undefined ? {} : { memo: opts.memo }),
        feeGranter: opts?.feeGranter ?? null,
        ...(opts?.onHash === undefined ? {} : { onHash: opts.onHash }),
      });
      if (!outcome.ok) throw signerErrorOf(outcome.error, walletName);
      return { txHash: outcome.value.hash };
    },
    async grantFeeAllowance(grantee: string, terms: FeeGrantTerms, opts?: Pick<ExecuteOptions, "onHash">) {
      const message = grantAllowanceMessage(signing.registry, address, grantee, {
        spendLimit: terms.spendLimit,
        denom: terms.denom,
        expiration: terms.expiration,
      });
      if (!message.ok) throw signerErrorOf(message.error, walletName);
      const outcome = await signing.send([message.value], { feeGranter: null, ...(opts?.onHash === undefined ? {} : { onHash: opts.onHash }) });
      if (!outcome.ok) throw signerErrorOf(outcome.error, walletName);
      return { txHash: outcome.value.hash };
    },
    async grantSettlement(grantee: string, terms: SettlementGrantTerms, opts?: Pick<ExecuteOptions, "onHash">) {
      const message = settleGrantMessage(signing.registry, address, grantee, {
        book: terms.book,
        maxFunds: [{ denom: terms.denom, amount: terms.budget }],
        expiration: terms.expiration,
        keys: terms.keys,
        ...(terms.maxCalls === null ? {} : { maxCalls: terms.maxCalls }),
      });
      if (!message.ok) throw signerErrorOf(message.error, walletName);
      const outcome = await signing.send([message.value], { feeGranter: null, ...(opts?.onHash === undefined ? {} : { onHash: opts.onHash }) });
      if (!outcome.ok) throw signerErrorOf(outcome.error, walletName);
      return { txHash: outcome.value.hash };
    },
    async revokeSettlement(grantee: string, opts?: Pick<ExecuteOptions, "onHash">) {
      const message = revokeSettleGrantMessage(address, grantee);
      if (!message.ok) throw signerErrorOf(message.error, walletName);
      const outcome = await signing.send([message.value], { feeGranter: null, ...(opts?.onHash === undefined ? {} : { onHash: opts.onHash }) });
      if (!outcome.ok) throw signerErrorOf(outcome.error, walletName);
      return { txHash: outcome.value.hash };
    },
  };
}

type OfflineSigner = Parameters<typeof walletSigner>[0];

/**
 * The wallet's offline signer, with the key type of `key`'s account taken from
 * `getKey`. Keplr's offline signer lists every account as "secp256k1", even
 * on a chain set up with `eth-key-sign` where `getKey` says "ethsecp256k1"
 * (seen in Keplr 0.13.53), so its account list alone would make an EVM-style
 * key look like a standard one. `walletSigner` still checks that the address
 * follows from the public key for the type used.
 */
export function withKeyAlgo(offline: OfflineSigner, key: Pick<WalletKey, "algo" | "bech32Address">): OfflineSigner {
  return {
    getAccounts: async () => (await offline.getAccounts()).map((account) => (account.address === key.bech32Address ? { ...account, algo: key.algo as typeof account.algo } : account)),
    signDirect: (signerAddress, signDoc) => offline.signDirect(signerAddress, signDoc),
  };
}

/**
 * Suggests the chain, enables it, reads the key back and builds the signer.
 * Never throws anything but a `SignerError`.
 */
export async function connectKeplr(
  wallet: KeplrLike,
  endpoints: BrowserEndpoints,
  style: AddressStyle,
  deps: ConnectDeps = {},
): Promise<WalletConnection> {
  const name = "Keplr";
  const chainId = endpoints.network.chainId;
  try {
    await wallet.experimentalSuggestChain(suggestChainInfo(endpoints, style));
    await wallet.enable(chainId);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/reject|denied|cancel/i.test(text)) throw new SignerError("rejected", `You declined in ${name}.`, `Press Connect again and approve ${endpoints.network.name} in ${name}.`, { raw: text });
    throw new SignerError("unavailable", `${name} could not add ${endpoints.network.name}: ${text}`, `Unlock ${name} and try again.`, { raw: text });
  }
  let key: WalletKey;
  try {
    key = await wallet.getKey(chainId);
  } catch (error) {
    throw new SignerError("unavailable", `${name} did not share an account: ${error instanceof Error ? error.message : String(error)}`, `Unlock ${name} and try again.`);
  }
  const actual = styleOfKey(key);
  if (actual === undefined) {
    throw new SignerError("wrong_address_style", `${name} uses a key type (${key.algo}) that ME Network does not use.`, `Remove ${endpoints.network.name} from ${name}'s chain list and connect again.`);
  }
  // Keep the fee Tab sets (and with it any fee granter) and the memo.
  try {
    wallet.defaultOptions = { sign: { preferNoSetFee: true, preferNoSetMemo: true } };
  } catch {
    // A wallet that does not take options still signs; the pipeline checks the result.
  }
  const offline = withKeyAlgo(wallet.getOfflineSigner(chainId) as OfflineSigner, key);
  const signerResult = await walletSigner(offline, key.bech32Address);
  if (!signerResult.ok) throw signerErrorOf(signerResult.error, name);
  const chain = await (deps.connectChain ?? defaultConnectChain)(endpoints);
  const signing = new MeSigningClient(chain, signerResult.value);
  return {
    signer: pipelineSigner("keplr", signing, name, actual),
    address: key.bech32Address,
    requestedStyle: style,
    actualStyle: actual,
    walletKeyName: key.name,
  };
}

/** A `TabSigner` over an in-process key (agents, the keeper, tests). Never offered in the browser. */
export function cosmjsSigner(chain: MeChainClient, key: MeTxSigner): TabSigner {
  return pipelineSigner("cosmjs", new MeSigningClient(chain, key), "the local key", key.kind === "ethsecp256k1" ? "evm" : "standard");
}
