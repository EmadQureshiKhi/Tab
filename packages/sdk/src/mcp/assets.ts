/**
 * Denoms at the MCP boundary.
 *
 * A denom is named to a model as `<chainId>:<denom>`, the same shape the
 * `Tab-Charge-Asset` header carries, so the string a tool result shows is the
 * string a tool argument accepts. The chain id travels with the denom because
 * the SDK can be pointed at ME Network testnet or mainnet and a bare denom is
 * ambiguous between the two.
 *
 * MEC and USDT are known by symbol and decimals from `@tabai/shared`. Any other
 * denom is still a valid bank denom, it is just one this SDK has no facts about,
 * and the tool results say so rather than guessing.
 */
import type { Result } from "@tabai/shared";
import { ME_NETWORKS, assetFor, isDenom, isMeChainId, networkFor, ok } from "@tabai/shared";
import { validationError } from "../errors.js";
import type { AssetRef } from "../payments/strategy.js";

export type AssetString = string;

export interface AssetFacts {
  readonly chainId: string;
  readonly denom: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
  /** True when Tab settles in this denom on that network. */
  readonly known: boolean;
}

export const formatAsset = (chainId: string, denom: string): AssetString => `${chainId}:${denom}`;

export const assetStringOf = (asset: AssetRef): AssetString => formatAsset(asset.chainId, asset.denom);

/** The chain ids this SDK knows how to describe. */
export const KNOWN_CHAIN_IDS: readonly string[] = Object.keys(ME_NETWORKS);

export function assetFacts(chainId: string, denom: string): AssetFacts {
  const network = networkFor(chainId);
  const known = network === undefined ? undefined : assetFor(network, denom);
  return known === undefined
    ? { chainId, denom, symbol: null, decimals: null, known: false }
    : { chainId, denom, symbol: known.symbol, decimals: known.decimals, known: true };
}

/**
 * Parses `<chainId>:<denom>` into an asset reference. Only the two ME networks
 * are accepted, and only a denom Tab settles in on that network, because a
 * settlement in anything else would be refused by the contract.
 */
export function parseAsset(value: unknown, label = "asset"): Result<AssetRef> {
  if (typeof value !== "string") {
    return validationError("ASSET_MALFORMED", `${label} must be a string of the form chainId:denom, received ${typeof value}`, {
      details: { label },
    });
  }
  const colon = value.indexOf(":");
  if (colon <= 0) {
    return validationError(
      "ASSET_MALFORMED",
      `${label} must be chainId:denom, for example mechain_400-1:umec, received \`${value}\``,
      { details: { label, value } },
    );
  }
  const chainId = value.slice(0, colon);
  const denom = value.slice(colon + 1);
  if (!isMeChainId(chainId)) {
    return validationError(
      "ASSET_CHAIN_UNSUPPORTED",
      `chain id ${chainId} is not a ME network; the supported ids are ${KNOWN_CHAIN_IDS.join(" and ")}`,
      { details: { label, chainId, supported: KNOWN_CHAIN_IDS.join(", ") } },
    );
  }
  if (!isDenom(denom)) {
    return validationError("ASSET_DENOM_MALFORMED", `${label} must end in a bank denom, received \`${denom}\``, {
      details: { label, denom },
    });
  }
  const facts = assetFacts(chainId, denom);
  if (!facts.known || facts.decimals === null || facts.symbol === null) {
    return validationError(
      "ASSET_NOT_SETTLED_HERE",
      `${denom} is not a denom Tab settles in on ${chainId}`,
      { details: { label, chainId, denom } },
    );
  }
  return ok({ chainId, denom, decimals: facts.decimals, symbol: facts.symbol });
}
