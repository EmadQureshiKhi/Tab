/**
 * tab-registry's projections: services with their prices, collections,
 * windows, tier and pause flag; the change queue; and the registry's config.
 *
 * Events name a change but do not carry it, so `change_queued` stores the
 * queued change as the registry held it at that height (its enrichment), and
 * `change_applied` applies that stored body. A change leaves the queue by
 * applying, by being cancelled, or by being dropped (`superseded` by a later
 * change of its kind, or `expired` and pruned).
 */

import type { Tx } from "../db.js";
import type { Applied, Handlers } from "./shared.js";

/** Config-target change kinds and the config key each sets. */
const CONFIG_CHANGES: Record<string, string> = {
  set_timelock: "timelock_secs",
  set_max_settlement_window: "max_settlement_window_secs",
  set_curation: "curation",
  set_tab_contracts: "tab_contracts",
  migrate: "migrate",
  renounce_upgrades: "upgrades_renounced",
};

async function setConfig(tx: Tx, e: Applied, key: string, value: unknown, changeId: number): Promise<void> {
  await tx`INSERT INTO indexer.registry_config (key, value, change_id, height) VALUES (${key}, ${tx.json(value as never)}, ${changeId}, ${e.height})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, change_id = EXCLUDED.change_id, height = EXCLUDED.height`;
}

/** Applies a queued change's body to the service or config it targets. */
async function applyChangeBody(tx: Tx, e: Applied, changeId: number, body: unknown): Promise<void> {
  if (typeof body !== "object" || body === null) return;
  const change = body as { target?: { service?: { service_id?: string }; config?: object }; change?: Record<string, Record<string, unknown>> };
  const inner = change.change ?? {};
  if (change.target?.config !== undefined) {
    for (const [kind, fields] of Object.entries(inner)) {
      const key = CONFIG_CHANGES[kind];
      if (key === undefined) continue;
      if (kind === "set_tab_contracts") await setConfig(tx, e, key, fields["contracts"] ?? [], changeId);
      else if (kind === "migrate") await setConfig(tx, e, `migrate:${String(fields["contract"])}`, fields, changeId);
      else if (kind === "renounce_upgrades") await setConfig(tx, e, key, true, changeId);
      else await setConfig(tx, e, key, fields[key] ?? null, changeId);
    }
    return;
  }
  const serviceId = change.target?.service?.service_id;
  if (serviceId === undefined) return;
  if (inner["set_prices"] !== undefined) {
    const prices = (inner["set_prices"]["prices"] ?? []) as { tool: string; denom: string; unit_price?: string | null }[];
    for (const price of prices) {
      if (price.unit_price === null || price.unit_price === undefined) {
        await tx`DELETE FROM indexer.price WHERE service_id = ${serviceId} AND tool = ${price.tool} AND denom = ${price.denom}`;
      } else {
        await tx`INSERT INTO indexer.price (service_id, tool, denom, unit_price, set_height)
          VALUES (${serviceId}, ${price.tool}, ${price.denom}, ${price.unit_price}, ${e.height})
          ON CONFLICT (service_id, tool, denom) DO UPDATE SET unit_price = EXCLUDED.unit_price, set_height = EXCLUDED.set_height`;
      }
    }
  }
  if (inner["set_collections"] !== undefined) {
    const collections = (inner["set_collections"]["collections"] ?? []) as { denom: string; address: string }[];
    await tx`UPDATE indexer.service SET collections = ${tx.json(collections)}, denoms = ${collections.map((c) => c.denom)},
      updated_height = ${e.height} WHERE service_id = ${serviceId}`;
  }
  if (inner["set_windows"] !== undefined) {
    const windows = inner["set_windows"] as { settlement_window_secs: number; dispute_window_secs: number };
    await tx`UPDATE indexer.service SET settlement_window_secs = ${windows.settlement_window_secs},
      dispute_window_secs = ${windows.dispute_window_secs}, updated_height = ${e.height} WHERE service_id = ${serviceId}`;
  }
  if (inner["set_operator"] !== undefined) {
    await tx`UPDATE indexer.service SET operator = ${String(inner["set_operator"]["operator"])}, updated_height = ${e.height}
      WHERE service_id = ${serviceId}`;
  }
  if (inner["set_tier"] !== undefined) {
    const tier = String(inner["set_tier"]["tier"]);
    if (tier === "permissionless" || tier === "curated") {
      await tx`UPDATE indexer.service SET tier = ${tier}, updated_height = ${e.height} WHERE service_id = ${serviceId}`;
    }
  }
  if (inner["set_paused"] !== undefined) {
    await tx`UPDATE indexer.service SET paused = ${inner["set_paused"]["paused"] === true}, updated_height = ${e.height} WHERE service_id = ${serviceId}`;
  }
}

export const registryHandlers = {
  service_registered: async (tx, e) => {
    const v = e.v;
    const serviceId = v.text("service_id");
    const service = e.enrichment?.service ?? null;
    const collections = service === null ? [] : service.collections.map((c) => ({ denom: c.denom, address: c.address }));
    await tx`
      INSERT INTO indexer.service (service_id, owner, owner_did, operator, denoms, collections, settlement_window_secs,
        dispute_window_secs, tier, paused, registered_at, registered_height, tx_hash, updated_height)
      VALUES (${serviceId}, ${v.text("owner")}, ${v.text("owner_did")}, ${v.text("operator")}, ${[...v.list("denoms")]},
        ${tx.json(collections)}, ${v.num("settlement_window_secs")}, ${v.num("dispute_window_secs")}, 'permissionless', false,
        ${e.time}, ${e.height}, ${e.txHash}, ${e.height})
      ON CONFLICT (service_id) DO NOTHING`;
    for (const price of e.enrichment?.prices ?? []) {
      await tx`INSERT INTO indexer.price (service_id, tool, denom, unit_price, set_height)
        VALUES (${serviceId}, ${price.tool}, ${price.denom}, ${price.unit_price}, ${e.height})
        ON CONFLICT (service_id, tool, denom) DO NOTHING`;
    }
  },
  change_queued: async (tx, e) => {
    const v = e.v;
    const body = e.enrichment?.change ?? null;
    const expiresAt = body === null ? null : ((body as { expires_at?: unknown }).expires_at as number | undefined) ?? null;
    await tx`
      INSERT INTO indexer.pending_change (change_id, target, kind, proposer, eta, expires_at, body, status, queued_at, queued_height)
      VALUES (${v.num("change_id")}, ${v.text("target")}, ${v.text("kind")}, ${v.text("proposer")}, ${v.num("eta")}, ${expiresAt},
        ${body === null ? null : tx.json(body as never)}, 'queued', ${e.time}, ${e.height})
      ON CONFLICT (change_id) DO NOTHING`;
  },
  change_applied: async (tx, e) => {
    const changeId = e.v.num("change_id");
    const rows = await tx<{ body: unknown }[]>`
      UPDATE indexer.pending_change SET status = 'applied', closed_height = ${e.height}
      WHERE change_id = ${changeId} RETURNING body`;
    await applyChangeBody(tx, e, changeId, rows[0]?.body ?? null);
  },
  change_cancelled: async (tx, e) => {
    await tx`UPDATE indexer.pending_change SET status = 'cancelled', closed_height = ${e.height}, cancelled_by = ${e.v.text("by")}
      WHERE change_id = ${e.v.num("change_id")}`;
  },
  change_dropped: async (tx, e) => {
    const reason = e.v.text("reason");
    if (reason !== "superseded" && reason !== "expired") throw new Error(`drop reason ${reason} is not superseded or expired`);
    await tx`UPDATE indexer.pending_change SET status = 'dropped', closed_height = ${e.height}, drop_reason = ${reason},
      superseded_by = ${e.v.optNum("superseded_by")} WHERE change_id = ${e.v.num("change_id")}`;
  },
  service_tier: async (tx, e) => {
    const tier = e.v.text("tier");
    if (tier !== "permissionless" && tier !== "curated") throw new Error(`tier ${tier} is not permissionless or curated`);
    await tx`UPDATE indexer.service SET tier = ${tier}, updated_height = ${e.height} WHERE service_id = ${e.v.text("service_id")}`;
  },
  service_paused: async (tx, e) => {
    await tx`UPDATE indexer.service SET paused = ${e.v.bool("paused")}, updated_height = ${e.height} WHERE service_id = ${e.v.text("service_id")}`;
  },
  // Emitted with `change_applied`, which records `upgrades_renounced` in the config.
  upgrades_renounced: async () => {},
} satisfies Handlers;
