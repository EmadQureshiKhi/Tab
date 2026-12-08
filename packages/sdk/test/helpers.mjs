/**
 * Test fixtures in ME shapes: bech32 `me1` addresses built from fixed bytes, so
 * every test names real, checksummed addresses without copying anyone's.
 */

import { toBech32 } from "@tabai/shared";

/** A deterministic `me1` address: 20 bytes for an account, 32 for a contract. */
export const meAddress = (seed, length = 20) =>
  toBech32("me", Uint8Array.from({ length }, (_, index) => (seed * 31 + index * 7 + 1) & 0xff));

/** A deterministic upper-case Cosmos transaction hash. */
export const txHash = (seed) => seed.toString(16).toUpperCase().padStart(2, "0").repeat(32);

export const TESTNET = "mechain_400-1";
export const MAINNET = "me-chain";

/** MEC on testnet, as the strategy seam carries an asset. */
export const MEC_TESTNET = Object.freeze({ chainId: TESTNET, denom: "umec", decimals: 8, symbol: "MEC" });

/** USDT on mainnet. */
export const USDT_MAINNET = Object.freeze({ chainId: MAINNET, denom: "uusdt", decimals: 6, symbol: "USDT" });

/** A complete set of claim headers, as a signer would produce them. */
export const claimHeaders = (overrides = {}) => ({
  "Tab-Claim-Issued-At": "1765600000",
  "Tab-Claim-Nonce": "7",
  "Tab-Claim-Signature": "c2lnbmF0dXJlLWJ5dGVzLWZvci10ZXN0cw==",
  ...overrides,
});
