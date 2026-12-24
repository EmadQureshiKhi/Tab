/**
 * `@trytabai/sdk` is the client surface. It may draw on `@tabai/chain` (the ME
 * chain layer) and `@tabai/shared`, and on nothing else inside the workspace.
 *
 * Nine surfaces, and the shape of the product is visible in how they relate:
 *
 * - **`payments/`** - the strategy seam. The interface a settlement goes
 *   through, the registry strategies resolve from, the `tab.config` loader that
 *   fills it, and the auto-settle policy.
 * - **`me/`** - every seam filled for ME Network over `@tabai/chain`: the claim
 *   signer and verifier, the `TabBookClient`, `createMeStrategy`, and the two
 *   halves of the prepaid fallback.
 * - **`http/`** - the wire contract and the Agent's side of it. `headers.ts` is
 *   the single definition of the `Tab-*` format, `client-402.ts` is the
 *   post-paid 402 client that reads it, and `claim.ts` declares the claim-signer
 *   seam an Agent signs each metered call through.
 * - **`server/`** - the Service's side. `tabPostPaid` accrues after a delivery
 *   and never withholds a response, with adapters for Hono, Express, and Next.js,
 *   over the `TabBookClient` seam the chain layer implements.
 * - **`proxy/`** - the Service's front door. `createTabProxy` forwards a request
 *   upstream under the metering plugin and runs hooks around it.
 * - **`x402/`** - the prepaid fallback beside the credit: the offer a credit
 *   refusal can carry and the proof that pays it.
 * - **`rounds/`** - payouts: a list checked against live ME IDs, approved, paid
 *   and closed through tab-rounds, with a record that makes creating one safe to
 *   run again.
 * - **`api/`** - the data API's typed client, and webhooks from both ends.
 * - **`mcp/`** and **`cli/`** - the four MCP tools, their server, and the `tab`
 *   executable with `connect` and `doctor`.
 *
 * **`http/headers.ts` is deliberately the only place the wire format exists.** The
 * client parses with it and the server formats with it, so the two halves cannot
 * drift apart without a test failing in one file, rather than mis-parsing silently
 * between two.
 *
 * Nothing exported from this package throws. Every fallible call returns a
 * `Result` from `@tabai/shared`. One exception is named and deliberate: the
 * Hono and Next.js adapters re-raise a handler's own thrown value, because a
 * framework's contract for a failed handler is an exception and the adapter is
 * the boundary where a `Result` becomes whatever the host expects.
 */


// Every fallible call returns a `Result`, so a consumer needs its type and its
// constructors from the package it installed; `@tabai/shared` is inlined at pack
// time and has no name on npm to import them from.
export { ok, err, wrap, causeOf } from "@tabai/shared";
export type { Result, TabError, ErrorCategory, MeAddress, ServiceId, ToolName, Denom } from "@tabai/shared";

// The two networks and their denoms, so a consumer names them the way the rest of
// Tab does.
export { ME_TESTNET, ME_MAINNET, ME_NETWORKS, MEC, USDT, isMeAddress, isServiceId, isToolName, isDenom } from "@tabai/shared";
export type { MeNetwork, MeAsset } from "@tabai/shared";

// Base units to the words a person reads, and back, with no floating point.
export { formatBaseUnits, parseDisplayAmount } from "@tabai/shared";

export { TAB_DEPLOYMENTS, type TabDeployment } from "@tabai/shared";
export * from "./logger.js";
export * from "./errors.js";
export * from "./payments/index.js";
export * from "./http/index.js";
export * from "./server/index.js";
export * from "./proxy/index.js";
export * from "./x402/index.js";
export * from "./mcp/index.js";
export * from "./cli/index.js";
export * from "./me/index.js";
export * from "./rounds/index.js";
export * from "./api/index.js";
