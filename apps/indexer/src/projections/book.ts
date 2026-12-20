/**
 * tab-book's projections: owners, agents, authorisations, delegates,
 * deliveries, settlements and history, prepayments, delinquency, limits and
 * disputes.
 *
 * - A delivery keeps the windows its service had when it was recorded:
 *   `settle_by = at + settlement_window_secs`, `dispute_by = at + dispute_window_secs`.
 * - A tab's `open` is its unsettled `open` deliveries less what prepaid credit
 *   paid at delivery; a disputed delivery leaves `open` until it is refunded
 *   (gone for good) or upheld (paid from the escrow).
 * - A settlement with a non-zero `due` appends a record to the person's
 *   512-record ring: `amount = due`, `first_delivery_at` from the tab,
 *   `curated` from the service's tier and `bonded` from its free Bond in that
 *   denom (above zero, the rule before tab-book 0.5.0), both as they stand
 *   when it settles. From 0.5.0 the book says what it recorded in
 *   `tab_history_recorded` right after, and that overrides both flags (a
 *   record is bonded only at the denom's minimum Bond, which no event
 *   carries).
 * - Authorising or settling adds the service to the person's counterparties
 *   in that denom, at most 32, in that order.
 */

import type { Tx } from "../db.js";
import { recordPayment, type Applied, type Handlers } from "./shared.js";

/** Most counterparties the book keeps per person and denom. */
export const MAX_COUNTERPARTIES = 32;
/** Settlement records the book keeps per person and denom. */
export const HISTORY_RING = 512;

/** `denom:max_spend` items of an agent event. */
export function parseCaps(items: readonly string[]): { denom: string; maxSpend: string }[] {
  return items.map((item) => {
    const split = item.lastIndexOf(":");
    const denom = split > 0 ? item.slice(0, split) : "";
    const maxSpend = split > 0 ? item.slice(split + 1) : "";
    if (denom.length === 0 || !/^(0|[1-9][0-9]*)$/.test(maxSpend)) throw new Error(`cap ${item} is not denom:max_spend`);
    return { denom, maxSpend };
  });
}

async function recomputeOpen(tx: Tx, did: string, serviceId: string, denom: string, height: number): Promise<void> {
  await tx`
    UPDATE indexer.tab t SET
      open = COALESCE((
        SELECT sum(d.amount - d.from_prepaid) FROM indexer.delivery d
        WHERE d.did = t.did AND d.service_id = t.service_id AND d.denom = t.denom AND d.state = 'open' AND NOT d.settled
      ), 0),
      updated_height = ${height}
    WHERE t.did = ${did} AND t.service_id = ${serviceId} AND t.denom = ${denom}`;
}

async function addCounterparty(tx: Tx, did: string, denom: string, serviceId: string): Promise<void> {
  await tx`
    INSERT INTO indexer.counterparty (did, denom, service_id, ordinal)
    SELECT ${did}, ${denom}, ${serviceId}, count(*)::int FROM indexer.counterparty WHERE did = ${did} AND denom = ${denom}
    HAVING count(*) < ${MAX_COUNTERPARTIES}
    ON CONFLICT (did, denom, service_id) DO NOTHING`;
}

async function collectionOf(tx: Tx, serviceId: string, denom: string): Promise<string | null> {
  const rows = await tx<{ address: string | null }[]>`
    SELECT c->>'address' AS address FROM indexer.service s, jsonb_array_elements(s.collections) c
    WHERE s.service_id = ${serviceId} AND c->>'denom' = ${denom}`;
  return rows[0]?.address ?? null;
}

async function ownerMain(tx: Tx, did: string): Promise<string | null> {
  const rows = await tx<{ main: string }[]>`SELECT main FROM indexer.owner WHERE did = ${did}`;
  return rows[0]?.main ?? null;
}

async function setDeliveryState(tx: Tx, e: Applied, state: string): Promise<void> {
  const did = e.v.text("did");
  const serviceId = e.v.text("service_id");
  const denom = e.v.text("denom");
  await tx`UPDATE indexer.delivery SET state = ${state}
    WHERE did = ${did} AND service_id = ${serviceId} AND denom = ${denom} AND seq = ${e.v.num("seq")}`;
  await recomputeOpen(tx, did, serviceId, denom, e.height);
}

/** The cover pool of the event's denom, as the event leaves it. */
async function setPool(tx: Tx, e: Applied): Promise<void> {
  await tx`INSERT INTO indexer.cover_pool (denom, amount, height) VALUES (${e.v.text("denom")}, ${e.v.text("pool")}, ${e.height})
    ON CONFLICT (denom) DO UPDATE SET amount = EXCLUDED.amount, height = EXCLUDED.height`;
}

/** What the pool has paid on the event's tab and not had back. */
async function setCovered(tx: Tx, e: Applied): Promise<void> {
  const v = e.v;
  await tx`UPDATE indexer.tab SET covered = ${v.text("covered")}, updated_height = ${e.height}
    WHERE did = ${v.text("did")} AND service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
}

const disputeKey = (e: Applied) => ({ did: e.v.text("did"), serviceId: e.v.text("service_id"), denom: e.v.text("denom"), seq: e.v.num("seq") });

async function resolveDispute(tx: Tx, e: Applied, outcome: "refunded" | "upheld" | "split", by: "service" | "curation" | "deadline", to: string | null): Promise<void> {
  const k = disputeKey(e);
  await tx`UPDATE indexer.dispute SET status = ${outcome}, resolved_by = ${by}, resolved_at = ${e.time}, paid_to = ${to}, updated_height = ${e.height}
    WHERE did = ${k.did} AND service_id = ${k.serviceId} AND denom = ${k.denom} AND seq = ${k.seq}`;
  await setDeliveryState(tx, e, outcome);
  if (outcome === "upheld") {
    await recordPayment(tx, e, "dispute_release", await ownerMain(tx, k.did), to, k.denom, e.v.text("amount"));
  } else if (outcome === "split") {
    // tab-book 0.6.0: the service gets the lower half, the payer the rest
    // (`tab_dispute_refunded` follows).
    const released = (BigInt(e.v.text("amount")) / 2n).toString();
    await recordPayment(tx, e, "dispute_release", await ownerMain(tx, k.did), to, k.denom, released);
  } else {
    // A refund gives the delivery's credit part back as credit on the tab (tab-book 0.4.0 on; a
    // delivery disputed before was never paid from credit, so its part is zero).
    await tx`UPDATE indexer.tab t SET prepaid = t.prepaid + d.from_prepaid, updated_height = ${e.height}
      FROM indexer.delivery d
      WHERE t.did = ${k.did} AND t.service_id = ${k.serviceId} AND t.denom = ${k.denom}
        AND d.did = t.did AND d.service_id = t.service_id AND d.denom = t.denom AND d.seq = ${k.seq}`;
  }
}


export const bookHandlers = {
  // -------------------------------------------------------------- owners
  owner_registered: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.owner (did, main, guardian, registered_at, registered_height)
      VALUES (${v.text("did")}, ${v.text("owner")}, ${v.opt("guardian")}, ${e.time}, ${e.height}) ON CONFLICT (did) DO NOTHING`;
  },
  guardian_set: async (tx, e) => {
    await tx`UPDATE indexer.owner SET guardian = ${e.v.opt("guardian")} WHERE did = ${e.v.text("did")}`;
  },
  frozen: async (tx, e) => {
    await tx`UPDATE indexer.owner SET frozen = true, frozen_by = ${e.v.text("by")} WHERE did = ${e.v.text("did")}`;
  },
  unfrozen: async (tx, e) => {
    await tx`UPDATE indexer.owner SET frozen = false, frozen_by = NULL WHERE did = ${e.v.text("did")}`;
  },
  agent_added: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.agent (agent, did, label, expiry, caps, added_at, updated_height)
      VALUES (${v.text("agent")}, ${v.text("did")}, ${v.opt("label")}, ${v.num("expiry")}, ${tx.json(parseCaps(v.list("caps")))},
        ${e.time}, ${e.height}) ON CONFLICT (agent) DO NOTHING`;
  },
  agent_updated: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.agent SET label = ${v.opt("label")}, expiry = ${v.num("expiry")},
      caps = ${tx.json(parseCaps(v.list("caps")))}, updated_height = ${e.height} WHERE agent = ${v.text("agent")}`;
  },
  agent_services: async (tx, e) => {
    // `*` is any service, as for an agent that never named any.
    const services = e.v.list("services");
    const any = services.length === 1 && services[0] === "*";
    await tx`UPDATE indexer.agent SET services = ${any ? null : [...services]}, updated_height = ${e.height} WHERE agent = ${e.v.text("agent")}`;
  },
  agent_revoked: async (tx, e) => {
    await tx`UPDATE indexer.agent SET revoked = true, updated_height = ${e.height} WHERE agent = ${e.v.text("agent")}`;
  },

  // -------------------------------------------------------------- agents
  authorised: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.authorisation (agent, service_id, denom, did, max, expiry, active, updated_height)
      VALUES (${v.text("agent")}, ${v.text("service_id")}, ${v.text("denom")}, ${v.text("did")}, ${v.text("max")}, ${v.num("expiry")},
        true, ${e.height})
      ON CONFLICT (agent, service_id, denom) DO UPDATE SET max = EXCLUDED.max, expiry = EXCLUDED.expiry, active = true,
        updated_height = EXCLUDED.updated_height`;
    await addCounterparty(tx, v.text("did"), v.text("denom"), v.text("service_id"));
  },
  authorisation_revoked: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.authorisation SET active = false, updated_height = ${e.height}
      WHERE agent = ${v.text("agent")} AND service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  counterparty_removed: async (tx, e) => {
    // The book removes the service from the person's ordered list and keeps
    // the order of the rest, so close the gap the same way.
    const v = e.v;
    const did = v.text("did");
    const denom = v.text("denom");
    const rows = await tx<{ ordinal: number }[]>`DELETE FROM indexer.counterparty
      WHERE did = ${did} AND denom = ${denom} AND service_id = ${v.text("service_id")} RETURNING ordinal`;
    const removed = rows[0]?.ordinal;
    if (removed !== undefined) {
      await tx`UPDATE indexer.counterparty SET ordinal = ordinal - 1
        WHERE did = ${did} AND denom = ${denom} AND ordinal > ${removed}`;
    }
  },
  delegate_set: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.delegate (agent, delegate, did, expiry, active, updated_height)
      VALUES (${v.text("agent")}, ${v.text("delegate")}, ${v.text("did")}, ${v.num("expiry")}, true, ${e.height})
      ON CONFLICT (agent, delegate) DO UPDATE SET expiry = EXCLUDED.expiry, active = true, updated_height = EXCLUDED.updated_height`;
  },
  delegate_revoked: async (tx, e) => {
    await tx`UPDATE indexer.delegate SET active = false, updated_height = ${e.height}
      WHERE agent = ${e.v.text("agent")} AND delegate = ${e.v.text("delegate")}`;
  },

  // ----------------------------------------------------------- metering
  delivery_request: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.delivery SET request_hash = ${v.text("request_hash")}
      WHERE did = ${v.text("did")} AND service_id = ${v.text("service_id")} AND denom = ${v.text("denom")} AND seq = ${v.num("seq")}`;
  },
  delivery_recorded: async (tx, e) => {
    const v = e.v;
    const did = v.text("did");
    const serviceId = v.text("service_id");
    const denom = v.text("denom");
    const amount = v.text("amount");
    const fromPrepaid = v.text("from_prepaid");
    await tx`INSERT INTO indexer.tab (did, service_id, denom, first_delivery_at, updated_height)
      VALUES (${did}, ${serviceId}, ${denom}, ${e.time}, ${e.height})
      ON CONFLICT (did, service_id, denom) DO UPDATE SET first_delivery_at = COALESCE(indexer.tab.first_delivery_at, EXCLUDED.first_delivery_at)`;
    const tab = await tx<{ cum_total: string; cum_prepaid: string }[]>`
      UPDATE indexer.tab SET
        cum_total = cum_total + ${amount}::numeric,
        cum_prepaid = cum_prepaid + ${fromPrepaid}::numeric,
        prepaid = GREATEST(prepaid - ${fromPrepaid}::numeric, 0),
        last_seq = GREATEST(last_seq, ${v.num("seq")}),
        updated_height = ${e.height}
      WHERE did = ${did} AND service_id = ${serviceId} AND denom = ${denom}
      RETURNING cum_total::text, cum_prepaid::text`;
    const windows = await tx<{ settlement_window_secs: number; dispute_window_secs: number }[]>`
      SELECT settlement_window_secs, dispute_window_secs FROM indexer.service WHERE service_id = ${serviceId}`;
    const window = windows[0];
    await tx`
      INSERT INTO indexer.delivery (did, service_id, denom, seq, agent, tool, units, unit_price, amount, from_prepaid, nonce,
        claim_hash, at, settle_by, dispute_by, cum_total, cum_prepaid, state, height, tx_index, event_index, tx_hash)
      VALUES (${did}, ${serviceId}, ${denom}, ${v.num("seq")}, ${v.text("agent")}, ${v.text("tool")}, ${v.num("units")},
        ${v.text("unit_price")}, ${amount}, ${fromPrepaid}, ${v.num("nonce")}, ${v.text("claim_hash")}, ${e.time},
        ${window === undefined ? null : e.time + window.settlement_window_secs},
        ${window === undefined ? null : e.time + window.dispute_window_secs},
        ${tab[0]?.cum_total ?? amount}, ${tab[0]?.cum_prepaid ?? fromPrepaid}, 'open', ${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash})
      ON CONFLICT (did, service_id, denom, seq) DO NOTHING`;
    await recomputeOpen(tx, did, serviceId, denom, e.height);
    await tx`INSERT INTO indexer.agent_spent (agent, denom, spent) VALUES (${v.text("agent")}, ${denom}, ${amount})
      ON CONFLICT (agent, denom) DO UPDATE SET spent = indexer.agent_spent.spent + EXCLUDED.spent`;
    await tx`UPDATE indexer.authorisation SET spent = spent + ${amount}::numeric
      WHERE agent = ${v.text("agent")} AND service_id = ${serviceId} AND denom = ${denom}`;
  },
  delivery_rejected: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.rejection (height, tx_index, event_index, tx_hash, item_index, code, reason, agent, service_id, at)
      VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash}, ${v.num("index")}, ${v.num("code")}, ${v.text("reason")},
        ${v.opt("agent")}, ${v.opt("service_id")}, ${e.time}) ON CONFLICT DO NOTHING`;
  },

  // --------------------------------------------------------- settlement
  settled: async (tx, e) => {
    const v = e.v;
    const did = v.text("did");
    const serviceId = v.text("service_id");
    const denom = v.text("denom");
    const through = v.num("through_seq");
    const due = v.text("due");
    await tx`INSERT INTO indexer.settlement (height, tx_index, event_index, tx_hash, did, service_id, denom, from_seq, through_seq, due,
        to_service, fee, to_vault, to_prepaid, on_time, payer, settled_at)
      VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash}, ${did}, ${serviceId}, ${denom}, ${v.num("from_seq")}, ${through},
        ${due}, ${v.text("to_service")}, ${v.text("fee")}, ${v.text("to_vault")}, ${v.text("to_prepaid")}, ${v.bool("on_time")},
        ${v.text("payer")}, ${e.time}) ON CONFLICT DO NOTHING`;
    await tx`UPDATE indexer.delivery SET settled = true
      WHERE did = ${did} AND service_id = ${serviceId} AND denom = ${denom} AND seq <= ${through} AND NOT settled`;
    await tx`INSERT INTO indexer.tab (did, service_id, denom, updated_height) VALUES (${did}, ${serviceId}, ${denom}, ${e.height})
      ON CONFLICT (did, service_id, denom) DO NOTHING`;
    const tab = await tx<{ first_delivery_at: number | null }[]>`
      UPDATE indexer.tab SET settled_seq = GREATEST(settled_seq, ${through}), prepaid = prepaid + ${v.text("to_prepaid")}::numeric,
        updated_height = ${e.height}
      WHERE did = ${did} AND service_id = ${serviceId} AND denom = ${denom} RETURNING first_delivery_at`;
    await recomputeOpen(tx, did, serviceId, denom, e.height);
    await addCounterparty(tx, did, denom, serviceId);
    if (due !== "0") {
      const flags = await tx<{ curated: boolean; bonded: boolean }[]>`
        SELECT
          COALESCE((SELECT tier = 'curated' FROM indexer.service WHERE service_id = ${serviceId}), false) AS curated,
          COALESCE((SELECT free > 0 FROM indexer.bond WHERE service_id = ${serviceId} AND denom = ${denom}), false) AS bonded`;
      const ordinals = await tx<{ ordinal: number | null }[]>`SELECT max(ordinal) AS ordinal FROM indexer.history WHERE did = ${did} AND denom = ${denom}`;
      const ordinal = (ordinals[0]?.ordinal ?? -1) + 1;
      await tx`INSERT INTO indexer.history (did, denom, ring_index, ordinal, service_id, amount, settled_at, first_delivery_at, curated,
          bonded, on_time, height, tx_hash)
        VALUES (${did}, ${denom}, ${ordinal % HISTORY_RING}, ${ordinal}, ${serviceId}, ${due}, ${e.time}, ${tab[0]?.first_delivery_at ?? 0},
          ${flags[0]?.curated ?? false}, ${flags[0]?.bonded ?? false}, ${v.bool("on_time")}, ${e.height}, ${e.txHash})
        ON CONFLICT (did, denom, ring_index) DO UPDATE SET ordinal = EXCLUDED.ordinal, service_id = EXCLUDED.service_id,
          amount = EXCLUDED.amount, settled_at = EXCLUDED.settled_at, first_delivery_at = EXCLUDED.first_delivery_at,
          curated = EXCLUDED.curated, bonded = EXCLUDED.bonded, on_time = EXCLUDED.on_time, height = EXCLUDED.height,
          tx_hash = EXCLUDED.tx_hash`;
    }
    await recordPayment(tx, e, "settlement", v.text("payer"), await collectionOf(tx, serviceId, denom), denom, due);
  },
  prepaid: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.prepayment (height, tx_index, event_index, tx_hash, ref, payer, service_id, denom, amount, fee, at)
      VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash}, ${v.text("ref")}, ${v.text("payer")}, ${v.text("service_id")},
        ${v.text("denom")}, ${v.text("amount")}, ${v.text("fee")}, ${e.time}) ON CONFLICT DO NOTHING`;
    await recordPayment(tx, e, "prepayment", v.text("payer"), await collectionOf(tx, v.text("service_id"), v.text("denom")), v.text("denom"), v.text("amount"));
  },
  delinquent_marked: async (tx, e) => {
    const v = e.v;
    const k = disputeKey(e);
    await tx`INSERT INTO indexer.delinquency (height, tx_index, event_index, tx_hash, kind, did, service_id, denom, seq, marked_by, at)
      VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash}, 'marked', ${k.did}, ${k.serviceId}, ${k.denom}, ${k.seq},
        ${v.text("by")}, ${e.time}) ON CONFLICT DO NOTHING`;
    await tx`UPDATE indexer.tab SET delinquent_seq = ${k.seq}, updated_height = ${e.height}
      WHERE did = ${k.did} AND service_id = ${k.serviceId} AND denom = ${k.denom}`;
    await tx`UPDATE indexer.owner SET delinquent_tabs = delinquent_tabs + 1 WHERE did = ${k.did}`;
  },
  delinquent_cleared: async (tx, e) => {
    const k = disputeKey(e);
    await tx`INSERT INTO indexer.delinquency (height, tx_index, event_index, tx_hash, kind, did, service_id, denom, seq, at)
      VALUES (${e.height}, ${e.txIndex}, ${e.eventIndex}, ${e.txHash}, 'cleared', ${k.did}, ${k.serviceId}, ${k.denom}, ${k.seq}, ${e.time})
      ON CONFLICT DO NOTHING`;
    await tx`UPDATE indexer.tab SET delinquent_seq = NULL, updated_height = ${e.height}
      WHERE did = ${k.did} AND service_id = ${k.serviceId} AND denom = ${k.denom}`;
    await tx`UPDATE indexer.owner SET delinquent_tabs = GREATEST(delinquent_tabs - 1, 0) WHERE did = ${k.did}`;
  },
  history_recorded: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.history SET curated = ${v.bool("curated")}, bonded = ${v.bool("bonded")}
      WHERE did = ${v.text("did")} AND denom = ${v.text("denom")} AND ring_index = ${v.num("index")} AND service_id = ${v.text("service_id")}`;
  },
  limit_refreshed: async (tx, e) => {
    const v = e.v;
    await tx`INSERT INTO indexer.limit_cache (did, denom, tier, value, computed_at, height)
      VALUES (${v.text("did")}, ${v.text("denom")}, ${v.text("tier")}, ${v.text("limit")}, ${e.time}, ${e.height})
      ON CONFLICT (did, denom) DO UPDATE SET tier = EXCLUDED.tier, value = EXCLUDED.value, computed_at = EXCLUDED.computed_at,
        height = EXCLUDED.height`;
  },
  credit_returned: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.tab SET prepaid = 0, updated_height = ${e.height}
      WHERE did = ${v.text("did")} AND service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
  },
  financed: async (tx, e) => {
    const v = e.v;
    // The vault that financed it: the one whose advance is in the same transaction.
    const vault = e.txEvents.find((other) => other.name === "vault_advanced")?.contract ?? null;
    await tx`UPDATE indexer.tab SET financed_seq = GREATEST(financed_seq, ${v.num("through_seq")}),
      financed_by = COALESCE(${vault}, financed_by), updated_height = ${e.height}
      WHERE did = ${v.text("did")} AND service_id = ${v.text("service_id")} AND denom = ${v.text("denom")}`;
    await recordPayment(tx, e, "financing", vault, v.text("to"), v.text("denom"), v.text("paid"));
  },

  // ------------------------------------------------------------- disputes
  dispute_opened: async (tx, e) => {
    const v = e.v;
    const k = disputeKey(e);
    await tx`INSERT INTO indexer.dispute (did, service_id, denom, seq, amount, reason_hash, status, deadline, opened_at, tx_hash, updated_height)
      VALUES (${k.did}, ${k.serviceId}, ${k.denom}, ${k.seq}, ${v.text("amount")}, ${v.text("reason_hash")}, 'open', ${v.num("deadline")},
        ${e.time}, ${e.txHash}, ${e.height})
      ON CONFLICT (did, service_id, denom, seq) DO UPDATE SET amount = EXCLUDED.amount, reason_hash = EXCLUDED.reason_hash,
        contest_hash = NULL, status = 'open', deadline = EXCLUDED.deadline, opened_at = EXCLUDED.opened_at, resolved_by = NULL,
        resolved_at = NULL, paid_to = NULL, tx_hash = EXCLUDED.tx_hash, updated_height = EXCLUDED.updated_height`;
    await setDeliveryState(tx, e, "disputed");
  },
  dispute_accepted: async (tx, e) => {
    await resolveDispute(tx, e, "refunded", "service", await ownerMain(tx, e.v.text("did")));
  },
  dispute_contested: async (tx, e) => {
    const k = disputeKey(e);
    await tx`UPDATE indexer.dispute SET status = 'contested', contest_hash = ${e.v.text("reason_hash")}, deadline = ${e.v.num("deadline")},
      updated_height = ${e.height} WHERE did = ${k.did} AND service_id = ${k.serviceId} AND denom = ${k.denom} AND seq = ${k.seq}`;
    await setDeliveryState(tx, e, "contested");
  },
  dispute_escalated: async (tx, e) => {
    const k = disputeKey(e);
    await tx`UPDATE indexer.dispute SET status = 'escalated', deadline = ${e.v.num("deadline")}, updated_height = ${e.height}
      WHERE did = ${k.did} AND service_id = ${k.serviceId} AND denom = ${k.denom} AND seq = ${k.seq}`;
    await setDeliveryState(tx, e, "escalated");
  },
  dispute_ruled: async (tx, e) => {
    await resolveDispute(tx, e, e.v.bool("for_owner") ? "refunded" : "upheld", "curation", e.v.text("to"));
  },
  dispute_expired: async (tx, e) => {
    const outcome = e.v.text("outcome");
    if (outcome !== "refunded" && outcome !== "upheld" && outcome !== "split") throw new Error(`dispute outcome ${outcome} is not refunded, upheld or split`);
    await resolveDispute(tx, e, outcome, "deadline", e.v.text("to"));
  },
  // tab-book 0.6.0: the part of the escrow that went back comes off the
  // agent's spending, never below zero, as the book lowers it.
  dispute_refunded: async (tx, e) => {
    const v = e.v;
    await tx`UPDATE indexer.agent_spent SET spent = GREATEST(spent - ${v.text("amount")}::numeric, 0)
      WHERE agent = ${v.text("agent")} AND denom = ${v.text("denom")}`;
  },

  // ------------------------------------------------------------- terms and the cover pool (0.6.0)
  // The terms themselves are read from the book's config.
  book_terms_set: async () => {},
  cover_funded: async (tx, e) => {
    await setPool(tx, e);
  },
  cover_paid: async (tx, e) => {
    await setCovered(tx, e);
    await setPool(tx, e);
  },
  cover_refilled: async (tx, e) => {
    await setCovered(tx, e);
    await setPool(tx, e);
  },
} satisfies Handlers;
