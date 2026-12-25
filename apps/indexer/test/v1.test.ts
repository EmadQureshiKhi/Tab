/**
 * `/v1` against a database seeded by the whole story: every route's answer is
 * held to its strict schema, every list is paged to its end, and every
 * statement a route runs is planned with sequential scans off, so a filter
 * without an index behind it fails here.
 */

import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { serve } from "@hono/node-server";
import { ME_TESTNET, treeDocument } from "@tabai/shared";
import type { Hono } from "hono";

import { createApi } from "../src/api.js";
import { openDatabase, type Sql } from "../src/db.js";
import { PUBLIC_TYPES } from "../src/events.js";
import { keyCursor } from "../src/paging.js";
import { rebuild } from "../src/store.js";
import type { V1Deps } from "../src/v1/index.js";
import { readParameters, Refusal, Remembered } from "../src/v1/http.js";
import { RateLimiter } from "../src/v1/limit.js";
import { createRoutes, type Route } from "../src/v1/routes.js";
import { ErrorAnswer } from "../src/v1/schemas.js";
import { CONNECT_ROUTES } from "../src/v1/connect-routes.js";
import { WEBHOOK_ROUTES } from "../src/v1/webhook-routes.js";
import { address, CONTRACTS, type FakeChain } from "./fake-chain.js";
import { freshDatabase, postgresSkip, TEST_DATABASE_URL } from "./pg.js";
import { A, ACTORS, B, DID, hash, MERKLE_ROUND, MERKLE_V2_ROUND, merkleStoryTree, merkleV2StoryTree } from "./story.js";
import { indexed, status } from "./world.js";

const skip = await postgresSkip();
const ROUTES = createRoutes();
const route = (id: string): Route => ROUTES.find((entry) => entry.id === id) as Route;

interface World {
  readonly sql: Sql;
  readonly chain: FakeChain;
  readonly app: Hono;
  get(path: string): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>;
}

/** The story with both Merkle trees published, and the API over it. */
async function world(v1: Partial<V1Deps> = {}): Promise<World> {
  const { sql, chain } = await indexed();
  const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), credit: chain, v1: { contracts: CONTRACTS, perMinute: 100_000, ...v1 } });
  for (const [round, tree] of [[MERKLE_ROUND, merkleStoryTree(2)], [MERKLE_V2_ROUND, merkleV2StoryTree()]] as const) {
    const posted = await app.request(`/rounds/${round}/tree`, { method: "POST", body: JSON.stringify(treeDocument(tree)) });
    assert.equal(posted.status, 201, await posted.text());
  }
  const get = async (path: string) => {
    const response = await app.request(`/v1${path}`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
  };
  return { sql, chain, app, get };
}

const did = encodeURIComponent(DID);

/** At least one request per route, and one per filter of each list. */
const REQUESTS: Readonly<Record<string, readonly string[]>> = {
  getStatus: ["/status"],
  getTotals: ["/totals"],
  listServices: ["/services", "/services?tier=curated", "/services?tier=permissionless"],
  getService: [`/services/${A}`, `/services/${B}`],
  getOwner: [`/owners/${did}`],
  getOwnerByAddress: [`/owners/by-address/${ACTORS.owner}`],
  listHistory: [`/owners/${did}/history/umec`],
  getCredit: [`/owners/${did}/credit/umec`],
  listAgents: [`/agents?did=${did}`],
  getAgent: [`/agents/${ACTORS.agent}`],
  listTabs: [`/tabs?did=${did}`, `/tabs?service=${A}`, `/tabs?service=${A}&overdue=true`, `/tabs?did=${did}&service=${A}&overdue=false`],
  getTab: [`/tabs/${did}/${A}/umec`],
  listDeliveries: ["/deliveries", `/deliveries?did=${did}`, `/deliveries?service=${A}`, `/deliveries?agent=${ACTORS.agent}`, "/deliveries?state=refunded", `/deliveries?did=${did}&service=${B}&state=open`],
  listSettlements: ["/settlements", `/settlements?did=${did}`, `/settlements?service=${A}`, `/settlements?payer=${ACTORS.payer}`, `/settlements?payer=${ACTORS.owner}`],
  listDisputes: ["/disputes", `/disputes?did=${did}`, `/disputes?service=${A}`, "/disputes?status=refunded"],
  listRounds: ["/rounds", "/rounds?status=closed", `/rounds?creator=${ACTORS.creator}`],
  getRound: ["/rounds/1", `/rounds/${MERKLE_ROUND}`, `/rounds/${MERKLE_V2_ROUND}`],
  listRoundLines: ["/rounds/1/lines", `/rounds/${MERKLE_ROUND}/lines`, `/rounds/${MERKLE_V2_ROUND}/lines`],
  getRoundTree: [`/rounds/${MERKLE_ROUND}/tree`, `/rounds/${MERKLE_V2_ROUND}/tree`],
  getRoundClaim: [`/rounds/${MERKLE_ROUND}/claims/${merkleStoryTree(2).lines[0]?.address}`],
  listReceipts: ACTORS.payees.map((payee) => `/payees/${payee}/receipts`),
  listEvents: ["/events?limit=200", `/events?did=${did}`, `/events?service=${A}&type=settlement.recorded`, "/events?type=round.*&round=1", "/events?after=latest"],
};

test("every route answers exactly what its schema says, on every filter", { skip }, async () => {
  const { sql, get } = await world();
  try {
    assert.deepEqual(Object.keys(REQUESTS).sort(), ROUTES.map((entry) => entry.id).sort(), "a route without a request here is a route nobody checked");
    for (const [id, paths] of Object.entries(REQUESTS)) {
      let rows = 0;
      for (const path of paths) {
        const { status: code, body, headers } = await get(path);
        assert.equal(code, 200, `${path}: ${JSON.stringify(body)}`);
        const parsed = route(id).answer.safeParse(body);
        assert.ok(parsed.success, `${path}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3))}`);
        assert.deepEqual(parsed.data, body, `${path}: the schema changes the answer`);
        assert.equal(headers.get("content-type")?.startsWith("application/json"), true);
        if (Array.isArray(body["data"])) rows += body["data"].length;
        else rows += 1;
      }
      assert.ok(rows > 0, `${id} answered only empty lists`);
    }
  } finally {
    await sql.end();
  }
});

test("what the index holds is what the answers say", { skip }, async () => {
  const { sql, chain, get } = await world();
  try {
    const { body } = await get("/status");
    assert.deepEqual(body["index"], { chainId: "mechain_400-1", height: chain.height - 1, head: chain.height, lagBlocks: 1 });
    assert.deepEqual(body["data"], { network: "testnet", contracts: CONTRACTS, eventsNotApplied: 0, webhooks: { enabled: false, audience: null } });

    const data = async <T>(path: string) => (await get(path)).body["data"] as T;
    const totals = await data<{ deliveries: { count: number }; settlements: { count: number; amounts: { amount: string }[] }; rounds: { created: number }; disputes: { opened: number } }>("/totals");
    const all = async (path: string) => (await data<unknown[]>(`${path}?limit=200`)).length;
    assert.equal(totals.deliveries.count, await all("/deliveries"));
    // A claim signed for one request says which; the rest say none.
    const recorded = (await get(`/deliveries?service=${A}`)).body["data"] as { seq: number; requestHash: string | null }[];
    assert.deepEqual(recorded.filter((delivery) => delivery.requestHash !== null).map((delivery) => [delivery.seq, delivery.requestHash]), [[3, hash(90)]]);
    assert.equal(totals.settlements.count, await all("/settlements"));
    assert.equal(totals.rounds.created, await all("/rounds"));
    assert.equal(totals.disputes.opened, await all("/disputes"));

    // Fields the unversioned routes keep for older readers have no second name here.
    const service = await data<Record<string, unknown> & { bonds: Record<string, unknown>[] }>(`/services/${A}`);
    assert.ok(service.bonds.length > 0 && service.bonds.every((bond) => !("staked" in bond)));
    assert.deepEqual(Object.keys(service["provenance"] as object), ["height", "txHash", "explorer"]);

    // A Merkle round lists every leaf of its published tree, with who and how much, whatever the chain has processed.
    const tree = merkleStoryTree(2);
    const lines = await data<{ index: number; address: string; did: string; amount: string; noteHash: string; state: string; provenance: unknown }[]>(`/rounds/${MERKLE_ROUND}/lines`);
    assert.deepEqual(lines.map((line) => [line.index, line.address, line.did, line.amount, line.noteHash]), tree.lines.map((line, index) => [index, line.address, line.did, line.amount, line.note_hash]));
    assert.ok(lines.every((line) => (line.state === "pending") === (line.provenance === null)));
    assert.deepEqual(await data(`/rounds/${MERKLE_ROUND}/tree`), JSON.parse(JSON.stringify(treeDocument(tree))));

    // Without the tree: only the leaves the chain named, and what it did not say is null.
    await sql`DELETE FROM indexer.round_tree`;
    const known = await data<typeof lines>(`/rounds/${MERKLE_ROUND}/lines`);
    assert.ok(known.length > 0 && known.length < tree.lines.length && known.every((line) => line.did === null && line.noteHash === null && line.state !== "pending"));
    assert.equal((await data<{ treeStored: boolean }>(`/rounds/${MERKLE_ROUND}`)).treeStored, false);
  } finally {
    await sql.end();
  }
});

test("every list pages to its end, one row at a time, without a gap or a repeat", { skip }, async () => {
  const { sql, get } = await world();
  try {
    for (const [id, paths] of Object.entries(REQUESTS)) {
      if (!Object.hasOwn(route(id).query.shape, "limit")) continue;
      for (const path of paths) {
        if (path.includes("after=")) continue;
        const list = path.replace(/[?&]limit=\d+/, "");
        const at = (limit: number, after: string | null) => get(`${list}${list.includes("?") ? "&" : "?"}limit=${limit}${after === null ? "" : `&after=${after}`}`);
        const whole = (await at(200, null)).body["data"];
        const steps: unknown[] = [];
        let after: string | null = null;
        for (let guard = 0; guard < 500; guard += 1) {
          const { body } = await at(1, after);
          steps.push(...(body["data"] as unknown[]));
          after = body["nextCursor"] as string | null;
          if (after === null || body["hasMore"] === false) break;
        }
        assert.deepEqual(steps, whole, path);
      }
    }
  } finally {
    await sql.end();
  }
});

/** What a parameter may be sent as and no row can hold, as it stands in a URL. */
const UNSTORABLE = ["%00", "a%00b", "%1F", "%7F", "%FF", "%ED%A0%80", "2147483648", "9007199254740993", "9".repeat(40), "-1", "1e3", "\"", "x".repeat(300)];
/** The same inside a cursor, for a part that is text and one that is a number. */
const BAD_TEXTS = ["\u0000", "a\u0000b", "\u001f", "\ud800", ""];
const BAD_NUMBERS = [2147483648, 999_999_999_999_999, 9007199254740993, -1, -2147483649, -9007199254740991, 1.5];

/** Every way to replace one leaf of a value. */
function* spoiled(value: unknown): Generator<unknown> {
  if (Array.isArray(value)) for (const [at, part] of value.entries()) for (const bad of spoiled(part)) yield value.with(at, bad);
  else yield* typeof value === "number" ? BAD_NUMBERS : BAD_TEXTS;
}

/** Every cursor made of `cursor` with one of its parts spoiled. */
function* spoiledCursors(cursor: string): Generator<{ readonly token: string; readonly text: string }> {
  const [version = "", ...parts] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const made =
    parts[0] === "k"
      ? [...spoiled(JSON.parse(parts.slice(1).join("|")))].map((key) => `${version}|k|${JSON.stringify(key)}`)
      : [...spoiled(parts.map((part) => (/^\d+$/.test(part) ? Number(part) : part)))].map((key) => `${version}|${(key as unknown[]).join("|")}`);
  for (const text of made) yield { token: Buffer.from(text, "utf8").toString("base64url"), text };
}

test("no parameter and no cursor, however wrong, is taken for a failure of this service", { skip }, async () => {
  const failures: string[] = [];
  const { sql, get } = await world({ report: (error, path) => failures.push(`${path}: ${String(error)}`) });
  try {
    let tried = 0;
    const wrong: string[] = [];
    const ask = async (path: string, what = path) => {
      const { status: code, body } = await get(path);
      tried += 1;
      // Text no row can hold is refused by name; a number no row has may as well be answered with what there is.
      if (code >= 500 || (code !== 400 && /%00|\\u0000/.test(what)) || (code !== 200 && !ErrorAnswer.safeParse(body).success)) wrong.push(`${code} ${what}`);
    };
    const cursors = new Set<string>();
    for (const [id, paths] of Object.entries(REQUESTS)) {
      const { params, query, path: template } = route(id);
      const good = (paths[0] as string).split("?")[0]?.split("/") as string[];
      for (const [at, part] of template.split("/").entries()) {
        if (!part.startsWith("{")) continue;
        assert.ok(Object.hasOwn(params.shape, part.slice(1, -1)));
        for (const bad of UNSTORABLE) await ask(good.with(at, bad).join("/"));
      }
      // A list that asks for a filter is given it, so that the other parameters are reached.
      const needed = new URLSearchParams((paths[0] as string).split("?")[1] ?? "");
      for (const name of Object.keys(query.shape)) {
        for (const bad of UNSTORABLE) {
          const rest = [...needed].filter(([key]) => key !== name).map(([key, value]) => `&${key}=${encodeURIComponent(value)}`);
          await ask(`${good.join("/")}?${name}=${bad}${rest.join("")}`);
        }
      }
      if (!Object.hasOwn(query.shape, "after")) continue;
      for (const path of paths) {
        const list = `${path.replace(/[?&](limit|after)=\w+/g, "")}${path.includes("?") ? "&" : "?"}limit=1`.replace(/^([^?]*)&/, "$1?");
        const { body } = await get(list);
        // The story has one agent, so that list never pages by itself.
        const nextCursor = body["nextCursor"] ?? (id === "listAgents" ? keyCursor(JSON.stringify(ACTORS.agent)) : null);
        if (typeof nextCursor !== "string") continue;
        for (const { token, text } of spoiledCursors(nextCursor)) await ask(`${list}&after=${token}`, `${list} after ${text}`);
        cursors.add(id);
        break;
      }
    }
    assert.ok(tried > 700, `only ${tried} were tried`);
    assert.deepEqual(ROUTES.filter((entry) => Object.hasOwn(entry.query.shape, "after") && !cursors.has(entry.id)).map((entry) => entry.id), []);
    assert.deepEqual([wrong, failures], [[], []]);
  } finally {
    await sql.end();
  }
});

/** Tables small by nature: a row or a handful, whatever the traffic. */
const SMALL = new Set(["cursor", "feed_state", "bond", "price"]);

test("every statement behind a list or a lookup finds its rows by an index", { skip }, async () => {
  const statements = new Map<string, string>();
  let path = "";
  const traced = openDatabase(TEST_DATABASE_URL as string, { max: 1, onStatement: (text) => { if (!statements.has(text)) statements.set(text, path); } });
  const { sql, app } = await world({ sql: traced });
  try {
    for (const [id, paths] of Object.entries(REQUESTS)) {
      // The totals count everything: at most once a minute for the whole process.
      if (id === "getTotals") continue;
      for (path of paths) {
        const first = await app.request(`/v1${path}`);
        const next = ((await first.json()) as { nextCursor?: string | null }).nextCursor;
        assert.equal(first.status, 200, path);
        // The second page has its own condition.
        const one = await app.request(`/v1${path}${path.includes("?") ? "&" : "?"}limit=1`);
        const cursor = ((await one.json()) as { nextCursor?: string | null }).nextCursor ?? next;
        if (typeof cursor === "string" && !path.includes("after=")) assert.equal((await app.request(`/v1${path}${path.includes("?") ? "&" : "?"}after=${cursor}`)).status, 200, path);
      }
    }
    assert.ok(statements.size > 60, `only ${statements.size} statements were seen`);

    const walk = (node: Record<string, unknown>, found: string[]): string[] => {
      if (node["Node Type"] === "Seq Scan" && !SMALL.has(String(node["Relation Name"]))) found.push(String(node["Relation Name"]));
      for (const child of (node["Plans"] as Record<string, unknown>[] | undefined) ?? []) walk(child, found);
      return found;
    };
    const plans = await sql.reserve();
    try {
      await plans`SET enable_seqscan = off`;
      const scans: string[] = [];
      for (const [text, from] of statements) {
        if (!/^\s*SELECT/i.test(text) || !text.includes("indexer.")) continue;
        const [row] = await plans.unsafe(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${text}`);
        const plan = (row?.["QUERY PLAN"] as { Plan: Record<string, unknown> }[])[0]?.Plan as Record<string, unknown>;
        for (const table of walk(plan, [])) scans.push(`${from} scans all of ${table}: ${text.replace(/\s+/g, " ").slice(0, 300)}`);
      }
      assert.deepEqual(scans, []);
    } finally {
      plans.release();
    }
  } finally {
    await traced.end();
    await sql.end();
  }
});

test("what is wrong is refused in one shape, naming the part that is wrong", { skip }, async () => {
  const { sql, app, get } = await world();
  try {
    const wrong: readonly (readonly [string, number, string, string?])[] = [
      ["/nothing", 404, "ROUTE_NOT_FOUND"],
      ["/tick", 404, "ROUTE_NOT_FOUND"],
      ["/keeper/overdue", 404, "ROUTE_NOT_FOUND"],
      ["/run-records", 404, "ROUTE_NOT_FOUND"],
      ["/services/tab.none", 404, "SERVICE_NOT_FOUND"],
      ["/services/NOT%20ONE", 400, "SERVICE_ID_INVALID", "serviceId"],
      ["/owners/nobody", 404, "OWNER_NOT_FOUND"],
      ["/owners/nobody/credit/umec", 404, "OWNER_NOT_FOUND"],
      [`/owners/by-address/${address(99)}`, 404, "OWNER_NOT_FOUND"],
      ["/owners/by-address/cosmos1abc", 400, "ADDRESS_INVALID", "address"],
      [`/agents/${address(99)}`, 404, "AGENT_NOT_FOUND"],
      ["/agents", 400, "DID_INVALID", "did"],
      ["/tabs", 400, "FILTER_REQUIRED", "did"],
      ["/tabs?service=tab.demo.a&overdue=maybe", 400, "OVERDUE_INVALID", "overdue"],
      [`/tabs/${did}/${A}/uusdt`, 404, "TAB_NOT_FOUND"],
      ["/deliveries?limit=0", 400, "LIMIT_INVALID", "limit"],
      ["/deliveries?limit=201", 400, "LIMIT_INVALID", "limit"],
      ["/deliveries?limit=ten", 400, "LIMIT_INVALID", "limit"],
      ["/deliveries?denom=umec", 400, "PARAMETER_UNKNOWN", "denom"],
      ["/deliveries?limit=1&limit=2", 400, "LIMIT_INVALID", "limit"],
      ["/deliveries?after=zzz", 400, "CURSOR_VERSION_UNKNOWN", "after"],
      ["/disputes?after=zzz", 400, "CURSOR_VERSION_UNKNOWN", "after"],
      [`/disputes?after=${Buffer.from("v2|k|[1]").toString("base64url")}`, 400, "CURSOR_MALFORMED", "after"],
      ["/disputes?status=lost", 400, "STATUS_INVALID", "status"],
      ["/rounds/99", 404, "ROUND_NOT_FOUND"],
      ["/rounds/99/lines", 404, "ROUND_NOT_FOUND"],
      ["/rounds/one", 400, "ROUND_ID_INVALID", "roundId"],
      ["/rounds/1/tree", 404, "TREE_NOT_FOUND"],
      [`/rounds/${MERKLE_ROUND}/claims/${address(99)}`, 404, "LEAF_NOT_FOUND"],
      ["/events?type=settled", 400, "TYPE_INVALID", "type"],
      [`/events?type=${Array(21).fill(0).map((_, i) => PUBLIC_TYPES[i]).join(",")}`, 400, "TYPE_INVALID", "type"],
      ["/events?after=zzz", 400, "CURSOR_MALFORMED", "after"],
      [`/events?after=${Buffer.from("f1|other|1").toString("base64url")}`, 409, "FEED_RESET", "after"],
    ];
    for (const [path, code, name, field] of wrong) {
      const { status: got, body, headers } = await get(path);
      assert.equal(got, code, `${path}: ${JSON.stringify(body)}`);
      const error = ErrorAnswer.parse(body).error;
      assert.equal(error.code, name, path);
      assert.equal(error.details?.["field"], field, path);
      if (path === "/agents") assert.equal(error.message, "did is required");
      if (path === "/deliveries?limit=ten") assert.doesNotMatch(error.message, /required/);
      assert.equal(headers.get("cache-control"), "no-store", path);
    }
    const posted = await app.request("/v1/services", { method: "POST" });
    assert.equal(posted.status, 405);
    assert.equal(posted.headers.get("allow"), "GET");
    ErrorAnswer.parse(await posted.json());
  } finally {
    await sql.end();
  }
});

test("a failure inside says nothing of the inside, and a statement stopped for time is a 503", { skip }, async () => {
  const reported: string[] = [];
  const short = openDatabase(TEST_DATABASE_URL as string, { max: 1, statementTimeoutMs: 60 });
  const { sql, get } = await world({ sql: short, report: (error, path) => reported.push(`${path} ${(error as Error).message}`) });
  try {
    // Another connection holds the table, so the read waits past the limit.
    await sql.begin(async (tx) => {
      await tx`LOCK TABLE indexer.round IN ACCESS EXCLUSIVE MODE`;
      const { status: code, body, headers } = await get("/rounds");
      assert.equal(code, 503);
      assert.equal(ErrorAnswer.parse(body).error.code, "READ_TIMED_OUT");
      assert.equal(headers.get("retry-after"), "5");
    });
    await sql`DROP TABLE indexer.round_line`;
    const { status: code, body } = await get("/rounds/1/lines");
    assert.equal(code, 500);
    assert.doesNotMatch(JSON.stringify(body), /round_line|relation/);
    assert.equal(reported.length, 2);
    assert.match(reported[1] ?? "", /^\/v1\/rounds\/1\/lines .*round_line/);
  } finally {
    await short.end();
    await sql.end();
  }
});

test("browsers may read /v1 and nothing else, and answers say how long they keep", { skip }, async () => {
  const { sql, app } = await world();
  try {
    const headers = { origin: "https://someone.example" };
    for (const path of ["/v1", "/v1/openapi.json", "/v1/services", "/v1/nothing", "/v1/events"]) {
      const answer = await app.request(path, { headers });
      assert.equal(answer.headers.get("access-control-allow-origin"), "*", path);
      assert.equal(answer.headers.get("access-control-allow-credentials"), null);
      assert.match(answer.headers.get("access-control-expose-headers") ?? "", /Retry-After/);
      const preflight = await app.request(path, { method: "OPTIONS", headers: { ...headers, "access-control-request-method": "GET" } });
      assert.equal(preflight.status, 204, path);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
      assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
    }
    for (const path of ["/services", "/health", "/keeper/overdue", "/v1/webhooks", "/v1/webhooks/list"]) {
      for (const method of path.startsWith("/v1") ? ["POST", "OPTIONS"] : ["GET", "OPTIONS"]) {
        const answer = await app.request(path, { method, headers });
        assert.equal([...answer.headers.keys()].some((name) => name.startsWith("access-control")), false, `${method} ${path}`);
      }
    }
    assert.equal((await app.request("/v1/services")).headers.get("cache-control"), "public, max-age=5");
    assert.equal((await app.request("/v1/events")).headers.get("cache-control"), "no-store");
    assert.equal((await app.request("/v1/services", { method: "HEAD" })).status, 200);
  } finally {
    await sql.end();
  }
});

test("a client has a minute's points, told in every answer, and a refusal says when to come back", { skip }, async () => {
  let clock = 1_000_000;
  const { sql, get, app } = await world({ perMinute: 30, nowMs: () => clock });
  try {
    const first = await get("/services");
    assert.equal(first.headers.get("ratelimit-policy"), '"default";q=30;w=60');
    assert.equal(first.headers.get("ratelimit"), '"default";r=29;t=60');
    clock += 15_000;
    assert.equal((await get(`/rounds/${MERKLE_ROUND}/tree`)).headers.get("ratelimit"), '"default";r=9;t=45');
    // What does not fit is refused and costs nothing; what fits still goes.
    const refused = await get(`/rounds/${MERKLE_ROUND}/tree`);
    assert.equal(refused.status, 429);
    assert.equal(ErrorAnswer.parse(refused.body).error.code, "RATE_LIMITED");
    assert.equal(refused.headers.get("retry-after"), "45");
    assert.equal(refused.headers.get("access-control-allow-origin"), "*");
    assert.equal((await get("/services")).status, 200);
    clock += 45_000;
    assert.equal((await get("/services")).headers.get("ratelimit"), '"default";r=29;t=60');
    // The unversioned routes take no part in it.
    assert.equal((await app.request("/services")).headers.get("ratelimit"), null);
  } finally {
    await sql.end();
  }
});

/** One request with raw headers from a chosen loopback address, over a real socket. */
async function from(port: number, localAddress: string, forwarded?: string): Promise<number> {
  const [response] = (await once(
    request({ host: "127.0.0.1", port, path: "/v1/status", localAddress, agent: false, headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded } }).end(),
    "response",
  )) as [import("node:http").IncomingMessage];
  response.resume();
  return response.statusCode ?? 0;
}

test("a client is the proxy's last hop when there is one, and never what a caller claims", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const run = async (trustProxy: boolean, work: (port: number) => Promise<void>) => {
      const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), v1: { perMinute: 2, trustProxy } });
      const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
      if (!server.listening) await once(server, "listening");
      try {
        await work((server.address() as AddressInfo).port);
      } finally {
        await new Promise((done) => server.close(done));
      }
    };
    // No proxy: the header is anyone's to write, so it changes nothing.
    await run(false, async (port) => {
      assert.deepEqual([await from(port, "127.0.0.1", "9.9.9.1"), await from(port, "127.0.0.1", "9.9.9.2"), await from(port, "127.0.0.1", "9.9.9.3")], [200, 200, 429]);
    });
    // Behind one: the proxy appended the last hop; everything before it came with the request.
    await run(true, async (port) => {
      assert.deepEqual([await from(port, "127.0.0.1", "1.1.1.1, 9.9.9.9"), await from(port, "127.0.0.1", "2.2.2.2, 9.9.9.9"), await from(port, "127.0.0.1", "3.3.3.3, 9.9.9.9")], [200, 200, 429]);
      assert.equal(await from(port, "127.0.0.1", "9.9.9.9, 8.8.8.8"), 200);
      // One IPv6 customer has a whole /64, however an address in it is spelt.
      assert.deepEqual([await from(port, "127.0.0.1", "2a00:1:2:3::1"), await from(port, "127.0.0.1", "2a00:0001:2:3:ffff::9"), await from(port, "127.0.0.1", "2a00:1:2:3:1:1:1:1")], [200, 200, 429]);
      assert.equal(await from(port, "127.0.0.1", "2a00:1:2:4::1"), 200);
      // Not an address: the socket's peer, not a bucket of the caller's naming.
      assert.deepEqual([await from(port, "127.0.0.1", "nobody"), await from(port, "127.0.0.1", "x, y"), await from(port, "127.0.0.1")], [200, 200, 429]);
    });
  } finally {
    await sql.end();
  }
});

test("the limiter forgets old clients first, holds a bounded number, and a flood does not slow it down", () => {
  let at = 0;
  const limiter = new RateLimiter(5, () => at);
  const started = performance.now();
  for (let i = 0; i < 200_000; i += 1) limiter.take(`client ${i}`, 5);
  // It takes well under a second; walking the clients on every new one takes far longer.
  assert.ok(performance.now() - started < 5_000);
  assert.ok(limiter.clients <= 50_000);
  assert.equal(limiter.take("client 199999", 1).allowed, false);
  assert.equal(limiter.take("client 0", 1).allowed, true, "the oldest was forgotten");
  at += 59_000;
  limiter.take("late", 5);
  at += 1_000;
  limiter.take("another", 1);
  assert.equal(limiter.take("late", 1).allowed, false, "a window that has not ended is kept while others begin");
  for (const client of ["b", "c"]) {
    at += 60_000;
    limiter.take(client, 1);
  }
  assert.equal(limiter.clients, 2);
});

test("an answer is remembered for its time, asked for once by many, and a failure is not kept", async () => {
  let at = 0;
  let asked = 0;
  const remembered = new Remembered<number>(1_000, { now: () => at, max: 2 });
  const ask = async () => {
    asked += 1;
    await new Promise((done) => setTimeout(done, 5));
    return asked;
  };
  assert.deepEqual(await Promise.all([remembered.get("a", ask), remembered.get("a", ask)]), [1, 1]);
  at = 999;
  assert.equal(await remembered.get("a", ask), 1);
  at = 1_000;
  assert.equal(await remembered.get("a", ask), 2);
  await assert.rejects(remembered.get("b", async () => Promise.reject(new Error("no"))));
  assert.equal(await remembered.get("b", ask), 3);
  await remembered.get("c", ask);
  assert.equal(remembered.has("a"), false, "the oldest makes room");
  assert.equal(remembered.running, 0);
});

test("only so many limits are checked against the chain at once", { skip }, async () => {
  const { sql, chain, app } = await world();
  try {
    let release = (): void => {};
    const held = new Promise<void>((done) => (release = done));
    const blockTime = chain.blockTime.bind(chain);
    chain.blockTime = async (height: number) => {
      await held;
      return blockTime(height);
    };
    const denoms = Array.from({ length: 9 }, (_, i) => `coin${i}`);
    const waiting = denoms.slice(0, 8).map((denom) => app.request(`/v1/owners/${did}/credit/${denom}`));
    await new Promise((done) => setTimeout(done, 150));
    const refused = await app.request(`/v1/owners/${did}/credit/${denoms[8]}`);
    assert.equal(refused.status, 503);
    assert.equal(ErrorAnswer.parse(await refused.json()).error.code, "CREDIT_BUSY");
    assert.equal(refused.headers.get("retry-after"), "2");
    // One already being checked is joined, not refused.
    const joined = app.request(`/v1/owners/${did}/credit/${denoms[0]}`);
    release();
    for (const answer of await Promise.all([...waiting, joined])) assert.equal(answer.status, 200);
  } finally {
    await sql.end();
  }
});

test("the page for people lists every route with an example that works", { skip }, async () => {
  const { sql, app } = await world();
  try {
    const answer = await app.request("/v1");
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(answer.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await answer.text();
    for (const { path } of ROUTES) assert.ok(html.includes(`<code>GET /v1${path}</code>`), path);
    const examples = [...html.matchAll(/class="example"><a href="([^"]+)"/g)].map((match) => (match[1] as string).replaceAll("&amp;", "&"));
    assert.equal(examples.length, ROUTES.length);
    for (const example of examples) assert.equal((await app.request(example)).status, 200, example);
    assert.match(html, /does not send webhooks/);
    assert.doesNotMatch(html, /<script|undefined|\[object/);
    assert.equal((await app.request("/v1/")).headers.get("location"), "/v1");
  } finally {
    await sql.end();
  }
});

test("the page works on an empty index too, and links nothing that is not there", { skip }, async () => {
  const sql = await freshDatabase();
  try {
    await rebuild(sql);
    const app = createApi({ sql, network: ME_TESTNET, status: () => ({ ...status(1), head: null }) });
    const html = await (await app.request("/v1")).text();
    const examples = [...html.matchAll(/class="example"><a href="([^"]+)"/g)].map((match) => (match[1] as string).replaceAll("&amp;", "&"));
    for (const example of examples) assert.equal((await app.request(example)).status, 200, example);
    const none = html.match(/No example yet: this index holds none\./g)?.length ?? 0;
    assert.ok(examples.length > 0 && none > 0);
    assert.equal(examples.length + none, ROUTES.length);
    assert.ok(!html.includes("~none~"));
    const answer = (await (await app.request("/v1/status")).json()) as { index: unknown };
    assert.deepEqual(answer.index, { chainId: "mechain_400-1", height: null, head: null, lagBlocks: null });
    assert.equal((await app.request("/v1/totals")).status, 200);
  } finally {
    await sql.end();
  }
});

test("the OpenAPI document names every route, and everything it names is there", { skip }, async () => {
  const sql = await freshDatabase();
  try {
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(1), v1: { perMinute: 77 } });
    const answer = await app.request("/v1/openapi.json");
    assert.equal(answer.headers.get("content-type"), "application/json; charset=utf-8");
    const text = await answer.text();
    const document = JSON.parse(text) as {
      openapi: string;
      info: { description: string };
      paths: Record<string, Record<string, { operationId: string; parameters?: { name: string; in: string; required: boolean; description?: string }[]; responses: Record<string, unknown> }>>;
      components: { schemas: Record<string, Record<string, unknown>> };
    };
    assert.equal(document.openapi, "3.1.0");
    assert.match(document.info.description, /77 points a minute/);
    assert.deepEqual(Object.keys(document.paths).sort(), [...ROUTES, ...WEBHOOK_ROUTES, ...CONNECT_ROUTES].map((entry) => `/v1${entry.path}`).sort());

    const operations = Object.entries(document.paths).flatMap(([path, methods]) => Object.values(methods).map((operation) => ({ path, operation })));
    assert.equal(new Set(operations.map(({ operation }) => operation.operationId)).size, operations.length);
    for (const { path, operation } of operations) {
      const named = (operation.parameters ?? []).filter((parameter) => parameter.in === "path").map((parameter) => parameter.name);
      assert.deepEqual(named, [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]), path);
      for (const parameter of operation.parameters ?? []) assert.ok((parameter.description ?? "").length > 0, `${path} ${parameter.name} has no description`);
      assert.ok(["200", "201"].some((code) => code in operation.responses));
    }

    const names = new Set(Object.keys(document.components.schemas));
    const used = new Set([...text.matchAll(/"#\/components\/schemas\/(\w+)"/g)].map((match) => match[1] as string));
    for (const name of used) assert.ok(names.has(name), `${name} is used and not defined`);
    assert.deepEqual([...names].filter((name) => !used.has(name)), [], "defined and never used");
    assert.equal((document.components.schemas["Event"]?.["oneOf"] as unknown[]).length, PUBLIC_TYPES.length);
    // Answers may gain fields; what a caller sends may not hold one we do not know.
    assert.equal("additionalProperties" in (document.components.schemas["Service"] ?? {}), false);
    assert.equal(document.components.schemas["NewWebhook"]?.["additionalProperties"], false);
  } finally {
    await sql.end();
  }
});

test("a parameter is read by its schema: numbers, flags, repeats and unknown names", () => {
  const { query } = route("listTabs");
  assert.deepEqual(readParameters(query, { service: [A], limit: ["7"], overdue: ["true"] }), { service: A, limit: 7, overdue: true });
  for (const bad of [{ limit: ["007x"] }, { limit: [""] }, { constructor: ["1"] }, { service: [A, B] }]) assert.throws(() => readParameters(query, bad as never), Refusal);
});
