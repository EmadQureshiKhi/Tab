/**
 * Keplr, set up for ME Network.
 *
 * Every ME wallet derives its key at m/44'/118'/0'/0/i. Older ME Pass wallets
 * show the standard address of that key; newer ones (since ME Pass 4.6) show
 * the EVM-style address of the same key. Keplr keeps one setup per chain id,
 * and `eth-address-gen` switches the address of every account in the wallet, so
 * the person picks once which style their ME Pass uses and the chain is
 * suggested with or without `eth-address-gen` and `eth-key-sign`.
 *
 * A Keplr that already holds a setup for the chain id keeps it and ignores a
 * new suggestion, so the style actually in use is read back from
 * `getKey().algo`: compare the wallet's `keyStyle` with the one asked for, and
 * tell the person when they differ.
 */

import { chainConfig, keyKindOfAccount, type MeChainConfig } from "@tabai/chain/light";
import { MeChainClient, MeSigningClient, walletSigner } from "@tabai/chain/signing";
import { MEC } from "@tabai/shared";

import { fail, ok, saysDeclined, thrownText, type Result } from "./error.js";
import { resolveNetwork } from "./network.js";
import { pipelineError, signingWallet } from "./pipeline.js";
import type { LandOptions } from "./tx.js";
import { WALLETS, type KeyStyle, type SigningWallet } from "./wallet.js";

export interface KeplrKey {
  readonly name?: string;
  readonly algo: string;
  readonly bech32Address: string;
  readonly pubKey: Uint8Array;
}

/** The part of the Keplr API this package uses. */
export interface KeplrApi {
  experimentalSuggestChain(info: unknown): Promise<unknown>;
  enable(chainId: string): Promise<unknown>;
  getKey(chainId: string): Promise<KeplrKey>;
  getOfflineSigner(chainId: string): unknown;
  defaultOptions?: unknown;
}

export interface KeplrOptions extends LandOptions {
  /** The address style the person's ME Pass shows. Default `evm`, which ME Pass gives every new wallet since 4.6. */
  readonly keyStyle?: KeyStyle | undefined;
}

/** The chain setup to suggest for one network and address style. */
export function suggestedChain(config: MeChainConfig, style: KeyStyle) {
  const mec = { coinDenom: MEC.symbol, coinMinimalDenom: MEC.denom, coinDecimals: MEC.decimals };
  return {
    chainId: config.network.chainId,
    chainName: config.network.name,
    rpc: config.rpcUrl,
    rest: config.restUrl,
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
export function styleOfKey(key: Pick<KeplrKey, "algo">): KeyStyle | undefined {
  const kind = keyKindOfAccount(key);
  return kind === undefined ? undefined : kind === "ethsecp256k1" ? "evm" : "standard";
}

type OfflineSigner = Parameters<typeof walletSigner>[0];

/**
 * The wallet's offline signer, with the key type of `key`'s account taken from
 * `getKey`. Keplr's offline signer lists every account as "secp256k1", even on
 * a chain set up with `eth-key-sign` where `getKey` says "ethsecp256k1" (seen
 * in Keplr 0.13.53), so its account list alone would make an EVM-style key look
 * like a standard one. `walletSigner` still checks that the address follows
 * from the public key for the type used.
 */
export function withKeyAlgo(offline: OfflineSigner, key: Pick<KeplrKey, "algo" | "bech32Address">): OfflineSigner {
  return {
    getAccounts: async () => (await offline.getAccounts()).map((account) => (account.address === key.bech32Address ? { ...account, algo: key.algo as typeof account.algo } : account)),
    signDirect: (signerAddress, signDoc) => offline.signDirect(signerAddress, signDoc),
  };
}

/** Opens the read client a signing client works over. */
export async function openChain(config: MeChainConfig): Promise<Result<MeChainClient>> {
  const client = await MeChainClient.connect(config);
  return client.ok ? ok(client.value) : fail("node_unreachable", "The network could not be reached.", "Check your connection and try again in a moment.", { raw: client.error.message });
}

/** Suggests the chain, enables it, reads the key back and builds the wallet. */
export async function connectKeplr(keplr: KeplrApi, options: KeplrOptions, open: typeof openChain = openChain): Promise<Result<SigningWallet>> {
  const config = resolveNetwork(options, ["rpcUrl", "restUrl"]);
  if (!config.ok) return config;
  const { chainId, name: chainName } = config.value.network;
  const name = WALLETS.keplr.name;
  try {
    await keplr.experimentalSuggestChain(suggestedChain(config.value, options.keyStyle ?? "evm"));
    await keplr.enable(chainId);
  } catch (error) {
    const raw = thrownText(error);
    if (saysDeclined(raw)) return fail("rejected", `You declined in ${name}.`, `Press Connect again and approve ${chainName} in ${name}.`, { raw });
    return fail("unavailable", `${name} could not add ${chainName}: ${raw}`, `Unlock ${name} and try again.`, { raw });
  }
  let key: KeplrKey;
  try {
    key = await keplr.getKey(chainId);
  } catch (error) {
    return fail("unavailable", `${name} did not share an account: ${thrownText(error)}`, `Unlock ${name} and try again.`);
  }
  const style = styleOfKey(key);
  if (style === undefined) {
    return fail("wrong_address_style", `${name} uses a key type (${key.algo}) that ME Network does not use.`, `Remove ${chainName} from ${name}'s chain list and connect again.`);
  }
  // Keep the fee set here (and with it any fee granter) and the memo.
  try {
    keplr.defaultOptions = { sign: { preferNoSetFee: true, preferNoSetMemo: true } };
  } catch {
    // A wallet that takes no options still signs; the pipeline checks what it signed.
  }
  const signer = await walletSigner(withKeyAlgo(keplr.getOfflineSigner(chainId) as OfflineSigner, key), key.bech32Address);
  if (!signer.ok) return { ok: false, error: pipelineError(signer.error, name) };
  const chain = await open(config.value);
  return chain.ok ? ok(signingWallet("keplr", new MeSigningClient(chain.value, signer.value), style, options)) : chain;
}
