/**
 * The three framework adapters: Hono, Express, and Next.js route handlers.
 *
 * Each is checked on the same three facts, the delivery is recorded after the
 * handler produced its response, the charge block reaches the caller, and a
 * `limit_exceeded` refusal replaces the response with a 402 carrying the required
 * amount and the headroom. The block is read back through the shared parser, so
 * each adapter is checked against the wire contract rather than against a string.
 */

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { TAB_HEADER, parseChargeHeaders } from "../dist/http/index.js";
import {
  classifyDeliveryRejection,
  expressTabPostPaid,
  honoTabPostPaid,
  meteredRequestFrom,
  tabPostPaid,
  withTabPostPaid,
} from "../dist/server/index.js";
import { MEC_TESTNET, TESTNET, claimHeaders, meAddress } from "./helpers.mjs";

const AGENT = meAddress(1);
const SERVICE_ID = "tab.demo.a";
const TOOL = "summarise";
const MEC = MEC_TESTNET;
const CLAIM = claimHeaders();
const CLAIM_LOWER = Object.fromEntries(Object.entries(CLAIM).map(([k, v]) => [k.toLowerCase(), v]));
const OPEN_ON_REFUSAL = 6_250_000n;

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const decoder = new TextDecoder();

function deferred() {
  let resolve = () => {};
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function accepting(calls = []) {
  return {
    calls,
    async recordDelivery(delivery) {
      calls.push(delivery);
      return {
        ok: true,
        value: {
          charged: BigInt(delivery.units) * delivery.expectedUnitPrice,
          openAfter: 9_000_000n,
          headroomAfter: 4_000_000n,
          recordedAt: 0,
        },
      };
    },
    async openAmountOf() {
      return { ok: true, value: OPEN_ON_REFUSAL };
    },
  };
}

function overLimit() {
  return {
    async recordDelivery() {
      return {
        ok: false,
        error: classifyDeliveryRejection({
          rejection: { name: "limit_exceeded", values: { requested: 2_000_000n, headroom: 750_000n } },
        }),
      };
    },
    async openAmountOf() {
      return { ok: true, value: OPEN_ON_REFUSAL };
    },
  };
}

function pluginWith(tabBook, overrides = {}) {
  return tabPostPaid({
    serviceId: SERVICE_ID,
    asset: MEC,
    tabBook,
    priceOf: () => ({ tool: TOOL, units: 2, unitPrice: 1_000_000n }),
    logger: silent,
    ...overrides,
  });
}

/** The charge block a header source carries, read by the client's own parser. */
function chargeBlockOf(source) {
  const parsed = parseChargeHeaders(source);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error.message);
  return parsed.value;
}

const webRequest = () =>
  new Request("https://service.example/v1/summarise", {
    method: "POST",
    headers: { [TAB_HEADER.agent]: AGENT, ...CLAIM },
  });

// ---------------------------------------------------------------- Hono

/** The two fields of a Hono context the middleware touches. */
function honoContext() {
  return { req: { raw: webRequest() }, res: new Response(null, { status: 200 }) };
}

test("hono: the delivery is recorded after the handler chain and the block lands on c.res", async () => {
  const order = [];
  const calls = [];
  const tabBook = accepting(calls);
  const middleware = honoTabPostPaid(
    pluginWith({
      async recordDelivery(delivery) {
        order.push("metered");
        return tabBook.recordDelivery(delivery);
      },
      openAmountOf: tabBook.openAmountOf,
    }),
  );

  const context = honoContext();
  await middleware(context, async () => {
    order.push("handler");
    await tick();
    context.res = new Response("summary", { status: 200 });
  });

  assert.deepEqual(order, ["handler", "metered"]);
  assert.equal(calls.length, 1);
  assert.equal(context.res.status, 200);
  assert.equal(await context.res.text(), "summary");
  assert.deepEqual(chargeBlockOf(context.res.headers), {
    amount: 2_000_000n,
    asset: { chainId: TESTNET, denom: "umec" },
    serviceId: SERVICE_ID,
    tool: TOOL,
    openAmount: 9_000_000n,
    headroom: 4_000_000n,
  });
});

test("hono: limit_exceeded replaces c.res with a 402 naming the amount and the headroom", async () => {
  const middleware = honoTabPostPaid(pluginWith(overLimit()));
  const context = honoContext();

  await middleware(context, async () => {
    context.res = new Response("summary", { status: 200 });
  });

  assert.equal(context.res.status, 402);
  const block = chargeBlockOf(context.res.headers);
  assert.equal(block.amount, 2_000_000n);
  assert.equal(block.headroom, 750_000n);
  assert.equal(block.openAmount, OPEN_ON_REFUSAL);
  const body = await context.res.json();
  assert.equal(body.error.code, "LIMIT_EXCEEDED");
  assert.equal(body.requiredBaseUnits, "2000000");
  assert.equal(body.headroomBaseUnits, "750000");
});

test("hono: a handler that throws is re-raised for hono's own error handling, and nothing is metered", async () => {
  const calls = [];
  const middleware = honoTabPostPaid(pluginWith(accepting(calls)));
  const context = honoContext();
  const boom = new Error("route failed");

  await assert.rejects(
    middleware(context, async () => {
      throw boom;
    }),
    (thrown) => thrown === boom,
  );
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------- Express

/** An Express-shaped response: the fields the adapter touches, and a record of what left. */
function expressResponse() {
  const headers = new Map();
  const listeners = [];
  const written = [];
  const state = {
    statusCode: 200,
    headersSent: false,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), String(value));
    },
    removeHeader(name) {
      headers.delete(name.toLowerCase());
    },
    write(chunk) {
      written.push(chunk);
      return true;
    },
    end(chunk, callback) {
      if (chunk !== undefined && typeof chunk !== "function") written.push(chunk);
      const done = typeof chunk === "function" ? chunk : callback;
      for (const listener of listeners) listener();
      if (typeof done === "function") done();
      return state;
    },
    on(event, listener) {
      if (event === "finish") listeners.push(listener);
      return state;
    },
  };
  return {
    res: state,
    header: (name) => headers.get(name.toLowerCase()),
    headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
    body: () =>
      written
        .map((chunk) => (typeof chunk === "string" ? chunk : decoder.decode(chunk)))
        .join(""),
  };
}

const expressRequest = () => ({
  method: "POST",
  originalUrl: "/v1/summarise",
  headers: { "tab-agent": AGENT, ...CLAIM_LOWER },
});

test("express: the buffered body goes out with its charge block once the delivery is recorded", async () => {
  const calls = [];
  const captured = [];
  const middleware = expressTabPostPaid(pluginWith(accepting(calls)), {
    onMetering: (metering) => captured.push(metering),
    logger: silent,
  });

  const response = expressResponse();
  middleware(expressRequest(), response.res, () => {
    response.res.write("sum");
    response.res.end("mary");
  });

  await captured[0];
  await tick();

  assert.equal(calls.length, 1);
  assert.equal(response.body(), "summary");
  assert.equal(response.header("Content-Length"), "7");
  assert.deepEqual(chargeBlockOf(response.headers), {
    amount: 2_000_000n,
    asset: { chainId: TESTNET, denom: "umec" },
    serviceId: SERVICE_ID,
    tool: TOOL,
    openAmount: 9_000_000n,
    headroom: 4_000_000n,
  });
});

test("express: limit_exceeded replaces the buffered body with a 402", async () => {
  const captured = [];
  const middleware = expressTabPostPaid(pluginWith(overLimit()), {
    onMetering: (metering) => captured.push(metering),
    logger: silent,
  });

  const response = expressResponse();
  middleware(expressRequest(), response.res, () => {
    response.res.end("summary");
  });

  await captured[0];
  await tick();

  assert.equal(response.res.statusCode, 402);
  const block = chargeBlockOf(response.headers);
  assert.equal(block.amount, 2_000_000n);
  assert.equal(block.headroom, 750_000n);
  const parsed = JSON.parse(response.body());
  assert.equal(parsed.error.code, "LIMIT_EXCEEDED");
  assert.equal(parsed.requiredBaseUnits, "2000000");
  assert.equal(parsed.headroomBaseUnits, "750000");
});

test("express: under before-metering the bytes leave untouched and the charge follows them", async () => {
  const gate = deferred();
  const captured = [];
  let recorded = false;
  const middleware = expressTabPostPaid(
    pluginWith(
      {
        async recordDelivery() {
          await gate.promise;
          recorded = true;
          return {
            ok: true,
            value: { charged: 2_000_000n, openAfter: 1n, headroomAfter: 1n, recordedAt: 0 },
          };
        },
        async openAmountOf() {
          return { ok: true, value: 0n };
        },
      },
      { release: "before-metering" },
    ),
    { onMetering: (metering) => captured.push(metering), logger: silent },
  );

  const response = expressResponse();
  const originalEnd = response.res.end;
  middleware(expressRequest(), response.res, () => {
    response.res.end("summary");
  });

  // Nothing was intercepted, and the response is already written while the
  // recording has not even been made.
  assert.equal(response.res.end, originalEnd, "before-metering must not replace res.end");
  assert.equal(response.body(), "summary");
  assert.equal(recorded, false);
  assert.equal(response.header(TAB_HEADER.chargeAmount), undefined);

  gate.resolve();
  assert.equal((await captured[0]).kind, "charged");
  assert.equal(recorded, true);
});

/** One request to a real `node:http` server whose handler runs behind the middleware. */
async function overHttp(tabBook, handler, { method = "POST", logger = silent, pluginOptions = {} } = {}) {
  const middleware = expressTabPostPaid(pluginWith(tabBook, pluginOptions), { logger });
  const server = createServer((request, response) => middleware(request, response, () => handler(request, response)));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/summarise`, { method, headers: { "Tab-Agent": AGENT, ...CLAIM } });
    return { response, text: await response.text() };
  } finally {
    server.close();
  }
}

test("node:http: a handler that writes its own head still gets its charge block, in every way of writing one", async () => {
  const ways = {
    object: (response) => response.writeHead(201, { "Content-Type": "application/json", "X-Mine": "yes" }).end("summary"),
    "message and object": (response) => response.writeHead(201, "Made", { "content-type": "application/json", "x-mine": "yes" }).end("summary"),
    "flat list": (response) => response.writeHead(201, ["Content-Type", "application/json", "X-Mine", "yes"]).end("summary"),
    pairs: (response) => response.writeHead(201, [["Content-Type", "application/json"], ["X-Mine", "yes"]]).end("summary"),
    "flushed first": (response) => {
      response.statusCode = 201;
      response.setHeader("Content-Type", "application/json");
      response.setHeader("X-Mine", "yes");
      response.flushHeaders();
      response.end("summary");
    },
    "chunked, in pieces": (response) => {
      response.writeHead(201, { "Content-Type": "application/json", "X-Mine": "yes", "Transfer-Encoding": "chunked" });
      response.write("sum");
      setTimeout(() => response.end("mary"), 5);
    },
    "a stream": (response) => {
      response.writeHead(201, { "Content-Type": "application/json", "X-Mine": "yes" });
      Readable.from(["sum", "mary"]).pipe(response);
    },
  };
  for (const [name, write] of Object.entries(ways)) {
    const calls = [];
    const { response, text } = await overHttp(accepting(calls), (_, res) => write(res));
    assert.deepEqual([response.status, response.headers.get("content-type"), response.headers.get("x-mine"), text], [201, "application/json", "yes", "summary"], name);
    assert.equal(response.headers.get("content-length"), "7", name);
    assert.equal(chargeBlockOf(response.headers).amount, 2_000_000n, name);
    assert.equal(calls.length, 1, name);
  }
  const { response } = await overHttp(accepting(), (_, res) => res.writeHead(200, "Fine", ["Set-Cookie", "a=1", "set-cookie", "b=2"]).end("x"));
  assert.deepEqual([response.statusText, response.headers.getSetCookie()], ["Fine", ["a=1", "b=2"]]);
});

test("node:http: a failure written with its own head is not charged, and an empty answer keeps its own headers", async () => {
  const calls = [];
  const failed = await overHttp(accepting(calls), (_, res) => res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":"no city"}'));
  assert.deepEqual([failed.response.status, failed.text, failed.response.headers.get(TAB_HEADER.chargeAmount)], [400, '{"error":"no city"}', null]);
  assert.equal(calls.length, 0);
  const empty = await overHttp(accepting(calls), (_, res) => res.writeHead(204).end());
  assert.deepEqual([empty.response.status, empty.response.headers.get("content-length"), calls.length], [204, null, 1]);
});

test("node:http: a refusal takes the whole place of an answer whose head was written", async () => {
  const { response, text } = await overHttp(overLimit(), (_, res) => {
    const zipped = gzipSync("summary");
    res.writeHead(200, "Fine", { "Content-Type": "text/plain", "Content-Encoding": "gzip", "Content-Length": zipped.length, ETag: '"1"', "X-Mine": "yes" });
    res.end(zipped);
  });
  assert.deepEqual([response.status, response.statusText], [402, "Payment Required"]);
  assert.equal(JSON.parse(text).error.code, "LIMIT_EXCEEDED");
  assert.deepEqual(["content-encoding", "etag", "x-mine"].map((name) => response.headers.get(name)), [null, null, "yes"]);
});

test("node:http: an answer that cannot be sent closes its own connection, and the server goes on", async () => {
  const errors = [];
  const logger = { ...silent, error: (message) => errors.push(message) };
  await assert.rejects(overHttp(accepting(), (_, res) => res.writeHead(9999).end("x"), { logger }), /fetch failed/);
  assert.match(errors.join(), /closed the connection/);
});

test("express: a request becomes a MeteredRequest without touching its body", () => {
  const metered = meteredRequestFrom({
    method: "GET",
    originalUrl: "/v1/summarise?units=2",
    headers: { "tab-agent": AGENT, "x-forwarded-for": ["a", "b"] },
  });
  assert.equal(metered.method, "GET");
  assert.equal(metered.url, "http://localhost/v1/summarise?units=2");
  assert.equal(metered.headers.get(TAB_HEADER.agent), AGENT);
  assert.equal(metered.headers.get("X-Forwarded-For"), "a, b");
  assert.equal(metered.headers.get("absent"), null);
});

// ---------------------------------------------------------------- Next.js

test("next: the wrapped route handler returns its own response carrying the charge block", async () => {
  const calls = [];
  const context = { params: Promise.resolve({ id: "7" }) };
  let seenContext;

  const route = withTabPostPaid(pluginWith(accepting(calls)), (request, ctx) => {
    seenContext = ctx;
    return new Response("summary", { status: 200 });
  });

  const response = await route(webRequest(), context);

  assert.equal(seenContext, context, "the route context is handed through untouched");
  assert.equal(calls.length, 1);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "summary");
  const block = chargeBlockOf(response.headers);
  assert.equal(block.amount, 2_000_000n);
  assert.equal(block.openAmount, 9_000_000n);
  assert.equal(block.headroom, 4_000_000n);
});

test("next: limit_exceeded becomes a 402 and a thrown handler is re-raised unmetered", async () => {
  const refused = await withTabPostPaid(pluginWith(overLimit()), () => new Response("summary"))(
    webRequest(),
    {},
  );
  assert.equal(refused.status, 402);
  const body = await refused.json();
  assert.equal(body.requiredBaseUnits, "2000000");
  assert.equal(body.headroomBaseUnits, "750000");

  const calls = [];
  const boom = new Error("route failed");
  const route = withTabPostPaid(pluginWith(accepting(calls)), () => {
    throw boom;
  });
  await assert.rejects(route(webRequest(), {}), (thrown) => thrown === boom);
  assert.deepEqual(calls, []);
});

test("next: before-metering hands the pending recording to the host keep-alive hook", async () => {
  const gate = deferred();
  const tasks = [];
  const plugin = pluginWith(
    {
      async recordDelivery() {
        await gate.promise;
        return {
          ok: true,
          value: { charged: 2_000_000n, openAfter: 1n, headroomAfter: 1n, recordedAt: 0 },
        };
      },
      async openAmountOf() {
        return { ok: true, value: 0n };
      },
    },
    { release: "before-metering" },
  );

  const route = withTabPostPaid(plugin, () => new Response("summary"), {
    after: (task) => tasks.push(task),
  });

  const response = await route(webRequest(), {});
  assert.equal(await response.text(), "summary");
  assert.equal(tasks.length, 1, "the recording is handed to `after` so the runtime keeps it alive");

  gate.resolve();
  assert.equal((await tasks[0]()).kind, "charged");
});
