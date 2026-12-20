/**
 * tab-rounds' projections: rounds, their lines per split version, approvals
 * and payouts.
 *
 * Line outcomes come only from the line events, never from the cursor:
 * `pay` and `pay_lines` emit `tab_line_paid` for each line paid and
 * `tab_line_skipped` for each line skipped, and `pay_lines` leaves the cursor
 * where it was.
 *
 * - A pending line that is paid or skipped counts once toward `processed`.
 * - A line skipped again (a retry that still fails) updates its reason and
 *   is not counted again.
 * - A skipped line paid later moves its amount from `skipped` to `paid`.
 * - At close or cancel the event's `skipped` is final, and `refunded` is the
 *   rest of what went back to `refund_to` (`returned - skipped`).
 *
 * Merkle-mode rounds (tab-rounds 0.3.0, `tab_round_mode` = `merkle`) hold no
 * lines on chain, so there are no `tab_lines_appended` rows: a leaf's row is
 * written by its first `tab_line_paid` or `tab_line_skipped` (the leaf index
 * is the line index; DID and note hash are unknown to the log). `processed`
 * of a Merkle round comes only from `tab_round_claimed`, which the contract
 * emits before the call's leaf events, so the leaf events leave it alone.
 * A round without `tab_round_mode` (every round created before 0.3.0) is in
 * lines mode.
 *
 * tab-rounds 0.4.0: `tab_tree_version` follows `tab_tree_sealed` with the
 * tree's version (a seal without it is version 1), and every new round
 * returns its unspent pool pro rata: `tab_round_contribution` records each
 * contribution (the creator's pool at creation first) and
 * `tab_contribution_returned` each share sent back at close or cancel. A
 * round with no contribution event keeps returning everything to `refund_to`.
 */

import type { Tx } from "../db.js";
import { recordPayment, type Applied, type Handlers } from "./shared.js";

interface LineRow {
  readonly state: "pending" | "paid" | "skipped";
  readonly split_version: number;
}

async function currentLine(
  tx: Tx,
  roundId: number,
  index: number,
): Promise<{ version: number; merkle: boolean; line: LineRow | undefined } | undefined> {
  const rounds = await tx<{ split_version: number; mode: string }[]>`SELECT split_version, mode FROM indexer.round WHERE round_id = ${roundId}`;
  const round = rounds[0];
  if (round === undefined) return undefined;
  const version = round.split_version;
  const lines = await tx<LineRow[]>`SELECT state, split_version FROM indexer.round_line
    WHERE round_id = ${roundId} AND split_version = ${version} AND line_index = ${index}`;
  return { version, merkle: round.mode === "merkle", line: lines[0] };
}

/** Inserts a line the round's lines read did not carry, from what its event says. */
async function insertLine(tx: Tx, e: Applied, roundId: number, version: number, index: number, state: "paid" | "skipped", reason: string | null): Promise<void> {
  await tx`INSERT INTO indexer.round_line (round_id, split_version, line_index, address, amount, note_hash, state, skip_reason, skip_count,
      settled_height, tx_hash)
    VALUES (${roundId}, ${version}, ${index}, ${e.v.text("address")}, ${e.v.text("amount")}, 'unknown', ${state}, ${reason},
      ${state === "skipped" ? 1 : 0}, ${e.height}, ${e.txHash})`;
}

async function closeRound(tx: Tx, e: Applied, status: "closed" | "cancelled"): Promise<void> {
  const v = e.v;
  await tx`UPDATE indexer.round SET status = ${status}, returned = ${v.text("returned")}, skipped = ${v.text("skipped")},
    refunded = ${v.text("returned")}::numeric - ${v.text("skipped")}::numeric, refund_to = ${v.text("refund_to")}, updated_height = ${e.height}
    WHERE round_id = ${v.num("round_id")}`;
}

export const roundsHandlers = {
  round_created: async (tx, e) => {
    const v = e.v;
    const round = e.enrichment?.round ?? null;
    await tx`INSERT INTO indexer.round (round_id, creator, creator_did, region, min_kyc, denom, pool, approvers, quorum, approve_by, pay_by,
        refund_to, title, purpose_hash, status, created_at, created_height, updated_height)
      VALUES (${v.num("round_id")}, ${v.text("creator")}, ${v.text("creator_did")}, ${v.text("region")}, ${v.num("min_kyc")},
        ${v.text("denom")}, ${v.text("pool")}, ${[...v.list("approvers")]}, ${v.num("quorum")}, ${v.num("approve_by")}, ${v.num("pay_by")},
        ${round?.refund_to ?? null}, ${round?.title ?? null}, ${round?.purpose_hash ?? null}, 'open', ${e.time}, ${e.height}, ${e.height})
      ON CONFLICT (round_id) DO NOTHING`;
  },
  round_mode: async (tx, e) => {
    await tx`UPDATE indexer.round SET mode = ${e.v.text("mode")}, updated_height = ${e.height} WHERE round_id = ${e.v.num("round_id")}`;
  },
  round_funded: async (tx, e) => {
    await tx`UPDATE indexer.round SET pool = ${e.v.text("pool")}, updated_height = ${e.height} WHERE round_id = ${e.v.num("round_id")}`;
  },
  round_contribution: async (tx, e) => {
    const v = e.v;
    const roundId = v.num("round_id");
    await tx`INSERT INTO indexer.round_contribution (round_id, funder, amount, height)
      VALUES (${roundId}, ${v.text("funder")}, ${v.text("contribution")}, ${e.height})
      ON CONFLICT (round_id, funder) DO UPDATE SET amount = EXCLUDED.amount, height = EXCLUDED.height`;
    await tx`UPDATE indexer.round SET return_rule = 'pro_rata', funders = ${v.num("funders")}, updated_height = ${e.height}
      WHERE round_id = ${roundId}`;
  },
  contribution_returned: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.round_contribution SET returned = ${v.text("amount")}, returned_to = ${v.text("to")}, height = ${e.height}
      WHERE round_id = ${v.num("round_id")} AND funder = ${v.text("funder")}`;
  },
  split_proposed: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.round SET split_version = ${v.num("split_version")}, records_hash = ${v.text("records_hash")},
      draft_hash = ${v.text("draft_hash")}, split_hash = NULL, root = NULL, tree_version = 1, top_hash = NULL, line_count = 0, total = 0,
      approvals = 0, status = 'drafting',
      updated_height = ${e.height} WHERE round_id = ${v.num("round_id")}`;
  },
  lines_appended: async (tx, e) => {
    const v = e.v;
    const roundId = v.num("round_id");
    const version = v.num("split_version");
    const first = v.num("first_index");
    const count = v.num("count");
    await tx`UPDATE indexer.round SET line_count = ${first + count}, total = ${v.text("total")}, updated_height = ${e.height}
      WHERE round_id = ${roundId}`;
    const lines = e.enrichment?.lines;
    if (lines === undefined || lines === null || lines.split_version !== version) return;
    for (const line of lines.lines) {
      if (line.index < first || line.index >= first + count) continue;
      await tx`INSERT INTO indexer.round_line (round_id, split_version, line_index, address, did, amount, note_hash, state)
        VALUES (${roundId}, ${version}, ${line.index}, ${line.address}, ${line.did}, ${line.amount}, ${line.note_hash}, 'pending')
        ON CONFLICT DO NOTHING`;
    }
  },
  split_sealed: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.round SET split_hash = ${v.text("split_hash")}, line_count = ${v.num("line_count")}, total = ${v.text("total")},
      status = 'sealed', updated_height = ${e.height} WHERE round_id = ${v.num("round_id")}`;
  },
  tree_sealed: async (tx, e) => {
    const v = e.v;
    // Version 1 until a `tab_tree_version` in the same transaction says otherwise.
    await tx`UPDATE indexer.round SET split_version = ${v.num("split_version")}, root = ${v.text("root")}, split_hash = ${v.text("split_hash")},
      line_count = ${v.num("line_count")}, total = ${v.text("total")}, tree_version = 1, top_hash = NULL, status = 'sealed',
      updated_height = ${e.height} WHERE round_id = ${v.num("round_id")}`;
  },
  tree_version: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.round SET tree_version = ${v.num("tree_version")}, top_hash = ${v.opt("top_hash")}, updated_height = ${e.height}
      WHERE round_id = ${v.num("round_id")} AND split_version = ${v.num("split_version")}`;
  },
  split_approved: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.approval (round_id, split_version, approver, did, approved_at, height)
      VALUES (${v.num("round_id")}, ${v.num("split_version")}, ${v.text("approver")}, ${v.text("did")}, ${e.time}, ${e.height})
      ON CONFLICT (round_id, split_version, approver) DO UPDATE SET revoked = false, dropped_reason = NULL, approved_at = EXCLUDED.approved_at,
        height = EXCLUDED.height`;
    await tx`UPDATE indexer.round SET approvals = ${v.num("approvals")},
      status = CASE WHEN ${v.bool("quorum_reached")} THEN 'approved' ELSE status END, updated_height = ${e.height}
      WHERE round_id = ${v.num("round_id")}`;
  },
  approval_revoked: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.approval SET revoked = true
      WHERE round_id = ${v.num("round_id")} AND split_version = ${v.num("split_version")} AND approver = ${v.text("approver")}`;
    await tx`UPDATE indexer.round SET approvals = ${v.num("approvals")}, updated_height = ${e.height} WHERE round_id = ${v.num("round_id")}`;
  },
  approval_dropped: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.approval SET revoked = true, dropped_reason = ${v.text("reason")}
      WHERE round_id = ${v.num("round_id")} AND split_version = ${v.num("split_version")} AND approver = ${v.text("approver")}`;
    await tx`UPDATE indexer.round SET approvals = ${v.num("approvals")}, updated_height = ${e.height} WHERE round_id = ${v.num("round_id")}`;
  },
  round_paid: async (tx, e) => {
    // Line outcomes come from tab_line_paid and tab_line_skipped; this only moves the cursor (pay_lines leaves it).
    await tx`UPDATE indexer.round SET cursor = ${e.v.num("cursor")}, done = ${e.v.bool("done")}, updated_height = ${e.height}
      WHERE round_id = ${e.v.num("round_id")}`;
  },
  round_claimed: async (tx, e) => {
    // Leaf outcomes come from the tab_line_paid and tab_line_skipped that follow; `processed` is the contract's own count.
    await tx`UPDATE indexer.round SET processed = ${e.v.num("processed")}, done = ${e.v.bool("done")}, updated_height = ${e.height}
      WHERE round_id = ${e.v.num("round_id")}`;
  },
  line_paid: async (tx, e) => {
    const v = e.v;
    const roundId = v.num("round_id");
    const index = v.num("index");
    const amount = v.text("amount");
    const found = await currentLine(tx, roundId, index);
    if (found === undefined || found.line?.state === "paid") return;
    if (found.line === undefined) await insertLine(tx, e, roundId, found.version, index, "paid", null);
    else {
      await tx`UPDATE indexer.round_line SET state = 'paid', skip_reason = NULL, settled_height = ${e.height}, tx_hash = ${e.txHash}
        WHERE round_id = ${roundId} AND split_version = ${found.version} AND line_index = ${index}`;
    }
    const wasSkipped = found.line?.state === "skipped";
    const counts = !wasSkipped && !found.merkle;
    await tx`UPDATE indexer.round SET paid = paid + ${amount}::numeric,
      skipped = CASE WHEN ${wasSkipped} THEN skipped - ${amount}::numeric ELSE skipped END,
      processed = CASE WHEN ${counts} THEN processed + 1 ELSE processed END, updated_height = ${e.height}
      WHERE round_id = ${roundId}`;
    await tx`INSERT INTO indexer.payout (round_id, split_version, line_index, address, amount, height, tx_hash, at)
      VALUES (${roundId}, ${found.version}, ${index}, ${v.text("address")}, ${amount}, ${e.height}, ${e.txHash}, ${e.time})
      ON CONFLICT DO NOTHING`;
    const creator = await tx<{ creator: string; denom: string }[]>`SELECT creator, denom FROM indexer.round WHERE round_id = ${roundId}`;
    const round = creator[0];
    if (round !== undefined) await recordPayment(tx, e, "round_payout", round.creator, v.text("address"), round.denom, amount);
  },
  line_skipped: async (tx, e) => {
    const v = e.v;
    const roundId = v.num("round_id");
    const index = v.num("index");
    const reason = v.text("reason");
    const found = await currentLine(tx, roundId, index);
    if (found === undefined || found.line?.state === "paid") return;
    if (found.line?.state === "skipped") {
      // A retry that skipped it again: the reason may change; nothing is counted twice.
      await tx`UPDATE indexer.round_line SET skip_reason = ${reason}, skip_count = skip_count + 1, settled_height = ${e.height}, tx_hash = ${e.txHash}
        WHERE round_id = ${roundId} AND split_version = ${found.version} AND line_index = ${index}`;
      return;
    }
    if (found.line === undefined) await insertLine(tx, e, roundId, found.version, index, "skipped", reason);
    else {
      await tx`UPDATE indexer.round_line SET state = 'skipped', skip_reason = ${reason}, skip_count = 1, settled_height = ${e.height},
        tx_hash = ${e.txHash} WHERE round_id = ${roundId} AND split_version = ${found.version} AND line_index = ${index}`;
    }
    await tx`UPDATE indexer.round SET skipped = skipped + ${v.text("amount")}::numeric,
      processed = CASE WHEN ${found.merkle} THEN processed ELSE processed + 1 END, updated_height = ${e.height}
      WHERE round_id = ${roundId}`;
  },
  round_closed: (tx, e) => closeRound(tx, e, "closed"),
  round_cancelled: (tx, e) => closeRound(tx, e, "cancelled"),
} satisfies Handlers;
