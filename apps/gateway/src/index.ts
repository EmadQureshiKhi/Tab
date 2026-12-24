/**
 * `@tabai/gateway` is the Service side of the rail: it meters delivered work
 * onto a person's tab on ME Network, after the work is delivered and never
 * before, and records it in batches.
 *
 * - `config.ts`: the environment and the services file.
 * - `authorisation.ts`: the agent's claim, its freshness and its nonce.
 * - `clock.ts`: the chain's time and the claim window the book enforces.
 * - `reads.ts`: the live chain reads before a call is served.
 * - `queue.ts`: reservations, the pending queue and the batched flush.
 * - `journal.ts`: every served call on disk before its answer leaves, until it is recorded.
 * - `sender.ts`: the one serial sender for the operator key.
 * - `ledger.ts`: the durable prepay ledger.
 * - `server.ts`: the Hono app; `assemble.ts` wires it over a chain client, and
 *   `run.ts` starts and stops it.
 *
 * Nothing exported throws, except opening the ledger's or the journal's files.
 */

export * from "./config.js";
export * from "./authorisation.js";
export * from "./clock.js";
export * from "./reads.js";
export * from "./queue.js";
export * from "./journal.js";
export * from "./sender.js";
export * from "./ledger.js";
export * from "./deny.js";
export * from "./log.js";
export * from "./server.js";
export * from "./assemble.js";
