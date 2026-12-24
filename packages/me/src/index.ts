/**
 * `@trytabai/me`: one signer for every wallet on ME Network.
 *
 * Browser-safe: nothing here reads a file, an environment variable or a
 * platform buffer type.
 */

// The two networks and their coins, and the checks an address or an amount passes.
export { ME_TESTNET, ME_MAINNET, ME_NETWORKS, MEC, USDT, isMeAddress, isDenom } from "@tabai/shared";
export type { MeNetwork, MeAsset, Result, TabError } from "@tabai/shared";

// The network's endpoints, and ME ID reads.
export { chainConfig, lookupTier, readMeId, tierOf } from "@tabai/chain";
export type { MeChainConfig, MeId, MeIdLookup, MeIdTier } from "@tabai/chain";
