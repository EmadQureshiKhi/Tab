/**
 * tab-bond's projections: each service's Bond per denom, and the vault, which
 * tab-bond sets in two steps (curation proposes, anyone accepts after the
 * delay). `tab_vault_set` is also emitted by tab-book, which sets its vault in
 * one step; `vault_link` keeps the vault per emitting contract.
 *
 * A take comes out of the free Bond first and then out of the amount pending
 * withdrawal, so `tab_bond_taken` carries both after the take.
 */

import type { Handlers } from "./shared.js";

export const bondHandlers = {
  bond_deposited: async (tx, e) => {
    const v = e.v;
    await tx`
      INSERT INTO indexer.bond (service_id, denom, staked, free, updated_height)
      VALUES (${v.text("service_id")}, ${v.text("denom")}, ${v.text("amount")}, ${v.text("free")}, ${e.height})
      ON CONFLICT (service_id, denom) DO UPDATE SET staked = indexer.bond.staked + EXCLUDED.staked, free = EXCLUDED.free,
        updated_height = EXCLUDED.updated_height`;
  },
  bond_withdraw_requested: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.bond SET pending = ${v.text("pending")}, notice_ends = ${v.num("notice_ends")}, free = ${v.text("free")},
      updated_height = ${e.height} WHERE service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  bond_withdraw_cancelled: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.bond SET pending = 0, notice_ends = NULL, free = ${v.text("free")}, updated_height = ${e.height}
      WHERE service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  bond_withdrawn: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.bond SET withdrawn = withdrawn + ${v.text("amount")}::numeric, pending = 0, notice_ends = NULL,
      free = ${v.text("free")}, updated_height = ${e.height} WHERE service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  bond_taken: async (tx, e) => {
    const v = e.v;
    const pending = v.text("pending");
    await tx`UPDATE indexer.bond SET taken = taken + ${v.text("amount")}::numeric, free = ${v.text("free")}, pending = ${pending},
      notice_ends = CASE WHEN ${pending}::numeric = 0 THEN NULL ELSE notice_ends END, updated_height = ${e.height}
      WHERE service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  vault_set: async (tx, e) => {
    // A vault this contract replaces stays on record until it is released.
    const before = await tx<{ vault: string }[]>`SELECT vault FROM indexer.vault_link WHERE contract = ${e.contract}`;
    const old = before[0]?.vault;
    if (old !== undefined && old !== e.v.text("vault")) {
      await tx`INSERT INTO indexer.replaced_vault (contract, vault, replaced_height) VALUES (${e.contract}, ${old}, ${e.height})
        ON CONFLICT (contract, vault) DO UPDATE SET replaced_height = EXCLUDED.replaced_height, released_height = NULL`;
    }
    await tx`INSERT INTO indexer.vault_link (contract, vault, height) VALUES (${e.contract}, ${e.v.text("vault")}, ${e.height})
      ON CONFLICT (contract) DO UPDATE SET vault = EXCLUDED.vault, height = EXCLUDED.height`;
    await tx`UPDATE indexer.vault_proposal SET status = 'accepted', height = ${e.height}
      WHERE contract = ${e.contract} AND vault = ${e.v.text("vault")} AND status = 'proposed'`;
  },
  vault_proposed: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.vault_proposal (contract, vault, proposed_by, accept_after, status, height)
      VALUES (${e.contract}, ${v.text("vault")}, ${v.text("proposed_by")}, ${v.num("accept_after")}, 'proposed', ${e.height})
      ON CONFLICT (contract) DO UPDATE SET vault = EXCLUDED.vault, proposed_by = EXCLUDED.proposed_by, accept_after = EXCLUDED.accept_after,
        status = 'proposed', cancelled_by = NULL, height = EXCLUDED.height`;
  },
  vault_proposal_cancelled: async (tx, e) => {
    await tx`UPDATE indexer.vault_proposal SET status = 'cancelled', cancelled_by = ${e.v.text("by")}, height = ${e.height}
      WHERE contract = ${e.contract}`;
  },
} satisfies Handlers;
