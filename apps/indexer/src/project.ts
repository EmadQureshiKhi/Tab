/**
 * The projections: how each event changes the derived tables.
 *
 * Every handler runs inside the batch's transaction, in position order, once
 * per event. The same handlers fold the whole raw log again in `rebuild`, so a
 * projection is a pure function of the log (and the enrichment stored with it)
 * and the tests hold the incremental fold equal to a fresh one.
 *
 * Each contract's handlers live in `projections/<contract>.ts`. Adding an
 * event after `pnpm --filter @tabai/chain codegen`:
 *
 * 1. `EVENT_SPEC` in `decode.ts` stops compiling until the event's attributes
 *    and their kinds are listed there;
 * 2. `HANDLERS` below stops compiling until a handler for it is in its
 *    contract's module;
 * 3. a new column or table goes in a new `sql/NNNN_*.sql` migration, and a new
 *    table in {@link PROJECTION_TABLES}.
 */

import type { EventName } from "./decode.js";
import type { Tx } from "./db.js";
import { bondHandlers } from "./projections/bond.js";
import { bookHandlers } from "./projections/book.js";
import { registryHandlers } from "./projections/registry.js";
import { roundsHandlers } from "./projections/rounds.js";
import { vaultHandlers } from "./projections/vault.js";
import type { Applied, Handler } from "./projections/shared.js";

export type { Applied, Handler } from "./projections/shared.js";
export { HISTORY_RING, MAX_COUNTERPARTIES, parseCaps } from "./projections/book.js";

/** Every event's handler; the type requires one for each event the decoder knows. */
const HANDLERS: Record<EventName, Handler> = {
  ...registryHandlers,
  ...bondHandlers,
  ...bookHandlers,
  ...roundsHandlers,
  ...vaultHandlers,
};

/** Applies one event. */
export async function applyEvent(tx: Tx, event: Applied): Promise<void> {
  await HANDLERS[event.name](tx, event);
}

/**
 * Every projection table, in an order a truncate accepts. A refold truncates
 * these, so `round_tree` and `round_tree_leaf` (published Merkle trees, which
 * the log does not carry; see `trees.ts`), the events feed (whose numbering is
 * the order events became known; see `feed.ts`) and the webhook tables must
 * never be listed here.
 */
export const PROJECTION_TABLES = [
  "service",
  "price",
  "pending_change",
  "registry_config",
  "bond",
  "vault_link",
  "vault_proposal",
  "replaced_vault",
  "vault_hook",
  "vault_pool",
  "vault_params",
  "vault_activity",
  "owner",
  "agent",
  "agent_spent",
  "authorisation",
  "delegate",
  "counterparty",
  "tab",
  "delivery",
  "rejection",
  "settlement",
  "history",
  "prepayment",
  "delinquency",
  "limit_cache",
  "cover_pool",
  "dispute",
  "payment",
  "round",
  "round_line",
  "round_contribution",
  "approval",
  "payout",
] as const;
