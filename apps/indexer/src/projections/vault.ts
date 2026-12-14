/**
 * Tab Vault's projections, and the vault hooks tab-book and tab-bond report.
 *
 * Every vault event is kept in `vault_activity` with its attributes; the pool
 * keeps the figures its events carry (assets and shares at each deposit,
 * queue and idle cash at each fill, realised income and losses), and the
 * parameters in force and proposed. Held hooks are money tab-book holds for
 * a vault until `retry_vault_hook` delivers it.
 */

import type { Tx } from "../db.js";
import type { Applied, Handlers } from "./shared.js";

const PARAM_KEYS = [
  "advance_bps",
  "discount_bps",
  "bond_cover_bps",
  "did_cap_bps",
  "treasury_share_bps",
  "write_down_windows",
  "min_hold_secs",
] as const;

const params = (e: Applied): Record<string, number> => Object.fromEntries(PARAM_KEYS.map((key) => [key, e.v.num(key)]));

/** Keeps one vault event with its attributes. */
async function activity(tx: Tx, e: Applied, columns: { did?: string; serviceId?: string; lender?: string; amount?: string } = {}): Promise<void> {
  await tx`
    INSERT INTO indexer.vault_activity (height, tx_index, event_index, contract, kind, did, service_id, lender, amount, data, tx_hash, at)
    VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.contract}, ${e.name}, ${columns.did ?? null}, ${columns.serviceId ?? null},
      ${columns.lender ?? null}, ${columns.amount ?? null}, ${tx.json(e.v.all() as never)}, ${e.txHash}, ${e.time})
    ON CONFLICT DO NOTHING`;
}

async function pool(tx: Tx, e: Applied): Promise<void> {
  await tx`INSERT INTO indexer.vault_pool (contract, height) VALUES (${e.contract}, ${e.height}) ON CONFLICT (contract) DO NOTHING`;
}

export const vaultHandlers = {
  // ------------------------------------------------------------- tab-book and tab-bond hooks
  vault_hook_held: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.vault_hook (contract, hook_id, did, service_id, denom, source, seq, amount, vault, status, height)
      VALUES (${e.contract}, ${v.num("id")}, ${v.text("did")}, ${v.text("service_id")}, ${v.text("denom")}, ${v.text("source")},
        ${v.num("seq")}, ${v.text("amount")}, ${v.text("vault")}, 'held', ${e.height})
      ON CONFLICT (contract, hook_id) DO UPDATE SET status = 'held', height = EXCLUDED.height`;
  },
  vault_hook_delivered: async (tx, e) => {
    await tx`UPDATE indexer.vault_hook SET status = 'delivered', height = ${e.height}
      WHERE contract = ${e.contract} AND hook_id = ${e.v.num("id")}`;
  },
  vault_released: async (tx, e) => {
    await tx`UPDATE indexer.replaced_vault SET released_height = ${e.height}
      WHERE contract = ${e.contract} AND vault = ${e.v.text("vault")}`;
  },
  // A proposal changes nothing yet; the raw event log keeps it.
  vault_removal_proposed: async () => {},
  // A removed vault is no longer held to its requirement, as a released one.
  vault_removed: async (tx, e) => {
    await tx`UPDATE indexer.replaced_vault SET released_height = ${e.height}
      WHERE contract = ${e.contract} AND vault = ${e.v.text("vault")}`;
  },

  // ------------------------------------------------------------- lenders
  vault_deposited: async (tx, e) => {
    const v = e.v;
    await activity(tx, e, { lender: v.text("lender"), amount: v.text("amount") });
    await pool(tx, e);
    await tx`UPDATE indexer.vault_pool SET total_assets = ${v.text("total_assets")}, total_shares = ${v.text("total_shares")},
      height = ${e.height} WHERE contract = ${e.contract}`;
  },
  vault_redeem_requested: async (tx, e) => {
    await activity(tx, e, { lender: e.v.text("lender"), amount: e.v.text("shares") });
  },
  vault_queue_filled: async (tx, e) => {
    const v = e.v;
    await activity(tx, e, { amount: v.text("cash") });
    await pool(tx, e);
    await tx`UPDATE indexer.vault_pool SET queued_shares = ${v.text("queued")}, idle = ${v.text("idle")}, height = ${e.height}
      WHERE contract = ${e.contract}`;
  },
  vault_withdrawn: async (tx, e) => {
    await activity(tx, e, { lender: e.v.text("lender"), amount: e.v.text("amount") });
  },
  vault_recovery_claimed: async (tx, e) => {
    await activity(tx, e, { lender: e.v.text("lender"), amount: e.v.text("amount") });
  },

  // ------------------------------------------------------------- financing
  vault_advanced: async (tx, e) => {
    const v = e.v;
    await activity(tx, e, { did: v.text("did"), serviceId: v.text("service_id"), amount: v.text("paid") });
  },
  vault_collected: async (tx, e) => {
    const v = e.v;
    await activity(tx, e, { did: v.text("did"), serviceId: v.text("service_id"), amount: v.text("amount") });
    await pool(tx, e);
    await tx`UPDATE indexer.vault_pool SET income = income + ${v.text("income")}::numeric, height = ${e.height} WHERE contract = ${e.contract}`;
  },
  vault_loss: async (tx, e) => {
    const v = e.v;
    await activity(tx, e, { did: v.text("did"), serviceId: v.text("service_id"), amount: v.text("loss") });
    await pool(tx, e);
    await tx`UPDATE indexer.vault_pool SET losses = losses + ${v.text("uncovered")}::numeric, height = ${e.height} WHERE contract = ${e.contract}`;
  },
  vault_service_paid: async (tx, e) => {
    await activity(tx, e, { serviceId: e.v.text("service_id"), amount: e.v.text("amount") });
  },

  // ------------------------------------------------------------- parameters
  vault_params_proposed: async (tx, e) => {
    await tx`INSERT INTO indexer.vault_params (contract, pending, accept_after, height)
      VALUES (${e.contract}, ${tx.json(params(e))}, ${e.v.num("accept_after")}, ${e.height})
      ON CONFLICT (contract) DO UPDATE SET pending = EXCLUDED.pending, accept_after = EXCLUDED.accept_after, height = EXCLUDED.height`;
  },
  vault_params_set: async (tx, e) => {
    await tx`INSERT INTO indexer.vault_params (contract, params, height) VALUES (${e.contract}, ${tx.json(params(e))}, ${e.height})
      ON CONFLICT (contract) DO UPDATE SET params = EXCLUDED.params, pending = NULL, accept_after = NULL, height = EXCLUDED.height`;
  },
  vault_params_cancelled: async (tx, e) => {
    await tx`UPDATE indexer.vault_params SET pending = NULL, accept_after = NULL, height = ${e.height} WHERE contract = ${e.contract}`;
  },
} satisfies Handlers;
