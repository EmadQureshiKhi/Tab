/**
 * The reads behind both faces of the API: the unversioned routes the app, the
 * keeper and the published SDK use (`api.ts`), and the public `/v1`
 * (`v1/routes.ts`). One query and one view per resource; a face chooses the
 * envelope, the filters it offers and the page it cuts.
 *
 * A list method takes a page size and answers one row more when there is one,
 * so `page()` can tell whether another page follows.
 */

import { txLink } from "@tabai/chain";
import type { MeNetwork } from "@tabai/shared";

import type { Sql } from "./db.js";
import type { Position } from "./rows.js";
import type { IndexerStatus } from "./service.js";
import { DEFAULT_STREAM, readCursor } from "./store.js";

export type Row = Record<string, unknown>;

export const provenance = (network: MeNetwork, row: { height: number; tx_hash: string; tx_index?: number; event_index?: number }) => ({
  height: row.height,
  txHash: row.tx_hash,
  ...(row.tx_index === undefined ? {} : { txIndex: row.tx_index }),
  ...(row.event_index === undefined ? {} : { eventIndex: row.event_index }),
  explorer: txLink(network, row.tx_hash),
});

/** How far the index has read, and how far behind the chain that is. */
export interface IndexView {
  readonly lastHeight: number | null;
  readonly head: number | null;
  readonly lagBlocks: number | null;
}

export interface ReadDeps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  readonly status: () => IndexerStatus;
  readonly stream?: string;
}

export type Reads = ReturnType<typeof createReads>;

export function createReads(deps: ReadDeps) {
  const { sql, network } = deps;
  const stream = deps.stream ?? DEFAULT_STREAM;
  const from = (row: Row) => provenance(network, row as never);

  const eq = (column: string, value: string | undefined) => (value === undefined ? sql`true` : sql`${sql(column)} = ${value}`);
  const before = (after: Position | null) =>
    after === null ? sql`true` : sql`(height, tx_index, event_index) < (${after.height}, ${after.txIndex}, ${after.eventIndex})`;

  // -------------------------------------------------------------- columns

  const TAB_COLUMNS = () => sql`did, service_id, denom, last_seq, settled_seq, open::text, prepaid::text, cum_total::text, first_delivery_at,
    delinquent_seq, financed_seq, covered::text, updated_height`;

  // A dispute's credit part is its delivery's `from_prepaid` (zero for every dispute before tab-book 0.4.0).
  const DISPUTE_COLUMNS = () => sql`did, service_id, denom, seq, amount::text,
    COALESCE((SELECT dl.from_prepaid::text FROM indexer.delivery dl WHERE dl.did = dispute.did AND dl.service_id = dispute.service_id
      AND dl.denom = dispute.denom AND dl.seq = dispute.seq), '0') AS credit,
    reason_hash, contest_hash, status, deadline, opened_at, resolved_by, resolved_at, paid_to, tx_hash, updated_height`;

  const ROUND_COLUMNS = () => sql`round_id, creator, creator_did, region, min_kyc, denom, pool::text, approvers, quorum, approve_by, pay_by, refund_to, title,
    purpose_hash, mode, split_version, records_hash, draft_hash, split_hash, root, line_count, total::text, cursor, processed, done, paid::text, skipped::text,
    refunded::text, returned::text, approvals, status, created_at, created_height, updated_height, tree_version, top_hash, return_rule, funders`;

  // ---------------------------------------------------------------- views

  const changeView = (row: Row) => ({
    changeId: row["change_id"],
    target: row["target"],
    kind: row["kind"],
    proposer: row["proposer"],
    eta: row["eta"],
    body: row["body"],
    status: row["status"],
    queuedAt: row["queued_at"],
    queuedHeight: row["queued_height"],
    closedHeight: row["closed_height"],
    cancelledBy: row["cancelled_by"],
    expiresAt: row["expires_at"],
    dropReason: row["drop_reason"],
    supersededBy: row["superseded_by"],
  });

  const tabView = (t: Row) => ({
    did: t["did"],
    serviceId: t["service_id"],
    denom: t["denom"],
    lastSeq: t["last_seq"],
    settledSeq: t["settled_seq"],
    openAmount: t["open"],
    prepaid: t["prepaid"],
    cumTotal: t["cum_total"],
    firstDeliveryAt: t["first_delivery_at"],
    delinquent: t["delinquent_seq"] === null ? null : { seq: t["delinquent_seq"] },
    financedSeq: t["financed_seq"],
    // What the cover pool paid on the tab and has not had back (tab-book 0.6.0; zero on every tab before).
    covered: t["covered"],
    updatedHeight: t["updated_height"],
  });

  const deliveryView = (d: Row) => ({
    did: d["did"],
    serviceId: d["service_id"],
    denom: d["denom"],
    seq: d["seq"],
    agent: d["agent"],
    tool: d["tool"],
    units: d["units"],
    unitPrice: d["unit_price"],
    amount: d["amount"],
    fromPrepaid: d["from_prepaid"],
    nonce: d["nonce"],
    claimHash: d["claim_hash"],
    at: d["at"],
    settleBy: d["settle_by"],
    disputeBy: d["dispute_by"],
    cumTotal: d["cum_total"],
    cumPrepaid: d["cum_prepaid"],
    state: d["state"],
    settled: d["settled"],
    provenance: from(d),
  });

  const settlementView = (s: Row) => ({
    did: s["did"],
    serviceId: s["service_id"],
    denom: s["denom"],
    fromSeq: s["from_seq"],
    throughSeq: s["through_seq"],
    amount: s["due"],
    due: s["due"],
    toService: s["to_service"],
    fee: s["fee"],
    toVault: s["to_vault"],
    toPrepaid: s["to_prepaid"],
    onTime: s["on_time"],
    payer: s["payer"],
    settledAt: s["settled_at"],
    provenance: from(s),
  });

  const disputeView = (d: Row) => ({
    did: d["did"],
    serviceId: d["service_id"],
    denom: d["denom"],
    seq: d["seq"],
    amount: d["amount"],
    credit: d["credit"],
    reasonHash: d["reason_hash"],
    contestHash: d["contest_hash"],
    status: d["status"],
    deadline: d["deadline"],
    openedAt: d["opened_at"],
    resolvedBy: d["resolved_by"],
    resolvedAt: d["resolved_at"],
    paidTo: d["paid_to"],
    updatedHeight: d["updated_height"],
    provenance: provenance(network, { height: Number(d["updated_height"]), tx_hash: String(d["tx_hash"]) }),
  });

  const historyView = (r: Row) => ({
    ringIndex: r["ring_index"],
    ordinal: r["ordinal"],
    serviceId: r["service_id"],
    amount: r["amount"],
    settledAt: r["settled_at"],
    firstDeliveryAt: r["first_delivery_at"],
    curated: r["curated"],
    bonded: r["bonded"],
    onTime: r["on_time"],
    provenance: provenance(network, { height: Number(r["height"]), tx_hash: String(r["tx_hash"]) }),
  });

  const roundView = (r: Row) => ({
    roundId: r["round_id"],
    creator: r["creator"],
    creatorDid: r["creator_did"],
    region: r["region"],
    minKyc: r["min_kyc"],
    denom: r["denom"],
    pool: r["pool"],
    approvers: r["approvers"],
    quorum: r["quorum"],
    approveBy: r["approve_by"],
    payBy: r["pay_by"],
    refundTo: r["refund_to"],
    title: r["title"],
    purposeHash: r["purpose_hash"],
    mode: r["mode"],
    splitVersion: r["split_version"],
    recordsHash: r["records_hash"],
    draftHash: r["draft_hash"],
    splitHash: r["split_hash"],
    root: r["root"],
    lineCount: r["line_count"],
    total: r["total"],
    cursor: r["cursor"],
    paid: r["paid"],
    skipped: r["skipped"],
    refunded: r["refunded"],
    approvals: r["approvals"],
    processed: r["processed"],
    done: r["done"],
    returned: r["returned"],
    status: r["status"],
    createdAt: r["created_at"],
    createdHeight: r["created_height"],
    updatedHeight: r["updated_height"],
    treeVersion: r["tree_version"],
    topHash: r["top_hash"],
    returnRule: r["return_rule"],
    funders: r["funders"],
  });

  /** Agents with their caps and what each has spent of them, read together rather than one at a time. */
  const agentViews = async (rows: readonly Row[]) => {
    const spent = rows.length === 0 ? [] : await sql`SELECT agent, denom, spent::text FROM indexer.agent_spent WHERE agent IN ${sql(rows.map((row) => String(row["agent"])))}`;
    return rows.map((row) => ({
      agent: String(row["agent"]),
      did: row["did"],
      label: row["label"],
      expiry: row["expiry"],
      caps: (row["caps"] as { denom: string; maxSpend: string }[]).map((cap) => ({
        ...cap,
        spent: (spent.find((s) => s["agent"] === row["agent"] && s["denom"] === cap.denom)?.["spent"] as string | undefined) ?? "0",
      })),
      revoked: row["revoked"],
      // The services it may authorise (tab-book 0.6.0), or null for any service.
      services: row["services"] ?? null,
      addedAt: row["added_at"],
      updatedHeight: row["updated_height"],
    }));
  };

  // ---------------------------------------------------------------- reads

  return {
    sql,
    network,
    stream,
    views: { change: changeView, tab: tabView, dispute: disputeView, round: roundView },
    columns: { tab: TAB_COLUMNS, dispute: DISPUTE_COLUMNS, round: ROUND_COLUMNS },
    eq,
    from,

    async index(): Promise<IndexView> {
      const { head } = deps.status();
      const lastHeight = await readCursor(sql, stream);
      return { lastHeight, head, lagBlocks: head === null || lastHeight === null ? null : Math.max(0, head - lastHeight) };
    },

    async serviceIds(after: string | null, size: number, tier?: string): Promise<string[]> {
      return (
        await sql<{ service_id: string }[]>`SELECT service_id FROM indexer.service
          WHERE ${eq("tier", tier)} AND ${after === null ? sql`true` : sql`service_id > ${after}`} ORDER BY service_id LIMIT ${size + 1}`
      ).map((row) => row.service_id);
    },

    /** Services with their prices, Bonds and how their disputes ended. */
    async services(ids: readonly string[]) {
      if (ids.length === 0) return [];
      const services = await sql`SELECT * FROM indexer.service WHERE service_id IN ${sql([...ids])} ORDER BY service_id`;
      const prices = await sql`SELECT service_id, tool, denom, unit_price::text, set_height FROM indexer.price WHERE service_id IN ${sql([...ids])} ORDER BY tool, denom`;
      const bonds = await sql`SELECT service_id, denom, staked::text, withdrawn::text, taken::text, pending::text, notice_ends, free::text, updated_height
        FROM indexer.bond WHERE service_id IN ${sql([...ids])} ORDER BY denom`;
      const outcomes = await sql`SELECT service_id, status, count(*)::int AS n FROM indexer.dispute WHERE service_id IN ${sql([...ids])} GROUP BY service_id, status`;
      const disputeCount = (serviceId: unknown, ...statuses: string[]) =>
        outcomes.filter((o) => o["service_id"] === serviceId && statuses.includes(String(o["status"]))).reduce((sum, o) => sum + Number(o["n"]), 0);
      return services.map((s) => ({
        serviceId: s["service_id"],
        owner: s["owner"],
        ownerDid: s["owner_did"],
        operator: s["operator"],
        tier: s["tier"],
        paused: s["paused"],
        denoms: s["denoms"],
        collections: s["collections"],
        settlementWindowSecs: s["settlement_window_secs"],
        disputeWindowSecs: s["dispute_window_secs"],
        registeredAt: s["registered_at"],
        provenance: provenance(network, { height: s["registered_height"], tx_hash: s["tx_hash"] }),
        updatedHeight: s["updated_height"],
        // How its disputes ended: `split` is an escalated dispute curation never ruled on (tab-book 0.6.0).
        disputes: {
          open: disputeCount(s["service_id"], "open", "contested", "escalated"),
          refunded: disputeCount(s["service_id"], "refunded"),
          upheld: disputeCount(s["service_id"], "upheld"),
          split: disputeCount(s["service_id"], "split"),
        },
        prices: prices
          .filter((p) => p["service_id"] === s["service_id"])
          .map((p) => ({ tool: p["tool"], denom: p["denom"], unitPrice: p["unit_price"], setHeight: p["set_height"] })),
        bonds: bonds
          .filter((b) => b["service_id"] === s["service_id"])
          .map((b) => ({
            denom: b["denom"],
            deposited: b["staked"],
            staked: b["staked"],
            withdrawn: b["withdrawn"],
            taken: b["taken"],
            pending: b["pending"],
            noticeEnds: b["notice_ends"],
            free: b["free"],
            updatedHeight: b["updated_height"],
          })),
      }));
    },

    /** The changes queued for a service. The registry holds a bounded number per kind, and so does this. */
    async queuedChanges(serviceId: string) {
      return (await sql`SELECT * FROM indexer.pending_change WHERE target = ${serviceId} AND status = 'queued' ORDER BY change_id LIMIT 200`).map(changeView);
    },

    async owner(by: { readonly did: string } | { readonly address: string }) {
      const row = (await sql`SELECT * FROM indexer.owner WHERE ${"did" in by ? sql`did = ${by.did}` : sql`main = ${by.address}`}`)[0];
      if (row === undefined) return undefined;
      const agents = await sql<{ n: number }[]>`SELECT count(*)::bigint AS n FROM indexer.agent WHERE did = ${String(row["did"])} AND NOT revoked`;
      return {
        did: row["did"],
        main: row["main"],
        guardian: row["guardian"],
        frozen: row["frozen"],
        frozenBy: row["frozen_by"],
        registeredAt: row["registered_at"],
        registeredHeight: row["registered_height"],
        delinquentTabs: row["delinquent_tabs"],
        delinquent: Number(row["delinquent_tabs"]) > 0,
        activeAgents: agents[0]?.n ?? 0,
      };
    },

    /** A person's agents by address; without a size, all of them. */
    async agents(did: string, after: string | null = null, size?: number) {
      return agentViews(
        await sql`SELECT * FROM indexer.agent WHERE did = ${did} AND ${after === null ? sql`true` : sql`agent > ${after}`}
          ORDER BY agent ${size === undefined ? sql`` : sql`LIMIT ${size + 1}`}`,
      );
    },

    async agent(address: string) {
      const row = (await sql`SELECT * FROM indexer.agent WHERE agent = ${address}`)[0];
      if (row === undefined) return undefined;
      const authorisations = await sql`SELECT service_id, denom, max::text, spent::text, expiry, active, updated_height FROM indexer.authorisation
        WHERE agent = ${address} ORDER BY service_id, denom`;
      const delegates = await sql`SELECT delegate, expiry, active, updated_height FROM indexer.delegate WHERE agent = ${address} ORDER BY delegate`;
      return {
        ...((await agentViews([row]))[0] as Awaited<ReturnType<typeof agentViews>>[number]),
        authorisations: authorisations.map((a) => ({
          serviceId: a["service_id"],
          denom: a["denom"],
          max: a["max"],
          spent: a["spent"],
          expiry: a["expiry"],
          active: a["active"],
          updatedHeight: a["updated_height"],
        })),
        delegates: delegates.map((d) => ({ delegate: d["delegate"], expiry: d["expiry"], active: d["active"], updatedHeight: d["updated_height"] })),
      };
    },

    async tab(did: string, serviceId: string, denom: string) {
      const row = (await sql`SELECT ${TAB_COLUMNS()} FROM indexer.tab WHERE did = ${did} AND service_id = ${serviceId} AND denom = ${denom}`)[0];
      return row === undefined ? undefined : tabView(row);
    },

    /** A page of tabs in key order. One of `did` and `serviceId` is always given. */
    async tabs(
      filter: { did?: string | undefined; serviceId?: string | undefined; overdue?: boolean | undefined },
      after: readonly [did: string, serviceId: string, denom: string] | null,
      size: number,
    ): Promise<Row[]> {
      const overdue = filter.overdue === undefined ? sql`true` : filter.overdue ? sql`delinquent_seq IS NOT NULL` : sql`delinquent_seq IS NULL`;
      return sql`SELECT ${TAB_COLUMNS()} FROM indexer.tab
        WHERE ${eq("did", filter.did)} AND ${eq("service_id", filter.serviceId)} AND ${overdue}
          AND ${after === null ? sql`true` : sql`(did, service_id, denom) > (${after[0]}, ${after[1]}, ${after[2]})`}
        ORDER BY did, service_id, denom LIMIT ${size + 1}`;
    },

    /** Deliveries, newest first. */
    async deliveries(
      filter: { did?: string | undefined; agent?: string | undefined; serviceId?: string | undefined; denom?: string | undefined; state?: string | undefined },
      after: Position | null,
      size: number,
    ): Promise<Row[]> {
      return sql`SELECT did, service_id, denom, seq, agent, tool, units, unit_price::text, amount::text, from_prepaid::text, nonce,
          claim_hash, request_hash, at, settle_by, dispute_by, cum_total::text, cum_prepaid::text, state, settled, height, tx_index, event_index, tx_hash
        FROM indexer.delivery
        WHERE ${eq("did", filter.did)} AND ${eq("agent", filter.agent)} AND ${eq("service_id", filter.serviceId)} AND ${eq("denom", filter.denom)}
          AND ${eq("state", filter.state)} AND ${before(after)}
        ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT ${size + 1}`;
    },
    deliveryView,

    /** Settlements, newest first. */
    async settlements(
      filter: { did?: string | undefined; serviceId?: string | undefined; denom?: string | undefined; payer?: string | undefined },
      after: Position | null,
      size: number,
    ): Promise<Row[]> {
      return sql`SELECT height, tx_index, event_index, tx_hash, did, service_id, denom, from_seq, through_seq, due::text, to_service::text,
          fee::text, to_vault::text, to_prepaid::text, on_time, payer, settled_at
        FROM indexer.settlement
        WHERE ${eq("did", filter.did)} AND ${eq("service_id", filter.serviceId)} AND ${eq("denom", filter.denom)} AND ${eq("payer", filter.payer)}
          AND ${before(after)}
        ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT ${size + 1}`;
    },
    settlementView,

    /** Disputes, the newest opened first. */
    async disputes(
      filter: { did?: string | undefined; serviceId?: string | undefined; status?: string | undefined },
      after: readonly [openedAt: number, did: string, serviceId: string, denom: string, seq: number] | null,
      size: number,
    ): Promise<Row[]> {
      return sql`SELECT ${DISPUTE_COLUMNS()} FROM indexer.dispute
        WHERE ${eq("did", filter.did)} AND ${eq("service_id", filter.serviceId)} AND ${eq("status", filter.status)}
          AND ${after === null ? sql`true` : sql`(opened_at, did, service_id, denom, seq) < (${after[0]}, ${after[1]}, ${after[2]}, ${after[3]}, ${after[4]})`}
        ORDER BY opened_at DESC, did DESC, service_id DESC, denom DESC, seq DESC LIMIT ${size + 1}`;
    },

    /** The settlement records a person's credit limit is computed from: the newest 512 the book keeps, oldest first unless a page is asked for. */
    async history(did: string, denom: string, page?: { readonly after: number | null; readonly size: number }) {
      const columns = sql`ring_index, ordinal, service_id, amount::text, settled_at, first_delivery_at, curated, bonded, on_time, height, tx_hash`;
      const rows =
        page === undefined
          ? await sql`SELECT ${columns} FROM indexer.history WHERE did = ${did} AND denom = ${denom} ORDER BY ordinal`
          : await sql`SELECT ${columns} FROM indexer.history WHERE did = ${did} AND denom = ${denom}
              AND ${page.after === null ? sql`true` : sql`ordinal < ${page.after}`} ORDER BY ordinal DESC LIMIT ${page.size + 1}`;
      return rows.map(historyView);
    },

    async rounds(filter: { status?: string | undefined; creator?: string | undefined }, after: number | null, size: number): Promise<Row[]> {
      return sql`SELECT ${ROUND_COLUMNS()} FROM indexer.round
        WHERE ${eq("status", filter.status)} AND ${eq("creator", filter.creator)} AND ${after === null ? sql`true` : sql`round_id < ${after}`}
        ORDER BY round_id DESC LIMIT ${size + 1}`;
    },

    /** One round with the approvals of its current split and what each funder put in. */
    async round(id: number) {
      const row = (await sql`SELECT ${ROUND_COLUMNS()} FROM indexer.round WHERE round_id = ${id}`)[0];
      if (row === undefined) return undefined;
      const approvals = await sql`SELECT approver, did, approved_at, revoked, dropped_reason, height FROM indexer.approval
        WHERE round_id = ${id} AND split_version = ${Number(row["split_version"])} ORDER BY approved_at, approver`;
      // A pro rata round has at most 50 contributors, the creator included.
      const contributions = await sql`SELECT funder, amount::text, returned::text, returned_to, height FROM indexer.round_contribution
        WHERE round_id = ${id} ORDER BY funder LIMIT 50`;
      return {
        ...roundView(row),
        approvalsList: approvals.map((a) => ({ approver: a["approver"], did: a["did"], approvedAt: a["approved_at"], revoked: a["revoked"], droppedReason: a["dropped_reason"], height: a["height"] })),
        contributions: contributions.map((k) => ({ funder: k["funder"], amount: k["amount"], returned: k["returned"], returnedTo: k["returned_to"], height: k["height"] })),
      };
    },

    /**
     * A page of a round's current payout list by line. A round whose tree is
     * stored here lists every leaf; without it, a Merkle round lists only the
     * leaves the chain has processed, whose ME ID and note hash the chain's
     * events do not name.
     */
    async roundLines(
      round: { readonly roundId: number; readonly splitVersion: number; readonly root: string | null; readonly treeStored: boolean },
      after: number | null,
      size: number,
    ): Promise<Row[]> {
      const past = after ?? -1;
      return round.treeStored && round.root !== null
        ? sql`SELECT t.leaf_index AS line_index, t.address, t.did, t.amount::text, t.note_hash, COALESCE(l.state, 'pending') AS state,
              l.skip_reason, COALESCE(l.skip_count, 0) AS skip_count, l.settled_height AS height, l.tx_hash
            FROM indexer.round_tree_leaf t LEFT JOIN indexer.round_line l
              ON l.round_id = t.round_id AND l.split_version = t.split_version AND l.line_index = t.leaf_index
            WHERE t.round_id = ${round.roundId} AND t.split_version = ${round.splitVersion} AND t.root = ${round.root} AND t.leaf_index > ${past}
            ORDER BY t.leaf_index LIMIT ${size + 1}`
        : sql`SELECT line_index, address, did, amount::text, NULLIF(note_hash, 'unknown') AS note_hash, state, skip_reason, skip_count,
              settled_height AS height, tx_hash
            FROM indexer.round_line WHERE round_id = ${round.roundId} AND split_version = ${round.splitVersion} AND line_index > ${past}
            ORDER BY line_index LIMIT ${size + 1}`;
    },

    /**
     * Every line of a round's current split that names `address`, in both
     * modes, newest round first: lines-mode lines in any state, Merkle leaves
     * already paid or skipped (their rows come from the leaf events), and the
     * leaves of a stored tree for the round's current root that no claim has
     * reached yet (`pending`). A Merkle round whose tree is not stored here
     * shows only its processed leaves.
     */
    async receipts(address: string, after: { readonly round: number; readonly index: number } | null, size: number): Promise<Row[]> {
      return sql`SELECT x.round_id, x.line_index, x.amount::text AS amount, x.state, x.skip_reason, x.skip_count, x.height, x.tx_hash,
          r.split_version, r.mode, r.status, r.title, r.denom, r.pay_by
        FROM (
          SELECT l.round_id, l.line_index, l.amount, l.state, l.skip_reason, l.skip_count, l.settled_height AS height, l.tx_hash
            FROM indexer.round_line l JOIN indexer.round r ON r.round_id = l.round_id AND r.split_version = l.split_version
            WHERE l.address = ${address}
          UNION ALL
          SELECT t.round_id, t.leaf_index, t.amount, 'pending', NULL, 0, NULL, NULL
            FROM indexer.round_tree_leaf t
            JOIN indexer.round r ON r.round_id = t.round_id AND r.split_version = t.split_version AND r.root = t.root AND r.mode = 'merkle'
            WHERE t.address = ${address} AND NOT EXISTS (
              SELECT 1 FROM indexer.round_line l WHERE l.round_id = t.round_id AND l.split_version = t.split_version AND l.line_index = t.leaf_index)
        ) x JOIN indexer.round r ON r.round_id = x.round_id
        WHERE ${after === null ? sql`true` : sql`(x.round_id < ${after.round} OR (x.round_id = ${after.round} AND x.line_index > ${after.index}))`}
        ORDER BY x.round_id DESC, x.line_index ASC LIMIT ${size + 1}`;
    },
    // The transaction is the one that paid the line, or that last skipped it; a waiting line has none.
    receiptView: (r: Row) => ({
      roundId: Number(r["round_id"]),
      title: r["title"],
      mode: r["mode"],
      status: r["status"],
      denom: r["denom"],
      payBy: Number(r["pay_by"]),
      splitVersion: r["split_version"],
      index: r["line_index"],
      amount: r["amount"],
      state: r["state"],
      skipReason: r["state"] === "skipped" ? r["skip_reason"] : null,
      skipCount: r["skip_count"],
      provenance: r["state"] === "pending" || r["tx_hash"] === null || r["height"] === null ? null : from(r),
    }),
  };
}
