/**
 * Fees: the node's live minimum gas price, a gas adjustment, and the chain's
 * fee floor.
 *
 * ME's ante handler refuses any Cosmos transaction paying less than 10,000 umec
 * (0.0001 MEC), whatever its gas, and the nodes publish a minimum gas price
 * (0.02 umec today). A fee is therefore `max(ceil(gasLimit * price), floor)`,
 * where `gasLimit = ceil(simulated gas * adjustment)`. All arithmetic is
 * integer; the price is kept as an exact fraction.
 */

import type { StdFee } from "@cosmjs/amino";
import { ok, type MeNetwork, type Result } from "@tabai/shared";

import { invalidInput } from "../errors.js";

/** A gas price as an exact fraction of the fee denom per unit of gas. */
export interface GasPrice {
  readonly numerator: bigint;
  readonly denominator: bigint;
  readonly denom: string;
  /** Where the price came from: the node's live config, or the network constant after the live read failed. */
  readonly source: "live" | "published";
}

/** The default gas adjustment: 30 percent over the simulated gas. */
export const DEFAULT_GAS_ADJUSTMENT_PERCENT = 130;

/** Largest gas limit a fee is built for; far above any block's gas, and a safe integer. */
/** More gas than any ME block carries; a fee asking for more is a mistake, not a transaction. */
export const MAX_GAS = 1_000_000_000n;

/**
 * Parses a gas price such as `0.020000000000000000umec` (the node config form)
 * or `0.02` with an explicit denom.
 */
export function parseGasPrice(text: string, fallbackDenom?: string, source: GasPrice["source"] = "live"): Result<GasPrice> {
  const match = /^([0-9]+)(?:\.([0-9]+))?([a-zA-Z][a-zA-Z0-9/:._-]*)?$/.exec(text.trim());
  if (match === null || match[1] === undefined) return invalidInput(`unreadable gas price ${JSON.stringify(text)}`);
  const denom = match[3] ?? fallbackDenom;
  if (denom === undefined) return invalidInput(`gas price ${JSON.stringify(text)} names no denom`);
  const decimals = match[2] ?? "";
  const numerator = BigInt(match[1] + decimals);
  const denominator = 10n ** BigInt(decimals.length);
  if (numerator === 0n) return invalidInput("a gas price of zero would let the fee fall to the floor alone; refusing it as unreadable");
  return ok({ numerator, denominator, denom, source });
}

/** The network's published minimum gas price, for when the live read fails. */
export function publishedGasPrice(network: MeNetwork): GasPrice {
  const parsed = parseGasPrice(network.minGasPrice, network.feeDenom, "published");
  if (!parsed.ok) throw new Error(`the published gas price of ${network.chainId} is unreadable`);
  return parsed.value;
}

/** What a fee is computed from. */
export interface FeeInput {
  /** Gas the simulation used. */
  readonly gasUsed: number | bigint;
  readonly price: GasPrice;
  /** The smallest fee the chain accepts, in base units of the fee denom. */
  readonly floor: bigint;
  /** Percent of the simulated gas to allow, at least 100. Default 130. */
  readonly gasAdjustmentPercent?: number;
  /** The account whose fee allowance pays, when the fee is sponsored. */
  readonly granter?: string | undefined;
}

/** A fee with its parts kept as integers. */
export interface MeFee {
  readonly gasLimit: bigint;
  readonly amount: bigint;
  readonly denom: string;
  readonly granter?: string;
  /** The cosmjs form, for signers and clients that want it. */
  readonly std: StdFee;
}

/** `max(ceil(ceil(gasUsed * adjustment) * price), floor)`. */
export function feeFor(input: FeeInput): Result<MeFee> {
  if (typeof input.gasUsed === "number" && !Number.isInteger(input.gasUsed)) {
    return invalidInput("simulated gas must be a whole number");
  }
  const used = BigInt(input.gasUsed);
  if (used < 0n) return invalidInput("simulated gas cannot be negative");
  const percent = input.gasAdjustmentPercent ?? DEFAULT_GAS_ADJUSTMENT_PERCENT;
  if (!Number.isInteger(percent) || percent < 100 || percent > 1_000) {
    return invalidInput("the gas adjustment must be a whole percentage from 100 to 1000");
  }
  if (input.floor < 0n) return invalidInput("the fee floor cannot be negative");
  const gasLimit = (used * BigInt(percent) + 99n) / 100n;
  if (gasLimit > MAX_GAS) return invalidInput(`a gas limit of ${gasLimit} is beyond any block`);
  const byPrice = (gasLimit * input.price.numerator + input.price.denominator - 1n) / input.price.denominator;
  const amount = byPrice > input.floor ? byPrice : input.floor;
  const granter = input.granter?.trim();
  const std: StdFee = {
    amount: [{ denom: input.price.denom, amount: amount.toString(10) }],
    gas: gasLimit.toString(10),
    ...(granter ? { granter } : {}),
  };
  return ok({ gasLimit, amount, denom: input.price.denom, ...(granter ? { granter } : {}), std });
}
