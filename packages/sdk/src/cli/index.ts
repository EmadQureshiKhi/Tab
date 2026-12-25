/**
 * The CLI: the executable entry point of this package.
 *
 * `connect` writes one `mcpServers` stanza into an MCP client's config, never a
 * key. `doctor` checks the installation with reads alone. `status` and `settle`
 * are the two tools reachable without a model, and `settle` is a dry run unless
 * it is told otherwise.
 */

export * from "./client-config.js";
export * from "./connect.js";
export * from "./doctor.js";
export { commitWarning, committableIn, keyDirectory, keyFilePath, prepareKeyDirectory } from "./key-file.js";
export * from "./main.js";
export * from "./delegate.js";
export { ANY_SERVICE, coverEstimate, describeServices, MAX_AGENT_SERVICES, MAX_COVER_READS, parseServices, runAgentUpdate, runCover, type CoverEstimate } from "./book-v2.js";
export { runRound, DEFAULT_APPROVE_BY, DEFAULT_PAY_BY, type RoundOptions } from "./round.js";
export * from "./webhook.js";
