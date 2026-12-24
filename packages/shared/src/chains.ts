/**
 * ME Network constants: the two networks Tab targets and the bank denoms it
 * settles in.
 *
 * Every value here is a published fact about ME Network, checked against the
 * live endpoints, rather than a Tab deployment output. Addresses of Tab's own
 * contracts are deployment output and never live in this file.
 *
 * Mainnet RPC and REST are plain HTTP on a bare IP, so a browser served over
 * HTTPS reaches them through a proxy; the URLs here are the upstreams.
 */

import { ME_BECH32_PREFIX, type Denom } from "./ids.js";

/** A bank denom Tab settles in. Amounts everywhere are integer base units. */
export interface MeAsset {
  /** The display symbol, for example `MEC`. */
  readonly symbol: string;
  /** The base denom amounts are counted in, for example `umec`. */
  readonly denom: Denom;
  /** Decimals between the base denom and the display unit. */
  readonly decimals: number;
}

/** MEC, the native coin: base denom `umec`, 8 decimals, so 1 MEC is 100,000,000 umec. */
export const MEC = { symbol: "MEC", denom: "umec", decimals: 8 } as const satisfies MeAsset;

/** USDT on ME Network: base denom `uusdt`, 6 decimals. Mainnet only; testnet has no stablecoin. */
export const USDT = { symbol: "USDT", denom: "uusdt", decimals: 6 } as const satisfies MeAsset;

/** A ME Network a Tab deployment can target. */
export interface MeNetwork {
  readonly key: "testnet" | "mainnet";
  readonly name: string;
  /** The Cosmos chain id. */
  readonly chainId: string;
  /** The x402 network id for this chain, `cosmos:<chainId>`. */
  readonly x402Network: `cosmos:${string}`;
  /** CometBFT RPC. */
  readonly rpcUrl: string;
  /** Cosmos REST (LCD). */
  readonly restUrl: string;
  /** Block explorer home. */
  readonly explorerUrl: string;
  readonly bech32Prefix: typeof ME_BECH32_PREFIX;
  /** The SLIP-44 coin type wallets derive keys under. */
  readonly coinType: 118;
  /** The denom fees are paid in. */
  readonly feeDenom: typeof MEC.denom;
  /** The minimum gas price the nodes accept, in `feeDenom` per unit of gas, as a decimal string. */
  readonly minGasPrice: string;
  /** The smallest fee a transaction may carry, in base units of `feeDenom`. */
  readonly minFee: bigint;
  /** The denoms Tab settles in on this network. */
  readonly assets: readonly MeAsset[];
}

export const ME_TESTNET = {
  key: "testnet",
  name: "ME Network Testnet",
  chainId: "mechain_400-1",
  x402Network: "cosmos:mechain_400-1",
  rpcUrl: "https://beta-hub-26657.explorer-testnet.me",
  restUrl: "https://beta-hub-1317.explorer-testnet.me",
  explorerUrl: "https://www.explorer-testnet.me",
  bech32Prefix: ME_BECH32_PREFIX,
  coinType: 118,
  feeDenom: MEC.denom,
  minGasPrice: "0.02",
  minFee: 10_000n,
  assets: [MEC],
} as const satisfies MeNetwork;

export const ME_MAINNET = {
  key: "mainnet",
  name: "ME Network Mainnet",
  chainId: "me-chain",
  x402Network: "cosmos:me-chain",
  rpcUrl: "http://118.175.0.247:16657",
  restUrl: "http://118.175.0.247:11317",
  explorerUrl: "https://explorer.mec.me",
  bech32Prefix: ME_BECH32_PREFIX,
  coinType: 118,
  feeDenom: MEC.denom,
  minGasPrice: "0.02",
  minFee: 10_000n,
  assets: [MEC, USDT],
} as const satisfies MeNetwork;

/** Both networks, keyed by chain id. */
export const ME_NETWORKS = {
  [ME_TESTNET.chainId]: ME_TESTNET,
  [ME_MAINNET.chainId]: ME_MAINNET,
} as const;

export type MeChainId = keyof typeof ME_NETWORKS;

export function isMeChainId(value: unknown): value is MeChainId {
  return value === ME_TESTNET.chainId || value === ME_MAINNET.chainId;
}

/** The network for a chain id, or `undefined` for a chain Tab does not target. */
export function networkFor(chainId: string): MeNetwork | undefined {
  return isMeChainId(chainId) ? ME_NETWORKS[chainId] : undefined;
}

/** The network for an x402 network id such as `cosmos:me-chain`, or `undefined`. */
export function networkForX402(network: string): MeNetwork | undefined {
  const match = /^cosmos:(.+)$/.exec(network.trim());
  return match?.[1] === undefined ? undefined : networkFor(match[1]);
}

/** The asset a network settles in under `denom`, or `undefined` where that denom is not accepted. */
export function assetFor(network: MeNetwork, denom: string): MeAsset | undefined {
  return network.assets.find((asset) => asset.denom === denom);
}

/** Formats an amount in base units at the given decimals for display, without floating point. */
export function formatBaseUnits(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const fraction = (abs % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Parses a non-negative decimal display amount (`"0.05"`) into base units at the
 * given decimals, or returns `undefined` for anything else, including more
 * fractional digits than the asset has.
 */
export function parseDisplayAmount(value: string, decimals: number): bigint | undefined {
  const match = /^([0-9]+)(?:\.([0-9]+))?$/.exec(value.trim());
  if (match === null || match[1] === undefined) return undefined;
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) return undefined;
  return BigInt(match[1]) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/** The header that asks a node's REST API for the state at the end of a past block. */
export const HEIGHT_HEADER = "x-cosmos-block-height";
