/**
 * The read API (Hono, port 44020).
 *
 * Every route but two is a read over public chain facts, and nothing is
 * authenticated, so rate limiting belongs at the deployment's edge. The two
 * that write:
 *
 * - `POST /rounds/:roundId/tree` stores the published tree of a Merkle-mode
 *   round, and nothing else: a `TreeDocument` of at most 25 MB, accepted only
 *   for a round the index already shows sealed in Merkle mode, and only when
 *   the tree rebuilt from its lines has exactly that round's sealed root, line
 *   count, total and split version. The root commits to every leaf, so the
 *   one tree that can be stored for a sealed split is the one the round pays;
 *   a caller can neither change what the round pays nor what any other
 *   route answers (no projection reads the stored trees). It is refused
 *   cheaply: by the declared size, then by the round's indexed state, before
 *   the body is read or any tree is rebuilt.
 * - `POST /tick`, present only with `INDEXER_INGEST=request`: one ingestion
 *   tick, guarded by `INDEXER_TICK_SECRET`.
 *
 * Every answer carries `index` (how far the index has read), except the tree
 * routes, which answer in the shapes the app and the keeper read; every row
 * carries the height and transaction hash it came from, so any answer can be
 * checked against a node. Failures are `{ error: { category, code, message } }`
 * under the category's HTTP status, the shape the SDK's read client parses.
 *
 * | Route | Answers |
 * | --- | --- |
 * | `GET /health` (also `/healthz`), `GET /readyz` | liveness with the last indexed height and lag; readiness |
 * | `GET /services`, `/services/:id` | services with prices, Bonds and queued changes |
 * | `GET /changes` | queued, applied, cancelled and dropped registry changes |
 * | `GET /config` | the registry's applied config (timelock, curation, Tab contracts), and vaults set or proposed |
 * | `GET /owners/:did`, `/owners/by-address/:address` | an owner |
 * | `GET /owners/:did/agents`, `/agents/:address` | agents with caps, spend, authorisations, delegates |
 * | `GET /owners/:did/tabs`, `/tabs/:did/:serviceId/:denom` | tabs |
 * | `GET /owners/:did/history/:denom` | the book's settlement records, as indexed |
 * | `GET /owners/:did/credit/:denom` | the credit limit, served only when the chain agrees |
 * | `GET /deliveries`, `/settlements`, `/prepayments`, `/rejections`, `/delinquency` | feeds, newest first |
 * | `GET /disputes` | disputes and their deadlines |
 * | `GET /rounds`, `/rounds/:id`, `/rounds/:id/lines`, `/rounds/:id/payouts` | payout rounds (both modes; a Merkle round's lines are its processed leaves) |
 * | `POST /rounds/:id/tree`, `GET /rounds/:id/tree` | a Merkle round's published tree: store one that matches the sealed root; the stored one |
 * | `GET /rounds/:id/claims/:address` | an address's leaf of the stored tree, with its proof and state |
 * | `GET /payees/:address/receipts` | every line and Merkle leaf that names an address, across rounds: paid, skipped or waiting |
 * | `GET /payments?from=&to=` | payments between two addresses, newest first, whether there was one before, and the first |
 * | `GET /run-records` | Tab transactions with their events and explorer links |
 * | `GET /keeper/overdue`, `/keeper/disputes`, `/keeper/rounds`, `/keeper/limits` | the keeper's candidates (hints; the keeper checks the chain) |
 * | `GET /keeper/vault-hooks`, `/keeper/vault-services?vault=`, `/keeper/vault-refunds?vault=` | the keeper's Tab Vault candidates: held hooks, services the vault dealt with, won disputes on financed deliveries with no loss booked |
 */

import { createHash, timingSafeEqual } from "node:crypto";

import { Hono, type Context } from "hono";
import { txLink } from "@tabai/chain";
import {
  httpStatusOf,
  isDenom,
  isMeAddress,
  isServiceId,
  readTreeDocument,
  TREE_DOCUMENT_VERSION,
  TREE_DOCUMENT_VERSION_V2,
  treeMatchesRound,
  type MeNetwork,
  type Result,
  type TabError,
} from "@tabai/shared";

import { computeCredit } from "./credit.js";
import { schemaVersion, type Sql } from "./db.js";
import { isPlainText, keyCursor, MAX_INTEGER, page, positionCursor, readKeyCursor, readPageSize, readPositionCursor } from "./paging.js";
import type { TickReport } from "./ingest.js";
import { createReads, provenance } from "./reads.js";
import type { IndexerStatus } from "./service.js";
import type { CreditChain } from "./source.js";
import { DEFAULT_STREAM, problemRows, readCursor } from "./store.js";
import { isSealedMerkle, projectedRound, storedClaim, storedDocumentText, storeTree, treeStored } from "./trees.js";
import { createV1, reportAs, type V1Deps } from "./v1/index.js";

export interface ApiDeps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  readonly status: () => IndexerStatus;
  /** The chain reader for the credit cross-check; absent, every limit is withheld with the reason. */
  readonly credit?: CreditChain | undefined;
  readonly stream?: string;
  /**
   * One ingestion tick on request (`POST /tick`), guarded by `secret`. Absent,
   * the route does not exist: the process ingests on its own loop.
   */
  readonly tick?: { readonly secret: string; readonly run: () => Promise<TickReport | null> } | undefined;
  /** The clock the keeper feeds default to, unix seconds. */
  readonly now?: () => number;
  /** Where an unexpected failure is reported; the caller only learns that there was one. */
  readonly report?: (error: unknown, path: string) => void;
  /** The public face at `/v1`; its own settings, with this API's database and network unless it names others. */
  readonly v1?: Partial<V1Deps> | undefined;
}

export const ROUTES = [
  "/health",
  "/healthz",
  "/readyz",
  "/services",
  "/services/:serviceId",
  "/changes",
  "/config",
  "/owners/:did",
  "/owners/by-address/:address",
  "/owners/:did/agents",
  "/owners/:did/tabs",
  "/owners/:did/history/:denom",
  "/owners/:did/credit/:denom",
  "/agents/:address",
  "/tabs",
  "/tabs/:did/:serviceId/:denom",
  "/cover",
  "/deliveries",
  "/settlements",
  "/prepayments",
  "/rejections",
  "/delinquency",
  "/disputes",
  "/rounds",
  "/rounds/:roundId",
  "/rounds/:roundId/lines",
  "/rounds/:roundId/payouts",
  "/rounds/:roundId/tree",
  "/rounds/:roundId/claims/:address",
  "/payees/:address/receipts",
  "/payments",
  "/run-records",
  "/keeper/overdue",
  "/keeper/disputes",
  "/keeper/rounds",
  "/keeper/limits",
  "/keeper/vault-hooks",
  "/keeper/vault-services",
  "/keeper/vault-refunds",
] as const;

/** The largest tree document `POST /rounds/:roundId/tree` reads. */
export const MAX_TREE_BYTES = 25 * 1024 * 1024;

/** Reads a request body as UTF-8 text, or `null` as soon as it passes `max` bytes. */
async function readLimited(request: Request, max: number): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** The header fields a tree document states, or why it states none. */
function statedTree(body: unknown): { round_id: unknown; split_version: unknown; root: unknown; line_count: unknown; total: unknown } | string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "the tree document is not a JSON object";
  const doc = body as Record<string, unknown>;
  if (doc["v"] !== TREE_DOCUMENT_VERSION && doc["v"] !== TREE_DOCUMENT_VERSION_V2) {
    return `the tree document is neither ${TREE_DOCUMENT_VERSION} nor ${TREE_DOCUMENT_VERSION_V2}`;
  }
  const lines = doc["lines"];
  if (!Array.isArray(lines)) return "the tree document has no lines";
  if (lines.length !== doc["line_count"]) return `the tree document lists ${lines.length} lines and states ${String(doc["line_count"])}`;
  return { round_id: doc["round_id"], split_version: doc["split_version"], root: doc["root"], line_count: doc["line_count"], total: doc["total"] };
}

/** The canonical text of a posted document, as `documentText` writes a tree, without rebuilding it. */
function canonicalText(body: unknown): string | undefined {
  const doc = body as Record<string, unknown>;
  const rows: unknown[] = [];
  for (const raw of doc["lines"] as unknown[]) {
    if (typeof raw !== "object" || raw === null) return undefined;
    const line = raw as Record<string, unknown>;
    rows.push({ address: line["address"], did: line["did"], amount: line["amount"], note_hash: line["note_hash"] });
  }
  return JSON.stringify({
    v: doc["v"],
    round_id: doc["round_id"],
    split_version: doc["split_version"],
    root: doc["root"],
    line_count: doc["line_count"],
    total: doc["total"],
    lines: rows,
  });
}

class BadRequest extends Error {
  readonly error: TabError;

  constructor(error: TabError) {
    super(error.message);
    this.error = error;
  }
}

const invalid = (field: string, message: string): TabError => ({ category: "VALIDATION", code: `${field.toUpperCase()}_INVALID`, message, retryable: false, details: { field } });
const notFound = (code: string, message: string): TabError => ({ category: "NOT_FOUND", code, message, retryable: false });

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();
/** Constant-time comparison over digests, so neither the secret's content nor its length leaks. */
export const sameSecret = (supplied: string, expected: string): boolean => timingSafeEqual(digest(supplied), digest(expected));

const fail = (c: Context, error: TabError): Response =>
  c.json({ error: { category: error.category, code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } }, httpStatusOf(error) as 400);

const unwrap = <T>(result: Result<T>): T => {
  if (!result.ok) throw new BadRequest(result.error);
  return result.value;
};

type Kind = "did" | "service" | "denom" | "address" | "uint" | "state";

function param(raw: string | undefined, kind: Kind, field: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const okay =
    kind === "did"
      ? raw.trim().length > 0 && raw.length <= 256 && isPlainText(raw)
      : kind === "service"
        ? isServiceId(raw)
        : kind === "denom"
          ? isDenom(raw)
          : kind === "address"
            ? isMeAddress(raw)
            : kind === "uint"
              ? /^\d{1,15}$/.test(raw)
              : /^[a-z_]{1,32}$/.test(raw);
  if (!okay) throw new BadRequest(invalid(field, `${field} is not a valid ${kind === "uint" ? "whole number" : kind}`));
  return raw;
}

const required = (raw: string | undefined, kind: Kind, field: string): string => {
  const value = param(raw, kind, field);
  if (value === undefined) throw new BadRequest(invalid(field, `${field} is required`));
  return value;
};

export function createApi(deps: ApiDeps): Hono {
  const app = new Hono();
  const sql = deps.sql;
  const stream = deps.stream ?? DEFAULT_STREAM;
  const report = deps.report ?? reportAs("read_failed");
  const nowSeconds = deps.now ?? (() => Math.floor(Date.now() / 1000));

  const reads = createReads(deps);
  const { index, eq, views, columns } = reads;

  // Everything outsiders may build on is under /v1, with its own errors, limits and browser access. Nothing below changes for it.
  app.route("/v1", createV1({ sql, network: deps.network, status: deps.status, credit: deps.credit, stream, ...deps.v1 }));

  app.onError((error, c) => {
    if (error instanceof BadRequest) return fail(c, error.error);
    report(error, c.req.path);
    return fail(c, { category: "INTERNAL", code: "READ_FAILED", message: "the read failed; try again", retryable: true });
  });

  app.get("/", (c) =>
    c.json({
      service: "tab-indexer",
      description: "Read API over Tab's contracts on ME Network; a credit limit is served only where the chain agrees at the same height.",
      chainId: deps.network.chainId,
      routes: ROUTES,
    }),
  );

  // ---------------------------------------------------------------- health

  // `/health` is the same answer: some hosts (Cloud Run's front end) answer `/healthz` themselves.
  const health = async (c: Context) => {
    const status = deps.status();
    let database: "ok" | "unreachable" = "ok";
    let lastHeight: number | null = null;
    let problems = 0;
    let schema = 0;
    try {
      lastHeight = await readCursor(sql, stream);
      problems = (await problemRows(sql, 0)).count;
      schema = await schemaVersion(sql);
    } catch {
      database = "unreachable";
    }
    // Events in the log that are not applied make the answer degraded: a projection may be missing them.
    const healthy = database === "ok" && status.consecutiveFailures === 0 && problems === 0;
    return c.json({
      status: healthy ? "ok" : "degraded",
      chainId: deps.network.chainId,
      chain: status.chain,
      database,
      schemaVersion: schema,
      index: { lastHeight, head: status.head, lagBlocks: status.head === null || lastHeight === null ? null : Math.max(0, status.head - lastHeight) },
      eventsNotApplied: problems,
      indexer: status,
    });
  };
  app.get("/health", health);
  app.get("/healthz", health);

  // ------------------------------------------------------------ tick on request

  const tick = deps.tick;
  if (tick !== undefined) {
    let running: Promise<TickReport | null> | null = null;
    app.post("/tick", async (c) => {
      const bearer = c.req.header("authorization");
      const supplied = bearer !== undefined && /^bearer\s+/i.test(bearer) ? bearer.replace(/^bearer\s+/i, "").trim() : c.req.header("x-indexer-secret");
      if (supplied === undefined || !sameSecret(supplied, tick.secret)) {
        return fail(c, { category: "AUTHORISATION", code: "SECRET_MISMATCH", message: "the tick secret is missing or wrong", retryable: false });
      }
      // A tick asked for while one runs joins it rather than racing it for the cursor.
      running ??= tick.run().finally(() => {
        running = null;
      });
      const report = await running;
      if (report === null) {
        const last = deps.status().lastError;
        return fail(c, { category: "UNAVAILABLE", code: last?.code ?? "TICK_FAILED", message: last?.message ?? "the tick failed", retryable: true });
      }
      return c.json(report);
    });
  }

  app.get("/readyz", async (c) => {
    const status = deps.status();
    let reachable = true;
    try {
      await sql`SELECT 1`;
    } catch {
      reachable = false;
    }
    const ready = reachable && status.primed;
    return c.json({ ready, databaseReachable: reachable, primed: status.primed, lastHeight: status.lastHeight, lastError: status.lastError }, ready ? 200 : 503);
  });

  // -------------------------------------------------------------- services

  app.get("/services", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readKeyCursor(c.req.query("cursor")));
    if (after !== null && !isServiceId(after)) throw new BadRequest(invalid("cursor", "the cursor does not name a service"));
    const ids = await reads.serviceIds(after, size);
    const cut = page(ids, size, keyCursor);
    return c.json({ index: await index(), services: await reads.services(cut.items), nextCursor: cut.nextCursor });
  });

  app.get("/services/:serviceId", async (c) => {
    const id = required(c.req.param("serviceId"), "service", "serviceId");
    const [service] = await reads.services([id]);
    if (service === undefined) return fail(c, notFound("SERVICE_NOT_FOUND", `no service ${id} has been registered`));
    return c.json({ index: await index(), service: { ...service, pendingChanges: await reads.queuedChanges(id) } });
  });

  app.get("/changes", async (c) => {
    const target = param(c.req.query("serviceId"), "service", "serviceId") ?? (c.req.query("target") === "config" ? "config" : undefined);
    const status = param(c.req.query("status"), "state", "status");
    const rows = await sql`SELECT * FROM indexer.pending_change
      WHERE ${target === undefined ? sql`true` : sql`target = ${target}`} AND ${status === undefined ? sql`true` : sql`status = ${status}`}
      ORDER BY change_id DESC LIMIT 200`;
    return c.json({ index: await index(), changes: rows.map(views.change) });
  });

  // ---------------------------------------------------------------- owners

  app.get("/owners/by-address/:address", async (c) => {
    const address = required(c.req.param("address"), "address", "address");
    const owner = await reads.owner({ address });
    if (owner === undefined) return fail(c, notFound("OWNER_NOT_FOUND", `${address} is not a registered owner's main address`));
    return c.json({ index: await index(), owner });
  });

  app.get("/owners/:did", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    const owner = await reads.owner({ did });
    if (owner === undefined) return fail(c, notFound("OWNER_NOT_FOUND", `no owner has registered ${did}`));
    return c.json({ index: await index(), owner });
  });

  app.get("/owners/:did/agents", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    return c.json({ index: await index(), did, agents: await reads.agents(did) });
  });

  app.get("/agents/:address", async (c) => {
    const address = required(c.req.param("address"), "address", "address");
    const agent = await reads.agent(address);
    if (agent === undefined) return fail(c, notFound("AGENT_NOT_FOUND", `${address} is not a registered agent`));
    return c.json({ index: await index(), agent });
  });

  // ------------------------------------------------------------------ tabs

  // A service's tabs, or a person's, and whether each is marked overdue: what a service may claim cover for.
  app.get("/tabs", async (c) => {
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const did = param(c.req.query("did"), "did", "did");
    const delinquent = c.req.query("delinquent");
    if (delinquent !== undefined && delinquent !== "true" && delinquent !== "false") throw new BadRequest(invalid("delinquent", "delinquent is true or false"));
    if (serviceId === undefined && did === undefined) throw new BadRequest(invalid("serviceId", "name a serviceId or a did"));
    const size = unwrap(readPageSize(c.req.query("limit")));
    const rows = await sql`SELECT ${columns.tab()} FROM indexer.tab
      WHERE ${eq("service_id", serviceId)} AND ${eq("did", did)}
        AND ${delinquent === "true" ? sql`delinquent_seq IS NOT NULL` : delinquent === "false" ? sql`delinquent_seq IS NULL` : sql`true`}
      ORDER BY did, service_id, denom LIMIT ${size}`;
    return c.json({ index: await index(), tabs: rows.map(views.tab) });
  });

  // The cover pool per denom as its last event left it, and what covered tabs still owe it. The pool's share of each
  // protocol fee has no event, so between events the book's cover_pool query holds more: read the amount there.
  app.get("/cover", async (c) => {
    const pools = await sql`SELECT denom, amount::text, height FROM indexer.cover_pool ORDER BY denom`;
    const owed = await sql`SELECT denom, count(*)::int AS tabs, sum(covered)::text AS owed FROM indexer.tab WHERE covered > 0 GROUP BY denom ORDER BY denom`;
    const denoms = [...new Set([...pools.map((p) => String(p["denom"])), ...owed.map((o) => String(o["denom"]))])].sort();
    return c.json({
      index: await index(),
      pools: denoms.map((denom) => {
        const pool = pools.find((p) => p["denom"] === denom);
        const back = owed.find((o) => o["denom"] === denom);
        return { denom, atLastEvent: pool?.["amount"] ?? "0", height: pool?.["height"] ?? null, coveredTabs: back?.["tabs"] ?? 0, owedBack: back?.["owed"] ?? "0" };
      }),
    });
  });

  app.get("/owners/:did/tabs", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    const rows = await sql`SELECT ${columns.tab()} FROM indexer.tab WHERE did = ${did} ORDER BY service_id, denom`;
    return c.json({ index: await index(), did, tabs: rows.map(views.tab) });
  });

  app.get("/tabs/:did/:serviceId/:denom", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    const serviceId = required(c.req.param("serviceId"), "service", "serviceId");
    const denom = required(c.req.param("denom"), "denom", "denom");
    const tab = await reads.tab(did, serviceId, denom);
    if (tab === undefined) return fail(c, notFound("TAB_NOT_FOUND", `there is no tab for ${did} with ${serviceId} in ${denom}`));
    return c.json({ index: await index(), tab });
  });

  app.get("/owners/:did/history/:denom", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    const denom = required(c.req.param("denom"), "denom", "denom");
    return c.json({ index: await index(), did, denom, records: await reads.history(did, denom) });
  });

  app.get("/owners/:did/credit/:denom", async (c) => {
    const did = required(c.req.param("did"), "did", "did");
    const denom = required(c.req.param("denom"), "denom", "denom");
    return c.json({ index: await index(), credit: await computeCredit(sql, deps.credit, did, denom, stream) });
  });

  // ----------------------------------------------------------------- feeds

  const positionAfter = (after: { height: number; txIndex: number; eventIndex: number } | null) =>
    after === null ? sql`true` : sql`(height, tx_index, event_index) < (${after.height}, ${after.txIndex}, ${after.eventIndex})`;
  const cursorOf = (row: Record<string, unknown>) =>
    positionCursor({ height: Number(row["height"]), txIndex: Number(row["tx_index"]), eventIndex: Number(row["event_index"]) });

  app.get("/deliveries", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readPositionCursor(c.req.query("cursor")));
    const did = param(c.req.query("did"), "did", "did");
    const agent = param(c.req.query("agent"), "address", "agent");
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const denom = param(c.req.query("denom"), "denom", "denom");
    const state = param(c.req.query("state"), "state", "state");
    const cut = page(await reads.deliveries({ did, agent, serviceId, denom, state }, after, size), size, cursorOf);
    return c.json({ index: await index(), deliveries: cut.items.map(reads.deliveryView), nextCursor: cut.nextCursor });
  });

  app.get("/settlements", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readPositionCursor(c.req.query("cursor")));
    const did = param(c.req.query("did"), "did", "did");
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const denom = param(c.req.query("denom"), "denom", "denom");
    const payer = param(c.req.query("payer"), "address", "payer");
    const cut = page(await reads.settlements({ did, serviceId, denom, payer }, after, size), size, cursorOf);
    return c.json({ index: await index(), settlements: cut.items.map(reads.settlementView), nextCursor: cut.nextCursor });
  });

  app.get("/prepayments", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readPositionCursor(c.req.query("cursor")));
    const ref = c.req.query("ref");
    if (ref !== undefined && (ref.length === 0 || ref.length > 256 || !isPlainText(ref))) throw new BadRequest(invalid("ref", "ref must be 1 to 256 characters, none of them a control character"));
    const payer = param(c.req.query("payer"), "address", "payer");
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const rows = await sql`SELECT height, tx_index, event_index, tx_hash, ref, payer, service_id, denom, amount::text, fee::text, at
      FROM indexer.prepayment WHERE ${eq("ref", ref)} AND ${eq("payer", payer)} AND ${eq("service_id", serviceId)} AND ${positionAfter(after)}
      ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT ${size + 1}`;
    const cut = page(rows, size, cursorOf);
    return c.json({
      index: await index(),
      prepayments: cut.items.map((p) => ({
        ref: p["ref"],
        payer: p["payer"],
        serviceId: p["service_id"],
        denom: p["denom"],
        amount: p["amount"],
        fee: p["fee"],
        at: p["at"],
        provenance: provenance(deps.network, p as never),
      })),
      nextCursor: cut.nextCursor,
    });
  });

  app.get("/rejections", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readPositionCursor(c.req.query("cursor")));
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const agent = param(c.req.query("agent"), "address", "agent");
    const rows = await sql`SELECT * FROM indexer.rejection WHERE ${eq("service_id", serviceId)} AND ${eq("agent", agent)} AND ${positionAfter(after)}
      ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT ${size + 1}`;
    const cut = page(rows, size, cursorOf);
    return c.json({
      index: await index(),
      rejections: cut.items.map((r) => ({
        itemIndex: r["item_index"],
        code: r["code"],
        reason: r["reason"],
        agent: r["agent"],
        serviceId: r["service_id"],
        at: r["at"],
        provenance: provenance(deps.network, r as never),
      })),
      nextCursor: cut.nextCursor,
    });
  });

  app.get("/delinquency", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readPositionCursor(c.req.query("cursor")));
    const did = param(c.req.query("did"), "did", "did");
    const rows = await sql`SELECT * FROM indexer.delinquency WHERE ${eq("did", did)} AND ${positionAfter(after)}
      ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT ${size + 1}`;
    const cut = page(rows, size, cursorOf);
    return c.json({
      index: await index(),
      delinquency: cut.items.map((r) => ({
        kind: r["kind"],
        did: r["did"],
        serviceId: r["service_id"],
        denom: r["denom"],
        seq: r["seq"],
        markedBy: r["marked_by"],
        at: r["at"],
        provenance: provenance(deps.network, r as never),
      })),
      nextCursor: cut.nextCursor,
    });
  });

  // -------------------------------------------------------------- disputes

  app.get("/disputes", async (c) => {
    const did = param(c.req.query("did"), "did", "did");
    const serviceId = param(c.req.query("serviceId"), "service", "serviceId");
    const status = param(c.req.query("status"), "state", "status");
    const size = unwrap(readPageSize(c.req.query("limit")));
    const rows = await sql`SELECT ${columns.dispute()} FROM indexer.dispute
      WHERE ${eq("did", did)} AND ${eq("service_id", serviceId)} AND ${eq("status", status)}
      ORDER BY opened_at DESC, did, service_id, denom, seq LIMIT ${size}`;
    return c.json({ index: await index(), disputes: rows.map(views.dispute) });
  });

  // ---------------------------------------------------------------- rounds

  app.get("/rounds", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const status = param(c.req.query("status"), "state", "status");
    const creator = param(c.req.query("creator"), "address", "creator");
    const after = unwrap(readKeyCursor(c.req.query("cursor")));
    if (after !== null && !/^\d{1,15}$/.test(after)) throw new BadRequest(invalid("cursor", "the cursor does not name a round"));
    const rows = await reads.rounds({ status, creator }, after === null ? null : Number(after), size);
    const cut = page(rows, size, (row) => keyCursor(String(row["round_id"])));
    return c.json({ index: await index(), rounds: cut.items.map(views.round), nextCursor: cut.nextCursor });
  });

  const roundId = (c: Context): number => Number(required(c.req.param("roundId"), "uint", "roundId"));

  app.get("/rounds/:roundId", async (c) => {
    const id = roundId(c);
    const round = await reads.round(id);
    if (round === undefined) return fail(c, notFound("ROUND_NOT_FOUND", `there is no round ${id}`));
    return c.json({ index: await index(), round });
  });

  app.get("/rounds/:roundId/lines", async (c) => {
    const id = roundId(c);
    const version = param(c.req.query("splitVersion"), "uint", "splitVersion");
    if (Number(version) > MAX_INTEGER) throw new BadRequest(invalid("splitVersion", "splitVersion is not a valid whole number"));
    const current = (await sql<{ split_version: number; mode: string }[]>`SELECT split_version, mode FROM indexer.round WHERE round_id = ${id}`)[0];
    if (current === undefined) return fail(c, notFound("ROUND_NOT_FOUND", `there is no round ${id}`));
    const splitVersion = version === undefined ? current.split_version : Number(version);
    const rows = await sql`SELECT line_index, address, did, amount::text, note_hash, state, skip_reason, skip_count, settled_height, tx_hash FROM indexer.round_line
      WHERE round_id = ${id} AND split_version = ${splitVersion} ORDER BY line_index`;
    return c.json({
      index: await index(),
      roundId: id,
      mode: current.mode,
      splitVersion,
      // A Merkle round's lines are only its processed leaves (did and note hash unknown to the log); its tree is at /rounds/:id/tree.
      lines: rows.map((l) => ({
        index: l["line_index"],
        address: l["address"],
        did: l["did"],
        amount: l["amount"],
        noteHash: l["note_hash"],
        state: l["state"],
        skipReason: l["skip_reason"],
        skipCount: l["skip_count"],
        settledHeight: l["settled_height"],
        txHash: l["tx_hash"],
      })),
    });
  });

  app.get("/rounds/:roundId/payouts", async (c) => {
    const id = roundId(c);
    const rows = await sql`SELECT split_version, line_index, address, amount::text, height, tx_hash, at FROM indexer.payout WHERE round_id = ${id}
      ORDER BY line_index`;
    return c.json({
      index: await index(),
      roundId: id,
      payouts: rows.map((p) => ({
        splitVersion: p["split_version"],
        index: p["line_index"],
        address: p["address"],
        amount: p["amount"],
        at: p["at"],
        provenance: provenance(deps.network, p as never),
      })),
    });
  });

  // ------------------------------------------------------- Merkle trees

  const treeConflict = (c: Context, code: string, message: string): Response =>
    fail(c, { category: "CONFLICT", code, message, retryable: code === "ROUND_NOT_SEALED" });
  const tooLarge = (c: Context): Response =>
    c.json(
      {
        error: {
          category: "VALIDATION",
          code: "TREE_TOO_LARGE",
          message: `a tree document is at most ${MAX_TREE_BYTES} bytes`,
          details: { field: "body", max: MAX_TREE_BYTES },
        },
      },
      413,
    );
  const badTree = (c: Context, message: string): Response => fail(c, invalid("tree", message));

  app.post("/rounds/:roundId/tree", async (c) => {
    const id = roundId(c);
    // 1. The declared size, before anything is read.
    const declared = c.req.header("content-length");
    if (declared !== undefined && (!/^\d{1,12}$/.test(declared) || Number(declared) > MAX_TREE_BYTES)) return tooLarge(c);
    // 2. The round as indexed, before the body is read.
    const round = await projectedRound(sql, id);
    if (round === undefined) return fail(c, notFound("ROUND_NOT_FOUND", `there is no round ${id}`));
    if (round.mode !== "merkle") return treeConflict(c, "ROUND_NOT_MERKLE", `round ${id} is in ${round.mode} mode; only a Merkle-mode round has a tree`);
    if (!isSealedMerkle(round)) {
      return treeConflict(c, "ROUND_NOT_SEALED", `round ${id} has no sealed tree for split version ${round.split_version} in the index yet`);
    }
    // 3. The body, never past the limit (a chunked body has no declared size).
    const text = await readLimited(c.req.raw, MAX_TREE_BYTES);
    if (text === null) return tooLarge(c);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return badTree(c, "the body is not JSON");
    }
    // 4. What the document states, against the sealed round, before any hashing.
    const stated = statedTree(body);
    if (typeof stated === "string") return badTree(c, stated);
    // The version the document names must be the one the round sealed.
    const sealedDocument = round.tree_version === 2 ? TREE_DOCUMENT_VERSION_V2 : TREE_DOCUMENT_VERSION;
    if ((body as Record<string, unknown>)["v"] !== sealedDocument) {
      return treeConflict(c, "TREE_MISMATCH", `the tree document is not ${sealedDocument}, the version round ${id} sealed`);
    }
    const sealed = { round_id: id, split_version: round.split_version, root: round.root, line_count: round.line_count, total: round.total };
    for (const field of ["round_id", "split_version", "root", "line_count", "total"] as const) {
      if (stated[field] !== sealed[field]) {
        return treeConflict(c, "TREE_MISMATCH", `the tree's ${field} is ${String(stated[field])}; round ${id} sealed ${String(sealed[field])}`);
      }
    }
    const answer = (stored: boolean) =>
      c.json({ stored, round_id: id, split_version: round.split_version, root: round.root, line_count: round.line_count }, stored ? 201 : 200);
    // 5. Already stored: the same tree again (its canonical form equals the stored document) or a refusal.
    // Once stored, nothing else can match: a tree that rebuilds to the sealed root has exactly the stored lines
    // (the root commits to every leaf), so other lines are refused without rebuilding them.
    const storedText = await storedDocumentText(sql, id, round.split_version, round.root);
    if (storedText !== undefined) {
      return canonicalText(body) === storedText
        ? answer(false)
        : badTree(c, "the tree's lines differ from the tree stored for this sealed root, so they cannot rebuild to it");
    }
    // 6. Rebuild from the lines; the rebuilt tree must be the sealed one.
    const tree = readTreeDocument(body);
    if (!tree.ok) return badTree(c, tree.error.message);
    const sealedRound = {
      id,
      split_version: round.split_version,
      root: round.root,
      line_count: round.line_count,
      total: round.total,
      tree_version: round.tree_version,
    };
    if (!treeMatchesRound(tree.value, sealedRound)) {
      return treeConflict(c, "TREE_MISMATCH", `the tree does not rebuild to round ${id}'s sealed root, line count, total and split version`);
    }
    return answer(await storeTree(sql, tree.value));
  });

  app.get("/rounds/:roundId/tree", async (c) => {
    const id = roundId(c);
    const round = await projectedRound(sql, id);
    if (round === undefined) return fail(c, notFound("ROUND_NOT_FOUND", `there is no round ${id}`));
    if (!isSealedMerkle(round)) return fail(c, notFound("TREE_NOT_FOUND", `round ${id} has no sealed tree for its current split version`));
    const document = await storedDocumentText(sql, id, round.split_version, round.root);
    if (document === undefined) return fail(c, notFound("TREE_NOT_FOUND", `no tree is stored for round ${id}'s sealed root yet`));
    return c.body(document, 200, { "content-type": "application/json; charset=utf-8" });
  });

  app.get("/rounds/:roundId/claims/:address", async (c) => {
    const id = roundId(c);
    const address = required(c.req.param("address"), "address", "address");
    const round = await projectedRound(sql, id);
    if (round === undefined) return fail(c, notFound("ROUND_NOT_FOUND", `there is no round ${id}`));
    if (!isSealedMerkle(round) || !(await treeStored(sql, id, round.split_version, round.root))) {
      return fail(c, notFound("TREE_NOT_FOUND", `no tree is stored for round ${id}'s current split version`));
    }
    const claim = await storedClaim(sql, round, address);
    if (claim === undefined) return fail(c, notFound("LEAF_NOT_FOUND", `${address} has no leaf in round ${id}'s tree`));
    const line = (
      await sql<{ state: "pending" | "paid" | "skipped"; skip_reason: string | null }[]>`SELECT state, skip_reason FROM indexer.round_line
        WHERE round_id = ${id} AND split_version = ${round.split_version} AND line_index = ${claim.index}`
    )[0];
    return c.json({
      round_id: id,
      split_version: round.split_version,
      root: round.root,
      line_count: round.line_count,
      index: claim.index,
      claim,
      state: line?.state ?? "pending",
      reason: line?.state === "skipped" ? line.skip_reason : null,
    });
  });

  // ------------------------------------------------------ receipts by payee

  app.get("/payees/:address/receipts", async (c) => {
    const address = required(c.req.param("address"), "address", "address");
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readKeyCursor(c.req.query("cursor")));
    const position = after === null ? null : /^(\d{1,15}):(\d{1,9})$/.exec(after);
    if (after !== null && position === null) throw new BadRequest(invalid("cursor", "the cursor does not name a receipt"));
    const afterReceipt = position === null ? null : { round: Number(position[1]), index: Number(position[2]) };
    const rows = await reads.receipts(address, afterReceipt, size);
    const cut = page(rows, size, (row) => keyCursor(`${String(row["round_id"])}:${String(row["line_index"])}`));
    return c.json({
      index: await index(),
      address,
      receipts: cut.items.map(reads.receiptView),
      nextCursor: cut.nextCursor,
    });
  });

  // ---------------------------------------------------------------- config

  app.get("/config", async (c) => {
    const registry = await sql`SELECT key, value, change_id, height FROM indexer.registry_config ORDER BY key`;
    const vaults = await sql`SELECT contract, vault, height FROM indexer.vault_link ORDER BY contract`;
    const proposals = await sql`SELECT contract, vault, proposed_by, accept_after, status, cancelled_by, height FROM indexer.vault_proposal ORDER BY contract`;
    return c.json({
      index: await index(),
      registry: Object.fromEntries(registry.map((r) => [r["key"], { value: r["value"], changeId: r["change_id"], height: r["height"] }])),
      vaults: vaults.map((v) => ({ contract: v["contract"], vault: v["vault"], height: v["height"] })),
      vaultProposals: proposals.map((p) => ({
        contract: p["contract"],
        vault: p["vault"],
        proposedBy: p["proposed_by"],
        acceptAfter: p["accept_after"],
        status: p["status"],
        cancelledBy: p["cancelled_by"],
        height: p["height"],
      })),
    });
  });

  // -------------------------------------------------------------- payments

  app.get("/payments", async (c) => {
    const from = required(c.req.query("from"), "address", "from");
    const to = required(c.req.query("to"), "address", "to");
    const size = unwrap(readPageSize(c.req.query("limit")));
    // Newest first, honouring `limit`; `first` is the earliest payment whatever the page.
    const rows = await sql`SELECT height, tx_index, event_index, tx_hash, kind, denom, amount::text, at FROM indexer.payment
      WHERE from_address = ${from} AND to_address = ${to} ORDER BY height DESC, tx_index DESC, event_index DESC, line DESC LIMIT ${size}`;
    const earliest = await sql`SELECT tx_hash, at FROM indexer.payment WHERE from_address = ${from} AND to_address = ${to}
      ORDER BY height, tx_index, event_index, line LIMIT 1`;
    return c.json({
      index: await index(),
      from,
      to,
      paidBefore: earliest.length > 0,
      first: earliest[0] === undefined ? null : { at: earliest[0]["at"], txHash: earliest[0]["tx_hash"] },
      payments: rows.map((p) => ({ kind: p["kind"], denom: p["denom"], amount: p["amount"], at: p["at"], provenance: provenance(deps.network, p as never) })),
    });
  });

  // ----------------------------------------------------------- run records

  app.get("/run-records", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const after = unwrap(readKeyCursor(c.req.query("cursor")));
    const kind = param(c.req.query("kind"), "state", "kind");
    const contract = param(c.req.query("contract"), "address", "contract");
    let before: [number, number] | null = null;
    if (after !== null) {
      const match = /^(\d{1,15}):(\d{1,9})$/.exec(after);
      if (match === null) throw new BadRequest(invalid("cursor", "the cursor does not name a transaction"));
      before = [Number(match[1]), Number(match[2])];
    }
    const txs = await sql`SELECT height, tx_index, tx_hash, min(block_time) AS time, array_agg(name ORDER BY event_index) AS events,
        array_agg(DISTINCT contract) AS contracts, count(*) FILTER (WHERE problem IS NOT NULL)::int AS not_applied
      FROM indexer.raw_event
      WHERE ${before === null ? sql`true` : sql`(height, tx_index) < (${before[0]}, ${before[1]})`}
        AND ${contract === undefined ? sql`true` : sql`contract = ${contract}`}
      GROUP BY height, tx_index, tx_hash
      HAVING ${kind === undefined ? sql`true` : sql`${kind} = ANY(array_agg(name))`}
      ORDER BY height DESC, tx_index DESC LIMIT ${size + 1}`;
    const cut = page(txs, size, (row) => keyCursor(`${row["height"]}:${row["tx_index"]}`));
    return c.json({
      index: await index(),
      records: cut.items.map((t) => ({
        txHash: t["tx_hash"],
        height: t["height"],
        txIndex: t["tx_index"],
        time: t["time"],
        events: t["events"],
        contracts: t["contracts"],
        notApplied: t["not_applied"],
        explorer: txLink(deps.network, String(t["tx_hash"])),
      })),
      nextCursor: cut.nextCursor,
    });
  });

  // ---------------------------------------------------------------- keeper

  const before = (c: Context): number => {
    const raw = param(c.req.query("before"), "uint", "before");
    return raw === undefined ? nowSeconds() : Number(raw);
  };

  app.get("/keeper/overdue", async (c) => {
    const at = before(c);
    const size = unwrap(readPageSize(c.req.query("limit")));
    const rows = await sql`SELECT DISTINCT ON (d.did, d.service_id, d.denom) d.did, d.service_id, d.denom, d.seq, d.at, d.settle_by, d.amount::text
      FROM indexer.delivery d JOIN indexer.tab t USING (did, service_id, denom)
      WHERE d.state = 'open' AND NOT d.settled AND d.settle_by IS NOT NULL AND d.settle_by < ${at} AND t.delinquent_seq IS NULL
      ORDER BY d.did, d.service_id, d.denom, d.seq LIMIT ${size}`;
    return c.json({
      index: await index(),
      before: at,
      overdue: rows.map((r) => ({ did: r["did"], serviceId: r["service_id"], denom: r["denom"], seq: r["seq"], at: r["at"], settleBy: r["settle_by"], amount: r["amount"] })),
    });
  });

  app.get("/keeper/disputes", async (c) => {
    const at = before(c);
    const size = unwrap(readPageSize(c.req.query("limit")));
    const rows = await sql`SELECT ${columns.dispute()} FROM indexer.dispute
      WHERE status IN ('open', 'contested', 'escalated') AND deadline < ${at} ORDER BY deadline LIMIT ${size}`;
    return c.json({ index: await index(), before: at, disputes: rows.map(views.dispute) });
  });

  app.get("/keeper/rounds", async (c) => {
    const rows = await sql`SELECT ${columns.round()} FROM indexer.round WHERE status IN ('open', 'drafting', 'sealed', 'approved') ORDER BY round_id LIMIT 200`;
    return c.json({ index: await index(), rounds: rows.map(views.round) });
  });

  // Tab Vault (phase two). Money tab-book holds after a failed vault hook.
  app.get("/keeper/vault-hooks", async (c) => {
    const rows = await sql`SELECT contract, hook_id, did, service_id, denom, source, seq, amount::text, vault, height FROM indexer.vault_hook
      WHERE status = 'held' ORDER BY contract, hook_id LIMIT 200`;
    return c.json({
      index: await index(),
      hooks: rows.map((h) => ({
        contract: h["contract"],
        id: h["hook_id"],
        did: h["did"],
        serviceId: h["service_id"],
        denom: h["denom"],
        source: h["source"],
        seq: h["seq"],
        amount: h["amount"],
        vault: h["vault"],
        height: h["height"],
      })),
    });
  });

  // Services a vault has dealt with: the ones that may be owed holdback (`pay_service`).
  app.get("/keeper/vault-services", async (c) => {
    const vault = required(c.req.query("vault"), "address", "vault");
    const rows = await sql`SELECT service_id, max(height) AS height FROM indexer.vault_activity
      WHERE contract = ${vault} AND service_id IS NOT NULL GROUP BY service_id ORDER BY service_id LIMIT 200`;
    return c.json({ index: await index(), vault, services: rows.map((r) => ({ serviceId: r["service_id"], height: r["height"] })) });
  });

  // Disputes the owner won on deliveries this vault financed (the dispute
  // opened after the advance that covered it) whose loss the vault has not
  // booked: tab-book's `on_dispute_refund` failed, so `recover_dispute` is due.
  app.get("/keeper/vault-refunds", async (c) => {
    const vault = required(c.req.query("vault"), "address", "vault");
    const rows = await sql`SELECT d.did, d.service_id, d.denom, d.seq, d.amount::text, d.resolved_at FROM indexer.dispute d
      WHERE d.status = 'refunded'
        AND EXISTS (SELECT 1 FROM indexer.vault_activity a WHERE a.contract = ${vault} AND a.kind = 'vault_advanced'
          AND a.did = d.did AND a.service_id = d.service_id AND a.at <= d.opened_at
          AND (a.data->>'from_seq')::bigint <= d.seq AND (a.data->>'through_seq')::bigint >= d.seq)
        AND NOT EXISTS (SELECT 1 FROM indexer.vault_activity l WHERE l.contract = ${vault} AND l.kind = 'vault_loss'
          AND l.did = d.did AND l.service_id = d.service_id AND l.data->>'cause' = 'dispute' AND (l.data->>'seq')::bigint = d.seq)
      ORDER BY d.resolved_at, d.did, d.service_id, d.seq LIMIT 200`;
    return c.json({
      index: await index(),
      vault,
      refunds: rows.map((r) => ({ did: r["did"], serviceId: r["service_id"], denom: r["denom"], seq: r["seq"], amount: r["amount"], resolvedAt: r["resolved_at"] })),
    });
  });

  app.get("/keeper/limits", async (c) => {
    const size = unwrap(readPageSize(c.req.query("limit")));
    const rows = await sql`SELECT h.did, h.denom, max(h.settled_at) AS last_settled_at, count(*)::int AS records, l.value::text AS cached,
        l.computed_at AS cached_at, l.tier
      FROM indexer.history h
      JOIN indexer.owner o ON o.did = h.did AND o.delinquent_tabs = 0
      LEFT JOIN indexer.limit_cache l ON l.did = h.did AND l.denom = h.denom
      GROUP BY h.did, h.denom, l.value, l.computed_at, l.tier
      ORDER BY COALESCE(l.computed_at, 0), max(h.settled_at) DESC LIMIT ${size}`;
    return c.json({
      index: await index(),
      people: rows.map((r) => ({
        did: r["did"],
        denom: r["denom"],
        records: r["records"],
        lastSettledAt: r["last_settled_at"],
        cached: r["cached"],
        cachedAt: r["cached_at"],
        tier: r["tier"],
      })),
    });
  });

  return app;
}
