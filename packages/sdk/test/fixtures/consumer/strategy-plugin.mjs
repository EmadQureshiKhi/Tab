/**
 * A third-party strategy, as a consumer would publish one.
 *
 * It imports nothing from `@trytabai/sdk`. The seam is structural, so a strategy a
 * consumer writes around its own signer (a session key, a smart account) needs no
 * build-time relationship with this package at all.
 */

const ME_TESTNET = "mechain_400-1";

/** @returns a strategy for MEC on ME Network testnet that submits nothing. */
export default function createPluginStrategy() {
  return {
    id: "plugin-strategy",
    chainIds: [ME_TESTNET],
    supports: (asset) => asset.chainId === ME_TESTNET && asset.denom === "umec",
    quote: async (request) => ({
      ok: true,
      value: { amount: request.amount, asset: request.asset, feeNote: "no fee" },
    }),
    settle: async () => ({
      ok: false,
      error: {
        category: "UNAVAILABLE",
        code: "FIXTURE_ONLY",
        message: "this fixture strategy submits nothing",
        retryable: false,
      },
    }),
  };
}
