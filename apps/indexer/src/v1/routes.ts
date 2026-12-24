/**
 * The `/v1` routes: one entry per route says its path, parameters, answer,
 * price and how it is read. The mount (`index.ts`), the OpenAPI document
 * (`openapi.ts`) and the page for people (`page.ts`) are all built from this
 * list, so none of them can say something another does not.
 */

import { z } from "zod";

import type { ContractSet } from "../config.js";
import type { CreditView } from "../credit.js";
import { ANY_TYPE, isTypeFilter, MAX_FILTER_TYPES } from "../events.js";
import { feedCursor, feedTip, readFeed, readFeedCursor } from "../feed.js";
import { DEFAULT_PAGE_SIZE, keyCursor, MAX_INTEGER, MAX_PAGE_SIZE, page, positionCursor, readKeyCursor, readPositionCursor } from "../paging.js";
import type { Reads, Row } from "../reads.js";
import { problemRows } from "../store.js";
import { isSealedMerkle, projectedRound, storedClaim, storedDocumentText, treeStored, type ProjectedRound } from "../trees.js";
import { busy, missing, refuse, Remembered, unwrapResult } from "./http.js";
import * as s from "./schemas.js";

/** What the routes read from. */
export interface V1Context {
  readonly reads: Reads;
  readonly contracts: ContractSet;
  readonly credit: (did: string, denom: string) => Promise<CreditView>;
  readonly webhooks: { readonly enabled: boolean; readonly audience: string | null };
}

export interface Answer {
  readonly data: unknown;
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
}

/** Values that exist in this index, for the examples on the page for people. */
export interface Sample {
  readonly service: string;
  readonly did: string;
  readonly address: string;
  readonly agent: string;
  readonly denom: string;
  readonly tab: readonly [did: string, serviceId: string, denom: string];
  readonly round: string;
  readonly merkleRound: string;
  readonly leaf: string;
  readonly payee: string;
}

/** One route, as the mount, the document and the page read it. */
export interface Route {
  /** The operation's name in the OpenAPI document and in the client. */
  readonly id: string;
  readonly tag: "Network" | "Services" | "People" | "Billing" | "Rounds" | "Events";
  /** Under `/v1`, with its parameters in braces. */
  readonly path: string;
  readonly summary: string;
  readonly notes?: string;
  readonly params: z.ZodObject;
  readonly query: z.ZodObject;
  /** The whole answer. */
  readonly answer: z.ZodObject;
  /** Points one request takes from the client's minute (`limit.ts`). */
  readonly cost: number;
  /** Seconds a cache may keep the answer. */
  readonly maxAge: number;
  readonly example: (sample: Sample) => string;
  readonly handle: (params: never, query: never, context: V1Context) => Promise<Answer>;
}

interface Definition<P extends z.ZodObject, Q extends z.ZodObject> extends Omit<Route, "params" | "query" | "answer" | "handle" | "cost" | "maxAge"> {
  readonly params?: P;
  readonly query?: Q;
  readonly data: z.ZodType;
  readonly cost?: number;
  readonly maxAge?: number;
  /** A list that pages: takes `limit` and `after`, answers `nextCursor`. */
  readonly paged?: boolean;
  /** Fields the answer has beside `index`, `data` and `nextCursor`. */
  readonly extra?: Readonly<Record<string, z.ZodType>>;
  readonly handle: (params: z.output<P>, query: z.output<Q>, context: V1Context) => Promise<Answer>;
}

const nothing = z.strictObject({});

function route<P extends z.ZodObject = typeof nothing, Q extends z.ZodObject = typeof nothing>(definition: Definition<P, Q>): Route {
  const { data, paged = false, extra = {}, params = nothing, query = nothing, cost = 1, maxAge = 5, handle, ...rest } = definition;
  const answer = z
    .strictObject({
      index: s.Index,
      data,
      ...(paged ? { nextCursor: z.string().nullable().describe("Pass it as `after` for the next page; null on the last one.") } : {}),
      ...extra,
    })
    .meta({ id: `${definition.id[0]?.toUpperCase() ?? ""}${definition.id.slice(1)}Answer` });
  return { ...rest, params, query, answer, cost, maxAge, handle: handle as unknown as Route["handle"] };
}

// --------------------------------------------------------------- parameters

const LIMIT = z.int().min(1).max(MAX_PAGE_SIZE).optional().describe(`How many to answer, ${DEFAULT_PAGE_SIZE} unless given.`);
const AFTER = z.string().max(600).optional().describe("The `nextCursor` of the page before.");
const PAGE = { limit: LIMIT, after: AFTER };
const sizeOf = (query: { limit?: number | undefined }): number => query.limit ?? DEFAULT_PAGE_SIZE;

const ROUND = z.int().min(0).describe("The round's number.");

const compound = <T extends z.ZodType>(schema: T) => ({
  read(raw: string | undefined): z.output<T> | null {
    const key = unwrapResult(readKeyCursor(raw), "after");
    if (key === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(key);
    } catch {
      value = undefined;
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw refuse("after", "after is not a cursor of this list", "CURSOR_MALFORMED");
    return parsed.data;
  },
  write: (value: z.input<T>): string => keyCursor(JSON.stringify(value)),
});

const LINE = z.int().min(0).max(MAX_INTEGER);
const SERVICE_KEY = compound(s.ServiceId);
const AGENT_KEY = compound(s.Address);
const TAB_KEY = compound(z.tuple([s.Did, s.ServiceId, s.Denom]));
const DISPUTE_KEY = compound(z.tuple([z.int(), s.Did, s.ServiceId, s.Denom, z.int()]));
const HISTORY_KEY = compound(z.int());
const ROUND_KEY = compound(z.int());
const LINE_KEY = compound(LINE);
const RECEIPT_KEY = compound(z.tuple([z.int(), LINE]));

const positionOf = (row: Row): string => positionCursor({ height: Number(row["height"]), txIndex: Number(row["tx_index"]), eventIndex: Number(row["event_index"]) });
const cut = <T>(rows: readonly T[], size: number, cursorOf: (row: T) => string, view: (row: T) => unknown): Answer => {
  const { items, nextCursor } = page(rows, size, cursorOf);
  return { data: items.map(view), nextCursor };
};

// -------------------------------------------------------------------- views

type Traced = { readonly height: number; readonly txHash: string; readonly explorer: string };
/** Where a row comes from. The position inside the transaction is left out: an event's `id` carries it. */
const trace = ({ height, txHash, explorer }: Traced) => ({ height, txHash, explorer });
const traced = <T extends { readonly provenance: Traced }>(view: T) => ({ ...view, provenance: trace(view.provenance) });

type ServiceView = Awaited<ReturnType<Reads["services"]>>[number];
const serviceView = ({ bonds, ...service }: ServiceView) => ({
  ...traced(service),
  bonds: bonds.map(({ staked: _, ...bond }) => bond),
});

const agentView = ({ agent, ...rest }: Awaited<ReturnType<Reads["agents"]>>[number]) => ({ address: agent, ...rest });

const settlementView = (reads: Reads) => (row: Row) => {
  const { due: _, ...settlement } = reads.settlementView(row);
  return traced(settlement);
};

const roundView = ({ cursor: _cursor, refunded: _refunded, ...round }: ReturnType<Reads["views"]["round"]>) => round;

const sealedTree = async (reads: Reads, id: number): Promise<ProjectedRound & { readonly root: string }> => {
  const round = await projectedRound(reads.sql, id);
  if (round === undefined) throw missing("ROUND_NOT_FOUND", `there is no round ${id}`);
  if (!isSealedMerkle(round) || !(await treeStored(reads.sql, id, round.split_version, round.root))) {
    throw missing("TREE_NOT_FOUND", `round ${id} has no published tree for its current list here`);
  }
  return round as ProjectedRound & { readonly root: string };
};

const creditView = ({ evaluatedBetween: _between, indexHistory: _history, unavailable, ...credit }: CreditView) => ({
  ...credit,
  unavailable: unavailable === null ? null : { code: unavailable.code, message: unavailable.message },
});

// ------------------------------------------------------------------- totals

async function totals({ sql }: Reads): Promise<unknown> {
  const one = async (query: Promise<readonly Row[]>): Promise<Row> => (await query)[0] ?? {};
  const services = await one(sql`SELECT count(*)::int AS registered, count(*) FILTER (WHERE tier = 'curated')::int AS curated,
    count(*) FILTER (WHERE paused)::int AS paused FROM indexer.service`);
  const owners = await one(sql`SELECT count(*)::int AS n FROM indexer.owner`);
  const agents = await one(sql`SELECT count(*)::int AS registered, count(*) FILTER (WHERE NOT revoked)::int AS active FROM indexer.agent`);
  const deliveries = await sql`SELECT denom, count(*)::int AS n, sum(amount)::text AS amount FROM indexer.delivery GROUP BY denom ORDER BY denom`;
  const settlements = await sql`SELECT denom, count(*)::int AS n, sum(due)::text AS amount, sum(fee)::text AS fees FROM indexer.settlement GROUP BY denom ORDER BY denom`;
  const owed = await sql`SELECT denom, sum(open)::text AS amount FROM indexer.tab WHERE open > 0 GROUP BY denom ORDER BY denom`;
  const bonds = await sql`SELECT denom, sum(free)::text AS amount FROM indexer.bond WHERE free > 0 GROUP BY denom ORDER BY denom`;
  const disputes = await one(sql`SELECT count(*)::int AS opened, count(*) FILTER (WHERE status IN ('open', 'contested', 'escalated'))::int AS open,
    count(*) FILTER (WHERE status = 'refunded')::int AS refunded, count(*) FILTER (WHERE status = 'upheld')::int AS upheld,
    count(*) FILTER (WHERE status = 'split')::int AS split FROM indexer.dispute`);
  const rounds = await one(sql`SELECT count(*)::int AS created, count(*) FILTER (WHERE status = 'closed')::int AS closed,
    count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled FROM indexer.round`);
  const lines = await one(sql`SELECT count(*)::int AS n FROM indexer.payout`);
  const paid = await sql`SELECT denom, sum(paid)::text AS amount FROM indexer.round WHERE paid > 0 GROUP BY denom ORDER BY denom`;
  const amounts = (rows: readonly Row[]) => rows.map((row) => ({ denom: row["denom"], amount: row["amount"] }));
  const counted = (rows: readonly Row[]) => rows.reduce((sum, row) => sum + Number(row["n"]), 0);
  return {
    services,
    owners: owners["n"],
    agents,
    deliveries: { count: counted(deliveries), amounts: amounts(deliveries) },
    settlements: { count: counted(settlements), amounts: settlements.map((row) => ({ denom: row["denom"], amount: row["amount"], fees: row["fees"] })) },
    owed: amounts(owed),
    bonds: amounts(bonds),
    disputes,
    rounds: { ...rounds, linesPaid: lines["n"], paid: amounts(paid) },
  };
}

// ------------------------------------------------------------------- routes

/** Limits being checked against the chain at once; each takes about seven reads of the node. */
const MAX_CREDIT_CHECKS = 8;

/** Builds the list. The caches inside belong to one mount, so two APIs in one process share nothing. */
export function createRoutes(): readonly Route[] {
  const rememberedTotals = new Remembered<unknown>(60_000);
  const rememberedCredit = new Remembered<CreditView>(10_000, { max: 5_000 });

  return [
    route({
      id: "getStatus",
      tag: "Network",
      path: "/status",
      summary: "What this service reads and offers.",
      data: s.Status,
      example: () => "/status",
      handle: async (_params, _query, { reads, contracts, webhooks }) => ({
        data: {
          network: reads.network.key,
          contracts: {
            registry: contracts.registry ?? null,
            bond: contracts.bond ?? null,
            book: contracts.book ?? null,
            rounds: contracts.rounds ?? null,
            vault: contracts.vault ?? null,
          },
          eventsNotApplied: (await problemRows(reads.sql, 0)).count,
          webhooks,
        },
      }),
    }),
    route({
      id: "getTotals",
      tag: "Network",
      path: "/totals",
      summary: "The whole network in numbers.",
      notes: "Counted at most once a minute, so it can be up to a minute older than `index` says.",
      data: s.Totals,
      maxAge: 60,
      example: () => "/totals",
      handle: async (_params, _query, { reads }) => ({ data: await rememberedTotals.get("totals", () => totals(reads)) }),
    }),

    // ---------------------------------------------------------------- services
    route({
      id: "listServices",
      tag: "Services",
      path: "/services",
      summary: "Every service with its prices, Bonds and dispute record, by id.",
      query: z.strictObject({ tier: s.Tier.optional().describe("Only this tier."), ...PAGE }),
      data: z.array(s.Service),
      paged: true,
      example: () => "/services?tier=curated",
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        const { items, nextCursor } = page(await reads.serviceIds(SERVICE_KEY.read(query.after), size, query.tier), size, SERVICE_KEY.write);
        return { data: (await reads.services(items)).map(serviceView), nextCursor };
      },
    }),
    route({
      id: "getService",
      tag: "Services",
      path: "/services/{serviceId}",
      summary: "One service, with the changes queued for it.",
      params: z.strictObject({ serviceId: s.ServiceId }),
      data: s.ServiceDetail,
      example: (sample) => `/services/${sample.service}`,
      handle: async ({ serviceId }, _query, { reads }) => {
        const [service] = await reads.services([serviceId]);
        if (service === undefined) throw missing("SERVICE_NOT_FOUND", `there is no service ${serviceId}`);
        const changes = await reads.queuedChanges(serviceId);
        return {
          data: {
            ...serviceView(service),
            queuedChanges: changes.map(({ changeId, kind, proposer, eta, expiresAt, body, queuedAt, queuedHeight }) => ({
              changeId,
              kind,
              proposer,
              eta,
              expiresAt,
              body: body ?? null,
              queuedAt,
              queuedHeight,
            })),
          },
        };
      },
    }),

    // ------------------------------------------------------------------ people
    route({
      id: "getOwner",
      tag: "People",
      path: "/owners/{did}",
      summary: "A registered person, by their ME ID.",
      params: z.strictObject({ did: s.Did }),
      data: s.Owner,
      example: (sample) => `/owners/${encodeURIComponent(sample.did)}`,
      handle: async ({ did }, _query, { reads }) => ({ data: ownerView(await reads.owner({ did }), `no registered owner has the ME ID ${did}`) }),
    }),
    route({
      id: "getOwnerByAddress",
      tag: "People",
      path: "/owners/by-address/{address}",
      summary: "A registered person, by their main address.",
      params: z.strictObject({ address: s.Address }),
      data: s.Owner,
      example: (sample) => `/owners/by-address/${sample.address}`,
      handle: async ({ address }, _query, { reads }) => ({ data: ownerView(await reads.owner({ address }), `${address} is no registered owner's main address`) }),
    }),
    route({
      id: "listHistory",
      tag: "People",
      path: "/owners/{did}/history/{denom}",
      summary: "The settlements a person's credit limit is computed from, newest first.",
      params: z.strictObject({ did: s.Did, denom: s.Denom }),
      query: z.strictObject(PAGE),
      data: z.array(s.HistoryRecord),
      paged: true,
      example: (sample) => `/owners/${encodeURIComponent(sample.did)}/history/${sample.denom}`,
      handle: async ({ did, denom }, query, { reads }) => {
        const size = sizeOf(query);
        const rows = await reads.history(did, denom, { after: HISTORY_KEY.read(query.after), size });
        return cut(rows, size, (row) => HISTORY_KEY.write(Number(row.ordinal)), ({ ringIndex: _, ...record }) => ({ did, denom, ...traced(record) }));
      },
    }),
    route({
      id: "getCredit",
      tag: "People",
      path: "/owners/{did}/credit/{denom}",
      summary: "What a person may owe in one denom, checked against the book at the same block.",
      notes: "A read of the chain, so it costs more of the rate limit and is remembered for ten seconds. The limit is null, with the reason, whenever this service and the book do not agree.",
      params: z.strictObject({ did: s.Did, denom: s.Denom }),
      data: s.Credit,
      cost: 5,
      maxAge: 10,
      example: (sample) => `/owners/${encodeURIComponent(sample.did)}/credit/${sample.denom}`,
      handle: async ({ did, denom }, _query, { reads, credit }) => {
        if ((await reads.owner({ did })) === undefined) throw missing("OWNER_NOT_FOUND", `no registered owner has the ME ID ${did}`);
        const key = JSON.stringify([did, denom]);
        if (!rememberedCredit.has(key) && rememberedCredit.running >= MAX_CREDIT_CHECKS) {
          throw busy("CREDIT_BUSY", "too many limits are being checked against the chain at once; ask again in a moment", 2);
        }
        return { data: creditView(await rememberedCredit.get(key, () => credit(did, denom))) };
      },
    }),
    route({
      id: "listAgents",
      tag: "People",
      path: "/agents",
      summary: "A person's agents with their caps, by address.",
      query: z.strictObject({ did: s.Did, ...PAGE }),
      data: z.array(s.Agent),
      paged: true,
      example: (sample) => `/agents?did=${encodeURIComponent(sample.did)}`,
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        return cut(await reads.agents(query.did, AGENT_KEY.read(query.after), size), size, (agent) => AGENT_KEY.write(agent.agent), agentView);
      },
    }),
    route({
      id: "getAgent",
      tag: "People",
      path: "/agents/{address}",
      summary: "One agent, with the services it authorised and the keys that sign for it.",
      params: z.strictObject({ address: s.Address }),
      data: s.AgentDetail,
      example: (sample) => `/agents/${sample.agent}`,
      handle: async ({ address }, _query, { reads }) => {
        const agent = await reads.agent(address);
        if (agent === undefined) throw missing("AGENT_NOT_FOUND", `${address} is not a registered agent`);
        const { delegates, authorisations, ...rest } = agent;
        return { data: { ...agentView(rest), authorisations, delegates: delegates.map(({ delegate, ...entry }) => ({ publicKey: delegate, ...entry })) } };
      },
    }),

    // ----------------------------------------------------------------- billing
    route({
      id: "listTabs",
      tag: "Billing",
      path: "/tabs",
      summary: "The tabs of a person, of a service, or between the two.",
      notes: "Give `did`, `service` or both.",
      query: z.strictObject({
        did: s.Did.optional().describe("Whose tabs."),
        service: s.ServiceId.optional().describe("With which service."),
        overdue: z.boolean().optional().describe("Only tabs marked overdue, or only the others."),
        ...PAGE,
      }),
      data: z.array(s.Tab),
      paged: true,
      example: (sample) => `/tabs?service=${sample.tab[1]}`,
      handle: async (_params, query, { reads }) => {
        if (query.did === undefined && query.service === undefined) throw refuse("did", "give a did, a service or both", "FILTER_REQUIRED");
        const size = sizeOf(query);
        const rows = await reads.tabs({ did: query.did, serviceId: query.service, overdue: query.overdue }, TAB_KEY.read(query.after), size);
        return cut(rows, size, (row) => TAB_KEY.write([String(row["did"]), String(row["service_id"]), String(row["denom"])]), reads.views.tab);
      },
    }),
    route({
      id: "getTab",
      tag: "Billing",
      path: "/tabs/{did}/{serviceId}/{denom}",
      summary: "What one person owes one service in one denom.",
      params: z.strictObject({ did: s.Did, serviceId: s.ServiceId, denom: s.Denom }),
      data: s.Tab,
      example: ({ tab }) => `/tabs/${encodeURIComponent(tab[0])}/${tab[1]}/${tab[2]}`,
      handle: async ({ did, serviceId, denom }, _query, { reads }) => {
        const tab = await reads.tab(did, serviceId, denom);
        if (tab === undefined) throw missing("TAB_NOT_FOUND", `there is no tab for ${did} with ${serviceId} in ${denom}`);
        return { data: tab };
      },
    }),
    route({
      id: "listDeliveries",
      tag: "Billing",
      path: "/deliveries",
      summary: "The calls services recorded, newest first.",
      query: z.strictObject({
        did: s.Did.optional().describe("On this person's tabs."),
        service: s.ServiceId.optional().describe("By this service."),
        agent: s.Address.optional().describe("For this agent."),
        state: s.DeliveryState.optional().describe("In this state."),
        ...PAGE,
      }),
      data: z.array(s.Delivery),
      paged: true,
      example: (sample) => `/deliveries?service=${sample.service}&limit=10`,
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        const { did, agent, state, service } = query;
        const rows = await reads.deliveries({ did, agent, serviceId: service, state }, unwrapResult(readPositionCursor(query.after), "after"), size);
        return cut(rows, size, positionOf, (row) => ({ ...traced(reads.deliveryView(row)), requestHash: row["request_hash"] }));
      },
    }),
    route({
      id: "listSettlements",
      tag: "Billing",
      path: "/settlements",
      summary: "The payments of tabs, newest first.",
      query: z.strictObject({
        did: s.Did.optional().describe("Of this person's tabs."),
        service: s.ServiceId.optional().describe("To this service."),
        payer: s.Address.optional().describe("Paid by this address."),
        ...PAGE,
      }),
      data: z.array(s.Settlement),
      paged: true,
      example: () => "/settlements?limit=10",
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        const rows = await reads.settlements({ did: query.did, serviceId: query.service, payer: query.payer }, unwrapResult(readPositionCursor(query.after), "after"), size);
        return cut(rows, size, positionOf, settlementView(reads));
      },
    }),
    route({
      id: "listDisputes",
      tag: "Billing",
      path: "/disputes",
      summary: "Disputed deliveries, the newest opened first.",
      query: z.strictObject({
        did: s.Did.optional().describe("Opened by this person."),
        service: s.ServiceId.optional().describe("With this service."),
        status: s.DisputeStatus.optional().describe("In this status."),
        ...PAGE,
      }),
      data: z.array(s.Dispute),
      paged: true,
      example: () => "/disputes",
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        const rows = await reads.disputes({ did: query.did, serviceId: query.service, status: query.status }, DISPUTE_KEY.read(query.after), size);
        return cut(
          rows,
          size,
          (row) => DISPUTE_KEY.write([Number(row["opened_at"]), String(row["did"]), String(row["service_id"]), String(row["denom"]), Number(row["seq"])]),
          (row) => traced(reads.views.dispute(row)),
        );
      },
    }),

    // ------------------------------------------------------------------ rounds
    route({
      id: "listRounds",
      tag: "Rounds",
      path: "/rounds",
      summary: "Payout rounds, newest first.",
      query: z.strictObject({ status: s.RoundStatus.optional().describe("In this status."), creator: s.Address.optional().describe("Created by this address."), ...PAGE }),
      data: z.array(s.Round),
      paged: true,
      example: () => "/rounds",
      handle: async (_params, query, { reads }) => {
        const size = sizeOf(query);
        const rows = await reads.rounds({ status: query.status, creator: query.creator }, ROUND_KEY.read(query.after), size);
        return cut(rows, size, (row) => ROUND_KEY.write(Number(row["round_id"])), (row) => roundView(reads.views.round(row)));
      },
    }),
    route({
      id: "getRound",
      tag: "Rounds",
      path: "/rounds/{roundId}",
      summary: "One round, with its approvals and its funders.",
      params: z.strictObject({ roundId: ROUND }),
      data: s.RoundDetail,
      example: (sample) => `/rounds/${sample.round}`,
      handle: async ({ roundId }, _query, { reads }) => {
        const round = await reads.round(roundId);
        if (round === undefined) throw missing("ROUND_NOT_FOUND", `there is no round ${roundId}`);
        const { approvalsList, contributions, ...rest } = round;
        const sealed = await projectedRound(reads.sql, roundId);
        const stored = sealed !== undefined && isSealedMerkle(sealed) && (await treeStored(reads.sql, roundId, sealed.split_version, sealed.root));
        return { data: { ...roundView(rest), treeStored: stored, approvalList: approvalsList, contributions } };
      },
    }),
    route({
      id: "listRoundLines",
      tag: "Rounds",
      path: "/rounds/{roundId}/lines",
      summary: "A round's current payout list, line by line, with what has been paid.",
      notes: "For a Merkle round whose tree is not published here (`treeStored` is false), only the lines already paid or skipped are listed.",
      params: z.strictObject({ roundId: ROUND }),
      query: z.strictObject(PAGE),
      data: z.array(s.RoundLine),
      paged: true,
      example: (sample) => `/rounds/${sample.round}/lines`,
      handle: async ({ roundId }, query, { reads }) => {
        const size = sizeOf(query);
        const round = await projectedRound(reads.sql, roundId);
        if (round === undefined) throw missing("ROUND_NOT_FOUND", `there is no round ${roundId}`);
        const denom = (await reads.sql<{ denom: string }[]>`SELECT denom FROM indexer.round WHERE round_id = ${roundId}`)[0]?.denom;
        const stored = isSealedMerkle(round) && (await treeStored(reads.sql, roundId, round.split_version, round.root));
        const rows = await reads.roundLines({ roundId, splitVersion: round.split_version, root: round.root, treeStored: stored }, LINE_KEY.read(query.after), size);
        return cut(rows, size, (row) => LINE_KEY.write(Number(row["line_index"])), (row) => ({
          roundId,
          splitVersion: round.split_version,
          index: row["line_index"],
          address: row["address"],
          did: row["did"],
          amount: row["amount"],
          denom,
          noteHash: row["note_hash"],
          state: row["state"],
          skipReason: row["state"] === "skipped" ? row["skip_reason"] : null,
          skipCount: row["skip_count"],
          provenance: row["state"] === "pending" || row["tx_hash"] === null || row["height"] === null ? null : trace(reads.from(row)),
        }));
      },
    }),
    route({
      id: "getRoundTree",
      tag: "Rounds",
      path: "/rounds/{roundId}/tree",
      summary: "A Merkle round's whole published payout list, as the file its hash is computed from.",
      notes: "Can be several megabytes; page `lines` instead unless you check the hash yourself.",
      params: z.strictObject({ roundId: ROUND }),
      data: s.RoundTree,
      cost: 20,
      maxAge: 60,
      example: (sample) => `/rounds/${sample.merkleRound}/tree`,
      handle: async ({ roundId }, _query, { reads }) => {
        const round = await sealedTree(reads, roundId);
        return { data: JSON.parse((await storedDocumentText(reads.sql, roundId, round.split_version, round.root)) as string) };
      },
    }),
    route({
      id: "getRoundClaim",
      tag: "Rounds",
      path: "/rounds/{roundId}/claims/{address}",
      summary: "An address's line in a Merkle round, with the proof that claims it.",
      notes: "Anyone may send the claim; the money goes to the address.",
      params: z.strictObject({ roundId: ROUND, address: s.Address }),
      data: s.RoundClaim,
      example: (sample) => `/rounds/${sample.merkleRound}/claims/${sample.leaf}`,
      handle: async ({ roundId, address }, _query, { reads }) => {
        const { sql } = reads;
        const round = await sealedTree(reads, roundId);
        const claim = await storedClaim(sql, round, address);
        if (claim === undefined) throw missing("LEAF_NOT_FOUND", `${address} has no line in round ${roundId}`);
        const line = (
          await sql<{ state: string; skip_reason: string | null }[]>`SELECT state, skip_reason FROM indexer.round_line
            WHERE round_id = ${roundId} AND split_version = ${round.split_version} AND line_index = ${claim.index}`
        )[0];
        const denom = (await sql<{ denom: string }[]>`SELECT denom FROM indexer.round WHERE round_id = ${roundId}`)[0]?.denom;
        return {
          data: {
            roundId,
            splitVersion: round.split_version,
            root: round.root,
            lineCount: round.line_count,
            denom,
            state: line?.state ?? "pending",
            skipReason: line?.state === "skipped" ? line.skip_reason : null,
            claim,
          },
        };
      },
    }),
    route({
      id: "listReceipts",
      tag: "Rounds",
      path: "/payees/{address}/receipts",
      summary: "Every round line that names an address, newest round first.",
      params: z.strictObject({ address: s.Address }),
      query: z.strictObject(PAGE),
      data: z.array(s.Receipt),
      paged: true,
      example: (sample) => `/payees/${sample.payee}/receipts`,
      handle: async ({ address }, query, { reads }) => {
        const size = sizeOf(query);
        const after = RECEIPT_KEY.read(query.after);
        const rows = await reads.receipts(address, after === null ? null : { round: after[0], index: after[1] }, size);
        return cut(rows, size, (row) => RECEIPT_KEY.write([Number(row["round_id"]), Number(row["line_index"])]), (row) => {
          const { status, provenance, ...receipt } = reads.receiptView(row);
          return { ...receipt, roundStatus: status, provenance: provenance === null ? null : trace(provenance) };
        });
      },
    }),

    // ------------------------------------------------------------------ events
    route({
      id: "listEvents",
      tag: "Events",
      path: "/events",
      summary: "Everything that happened, oldest first, for a project that keeps up by polling.",
      notes:
        "Keep `nextCursor` and pass it as `after` next time: you will miss nothing and see nothing twice. It is always given, also when nothing is new. " +
        "A page can be empty while `hasMore` is true, because a rare filter is looked for a stretch at a time. " +
        "Events come in the order this index learned of them, which is the chain's order except when it finds one late. " +
        "`FEED_RESET` (409) means the index was built again: read from the start and skip the ids you already have.",
      query: z.strictObject({
        after: AFTER.describe("The last `nextCursor` (or an event's `cursor`). Leave it out for the first event ever, or pass `latest` to begin with what happens next."),
        type: z
          .string()
          .max(1000)
          .optional()
          .describe(`Types separated by commas, up to ${MAX_FILTER_TYPES}: \`settlement.recorded\`, or a family such as \`round.*\`.`),
        service: s.ServiceId.optional().describe("About this service."),
        did: s.Did.optional().describe("About this person."),
        round: ROUND.optional().describe("About this round."),
        limit: LIMIT,
      }),
      data: z.array(s.Event),
      extra: {
        nextCursor: z.string().describe("Pass it as `after` next time."),
        hasMore: z.boolean().describe("There is more to read now; ask again at once."),
      },
      maxAge: 0,
      example: () => "/events?type=settlement.recorded,round.*&limit=10",
      handle: async (_params, query, { reads }) => {
        const types = readTypes(query.type);
        const tip = await feedTip(reads.sql);
        const after = unwrapResult(readFeedCursor(query.after, tip), "after");
        const feed = await readFeed(reads.sql, reads.network, tip, after, { types, service: query.service, did: query.did, round: query.round }, sizeOf(query));
        return { data: feed.events.map((item) => item.event), nextCursor: feedCursor(tip.generation, feed.through), hasMore: feed.hasMore };
      },
    }),
  ];
}

function ownerView(owner: Awaited<ReturnType<Reads["owner"]>>, none: string) {
  if (owner === undefined) throw missing("OWNER_NOT_FOUND", none);
  const { main, ...rest } = owner;
  return { address: main, ...rest };
}

function readTypes(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw === "") return [];
  const types = [...new Set(raw.split(",").map((type) => type.trim()))];
  if (types.length > MAX_FILTER_TYPES) throw refuse("type", `at most ${MAX_FILTER_TYPES} types`);
  const unknown = types.find((type) => !isTypeFilter(type));
  if (unknown !== undefined) throw refuse("type", `${JSON.stringify(unknown.slice(0, 60))} is no event type, no family such as round.*, and not ${ANY_TYPE}`);
  return types;
}
