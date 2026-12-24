/**
 * `@tabai/shared` is the single source of the network constants, the identifier
 * grammar and the result type, so the SDK, the gateway, the indexer, the keeper
 * and the app cannot drift apart on any of them.
 *
 * It also holds the Merkle payout trees of tab-rounds' Merkle mode, so the
 * drafter, the app, the keeper, the indexer and the explainer build and check
 * the same trees.
 *
 * It names Tab's deployed contracts on each network, generated from the deploy
 * records.
 *
 * And it reads the JSON of a transaction as the node returns it, for the
 * explainer and the services that watch transactions.
 *
 * And it says whom a request counts against, for every service with a limit.
 *
 * The package has no internal dependency; its one runtime dependency is
 * `@noble/hashes`, for SHA-256.
 */
export const WORKSPACE_ID = "@tabai/shared" as const;

export * from "./hex.js";
export * from "./ids.js";
export * from "./result.js";
export * from "./chains.js";
export * from "./client-address.js";
export * from "./deployments.js";
export * from "./merkle.js";
export * from "./tx-json.js";
